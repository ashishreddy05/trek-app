/* The AI assistant service.
 *
 * The user brings their own provider key (OpenAI, Anthropic, Gemini); it is
 * stored encrypted and used only to talk to the provider they chose. The
 * assistant can PROPOSE — a trip draft, itinerary legs, budget lines — and
 * everything it returns is validated here against the same rules the trip
 * form enforces before the client ever fills anything. The user reviews and
 * edits; nothing is saved until they save it.
 */

import { tx } from '../db.js';
import { encryptKey, decryptKey, AiError, secretConfigured } from './crypto.js';
import { adapters } from './providers.js';
import { catalogueEntry, providerLabel, findModel, estimateCostUsd } from './catalogue.js';
import { normaliseAmount, normaliseCurrency } from '../money.js';
import { BUDGET_CATEGORIES, MAX_LEGS, WorkflowError } from '../trips/validate.js';
import { baseCurrency } from '../currency/service.js';
import { audit, ACTIONS } from '../audit.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const SYSTEM_PROMPT = [
  'You are the travel-planning assistant inside Trek, an employee travel and expense system.',
  'Turn the user\'s plain-language description of a business trip into a JSON trip draft.',
  'Reply with JSON ONLY, no prose, no markdown fences, matching exactly this shape:',
  '{',
  '  "origin": "departure city, country — or empty string if the user did not say",',
  '  "destination": "primary destination city, country",',
  '  "purpose": "one-line business purpose, in the user\'s own words",',
  `  "startDate": "YYYY-MM-DD", "endDate": "YYYY-MM-DD",`,
  '  "currency": "the currency they will mainly spend in, as a 3-letter code",',
  '  "ownFundsBase": "0.00",',
  `  "legs": [{ "from": "city", "to": "city", "departDate": "YYYY-MM-DD or null" }],`,
  '  "budget": [{ "category": "one of: ' + BUDGET_CATEGORIES.join(', ') + '", "description": "short", "amount": "1234.00", "currency": "3-letter code" }]',
  '}',
  'Rules: dates are ISO YYYY-MM-DD; endDate is never before startDate; every leg connects (each leg\'s "from" is the previous leg\'s "to");',
  'include the return leg home when the trip ends elsewhere; budget amounts are plain decimal strings with two decimals;',
  'budget amounts are realistic estimates for a business traveller in that city — the user will check them;',
  'use the trip currency for budget lines unless a cost is naturally in another currency (e.g. a visa fee in INR);',
  'at most ' + MAX_LEGS + ' legs and 10 budget lines; "ownFundsBase" stays "0.00" unless the user says they carry their own money.',
].join('\n');

/* ------------------------------------------------------------------ settings */

export async function readAiSettings(db, employeeId) {
  const row = await db.one(
    `SELECT provider, model, key_hint, updated_at FROM ai_setting WHERE employee_id = $1`,
    [employeeId]
  );
  if (!row) return null;
  return {
    provider: row.provider,
    providerLabel: providerLabel(row.provider),
    model: row.model,
    modelLabel: findModel(row.provider, row.model)?.label ?? row.model,
    keyHint: row.key_hint,
    configuredAt: row.updated_at,
  };
}

export async function saveAiSettings(db, { provider, model, apiKey, actor, requestId, ip }) {
  const entry = catalogueEntry(provider, model);
  if (!entry) {
    throw new WorkflowError(422, 'validation_failed', 'Pick a provider and model from the list Trek offers.', {
      provider: 'Provider must be one of the offered list',
    });
  }
  const key = String(apiKey ?? '').trim();
  if (key.length > 400) {
    throw new WorkflowError(422, 'validation_failed', 'The API key looks too long.', {
      apiKey: 'A provider API key is required',
    });
  }

  await tx(async (client) => {
    const existing = await client.one(
      `SELECT key_encrypted, key_hint FROM ai_setting WHERE employee_id = $1 FOR UPDATE`,
      [actor.employeeId]
    );

    /* An empty key on a save means "keep the key I already have" — changing the
     * model must not demand re-pasting a secret. Only a first-time save needs
     * the key itself. */
    const storedKey = key || existing?.key_encrypted;
    if (!storedKey) {
      throw new WorkflowError(422, 'validation_failed', 'The API key looks empty or too long.', {
        apiKey: 'A provider API key is required',
      });
    }
    if (key && !secretConfigured()) {
      throw new AiError('This server has no AI_SECRET set, so keys cannot be stored safely. Ask your administrator.', 'ai_secret_missing');
    }

    /* The hint shows only the last four characters — enough to recognise the
     * key, useless to anyone else. */
    const hint = key
      ? (key.length <= 4 ? '••••' : `••••${key.slice(-4)}`)
      : existing?.key_hint;
    const keyEncrypted = key ? encryptKey(key) : existing.key_encrypted;
    await client.query(
      `INSERT INTO ai_setting (employee_id, provider, model, key_encrypted, key_hint, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (employee_id) DO UPDATE
          SET provider = EXCLUDED.provider, model = EXCLUDED.model,
              key_encrypted = EXCLUDED.key_encrypted, key_hint = EXCLUDED.key_hint,
              updated_at = now()`,
      [actor.employeeId, provider, model, keyEncrypted, hint]
    );

    /* The key itself is never written to the audit log — only that it changed. */
    await audit(client, {
      actorId: actor.employeeId,
      actorLabel: actor.name,
      action: ACTIONS.AI_SETTINGS_UPDATE,
      entityType: 'employee',
      entityId: actor.employeeId,
      detail: `AI assistant configured (${provider}/${model})`,
      metadata: { provider, model },
      requestId,
      actorIp: ip,
    });
  });

  return readAiSettings(db, actor.employeeId);
}

/* --------------------------------------------------------------------- usage */

export async function recordUsage(db, { employeeId, purpose, provider, model, promptTokens, completionTokens }) {
  const entry = findModel(provider, model);
  const costUsd = entry
    ? estimateCostUsd(promptTokens, completionTokens, entry)
    : '0.000000';
  await db.query(
    `INSERT INTO ai_usage (employee_id, purpose, provider, model, prompt_tokens, completion_tokens, cost_usd)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [employeeId, purpose, provider, model, promptTokens, completionTokens, costUsd]
  );
}

export async function readAiUsage(db, employeeId) {
  const [recent, totals, month] = await Promise.all([
    db.many(
      `SELECT purpose, provider, model, prompt_tokens, completion_tokens, cost_usd, created_at
         FROM ai_usage WHERE employee_id = $1 ORDER BY created_at DESC LIMIT 25`,
      [employeeId]
    ),
    db.one(
      `SELECT count(*)::int AS requests,
              COALESCE(sum(prompt_tokens), 0)::int AS prompt_tokens,
              COALESCE(sum(completion_tokens), 0)::int AS completion_tokens,
              COALESCE(sum(cost_usd), 0) AS cost_usd
         FROM ai_usage WHERE employee_id = $1`,
      [employeeId]
    ),
    db.one(
      `SELECT COALESCE(sum(cost_usd), 0) AS cost_usd
         FROM ai_usage
        WHERE employee_id = $1 AND created_at >= date_trunc('month', now())`,
      [employeeId]
    ),
  ]);
  return {
    recent: recent.map((r) => ({
      purpose: r.purpose, provider: r.provider, model: r.model,
      promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens,
      costUsd: r.cost_usd, createdAt: r.created_at,
    })),
    totals: {
      requests: totals.requests,
      promptTokens: totals.prompt_tokens,
      completionTokens: totals.completion_tokens,
      costUsd: totals.cost_usd,
    },
    monthCostUsd: month.cost_usd,
  };
}

/* ------------------------------------------------------------------ planning */

function cleanText(value, max) {
  const s = String(value ?? '').trim();
  return s ? s.slice(0, max) : null;
}

/** Validate the provider's JSON against the trip form's own rules. Anything
 * invalid is dropped, never coerced — the user reviews what survived. */
export function validatePlan(plan, baseCurrency) {
  const out = { legs: [], budget: [], warnings: [] };

  out.origin = cleanText(plan?.origin, 200) ?? '';
  out.destination = cleanText(plan?.destination, 200);
  out.purpose = cleanText(plan?.purpose, 500);
  out.startDate = DATE_RE.test(plan?.startDate ?? '') ? plan.startDate : null;
  out.endDate = DATE_RE.test(plan?.endDate ?? '') ? plan.endDate : null;

  try {
    out.currency = normaliseCurrency(plan?.currency ?? baseCurrency);
  } catch {
    out.currency = baseCurrency;
  }

  try {
    out.ownFundsBase = normaliseAmount(String(plan?.ownFundsBase ?? '0'), { what: 'ownFundsBase' });
  } catch {
    out.ownFundsBase = '0.00';
    out.warnings.push('The assistant\'s own-funds amount was not a plain decimal and was reset to 0.00.');
  }

  if (!out.destination) out.warnings.push('No destination was recognised.');
  if (!out.startDate || !out.endDate || (out.endDate < out.startDate)) {
    out.startDate = out.startDate ?? '';
    out.endDate = out.endDate ?? '';
    out.warnings.push('The dates were missing or invalid.');
  }

  if (Array.isArray(plan?.legs)) {
    for (const leg of plan.legs.slice(0, MAX_LEGS)) {
      const from = cleanText(leg?.from, 200);
      const to = cleanText(leg?.to, 200);
      if (!from || !to) {
        out.warnings.push('An itinerary leg without both cities was dropped.');
        continue;
      }
      out.legs.push({
        from, to,
        departDate: DATE_RE.test(leg?.departDate ?? '') ? leg.departDate : null,
      });
    }
  }

  /* The chain matters: A→B then B→C. A gap or a back-dated leg is worth a
   * warning the user can see, not a drop — the facts themselves are valid. */
  for (let i = 1; i < out.legs.length; i++) {
    const prev = out.legs[i - 1];
    const cur = out.legs[i];
    if (prev.to.trim().toLowerCase() !== cur.from.trim().toLowerCase()) {
      out.warnings.push(`Leg ${i + 1} does not continue from ${prev.to}.`);
    }
    if (cur.departDate && prev.departDate && cur.departDate < prev.departDate) {
      out.warnings.push(`Leg ${i + 1} departs before leg ${i}.`);
    }
  }

  if (Array.isArray(plan?.budget)) {
    for (const line of plan.budget.slice(0, 10)) {
      const category = BUDGET_CATEGORIES.includes(line?.category) ? line.category : null;
      const description = cleanText(line?.description, 500);
      if (!category || !description) {
        out.warnings.push('A budget line with an unknown category or no description was dropped.');
        continue;
      }
      let amount;
      try {
        amount = normaliseAmount(String(line?.amount ?? ''), { what: 'amount' });
      } catch {
        out.warnings.push(`The budget line "${description}" had a non-decimal amount and was dropped.`);
        continue;
      }
      let currency;
      try {
        currency = normaliseCurrency(line?.currency ?? out.currency);
      } catch {
        currency = out.currency;
      }
      out.budget.push({ category, description, amount, currency });
    }
  }

  return out;
}

export async function planTrip(db, { text, actor, requestId, ip }) {
  const setting = await db.one(
    `SELECT provider, model, key_encrypted FROM ai_setting WHERE employee_id = $1`,
    [actor.employeeId]
  );
  if (!setting) {
    throw new WorkflowError(422, 'ai_not_configured',
      'Add your AI provider key in Settings first — pick a provider, a model, paste your key.');
  }

  const described = String(text ?? '').trim();
  if (!described) {
    throw new WorkflowError(422, 'validation_failed', 'Describe the trip first.', { text: 'Describe the trip' });
  }
  if (described.length > 2000) {
    throw new WorkflowError(422, 'validation_failed', 'Keep the description under 2000 characters.', { text: 'Keep it under 2000 characters' });
  }

  const base = await baseCurrency(db);

  let parsed;
  try {
    const result = await adapters[setting.provider].call({
      apiKey: decryptKey(setting.key_encrypted),
      model: setting.model,
      system: SYSTEM_PROMPT,
      user: described,
    });
    await recordUsage(db, {
      employeeId: actor.employeeId, purpose: 'trip_draft',
      provider: setting.provider, model: setting.model,
      promptTokens: result.promptTokens, completionTokens: result.completionTokens,
    });
    parsed = JSON.parse(result.content);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new AiError('The assistant\'s answer was not valid JSON. Try rewording the description.', 'ai_bad_response');
    }
    throw err;
  }

  const plan = validatePlan(parsed, base);

  /* No audit entry carries trip description or the answer — the plan is a
   * suggestion the user has not accepted yet; the trip's own audit trail
   * starts when they save the draft. Only the fact of the call is recorded,
   * and the usage row already says that. */
  return { plan, baseCurrency: base };
}
