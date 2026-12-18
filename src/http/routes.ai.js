/* HTTP routes for the bring-your-own-key AI assistant.
 *
 * Every route is self-scoped: a person configures and uses their own key,
 * sees their own usage, and nobody else's — the guard resolves the self
 * scope for the caller and nothing wider exists to grant. The key is
 * write-only over HTTP: it is accepted once, stored encrypted, and only a
 * masked hint ever comes back out. */

import { authorize, assertOnlyFields } from '../authz/guard.js';
import { readAiSettings, saveAiSettings, readAiUsage, planTrip } from '../ai/service.js';
import { PROVIDERS, catalogueEntry } from '../ai/catalogue.js';
import { secretConfigured } from '../ai/crypto.js';

/* GET /api/v1/me/ai-settings — the configured provider/model, or null. */
export async function getMyAiSettings(ctx) {
  await authorize(ctx.db, ctx.principal, 'ai.settings.read', {}, ctx.requestId);
  const settings = await readAiSettings(ctx.db, ctx.principal.employeeId);
  return {
    status: 200,
    body: {
      settings,
      catalogue: Object.entries(PROVIDERS).map(([id, p]) => ({
        id, label: p.label,
        models: p.models.map((m) => ({ id: m.id, label: m.label })),
      })),
      serverAcceptsKeys: secretConfigured(),
    },
  };
}

/* PUT /api/v1/me/ai-settings — { provider, model, apiKey }. The key is
 * never echoed back; the response carries only the masked hint. */
export async function putMyAiSettings(ctx) {
  await authorize(ctx.db, ctx.principal, 'ai.settings.write', {}, ctx.requestId);
  assertOnlyFields('ai.settings.write', ctx.body ?? {});
  const settings = await saveAiSettings(ctx.db, {
    provider: String(ctx.body?.provider ?? ''),
    model: String(ctx.body?.model ?? ''),
    apiKey: ctx.body?.apiKey,
    actor: ctx.principal,
    requestId: ctx.requestId,
    ip: ctx.ip,
  });
  return { status: 200, body: { settings } };
}

/* GET /api/v1/me/ai-usage — the caller's own recent calls and spend. */
export async function getMyAiUsage(ctx) {
  await authorize(ctx.db, ctx.principal, 'ai.usage.read', {}, ctx.requestId);
  const usage = await readAiUsage(ctx.db, ctx.principal.employeeId);
  return { status: 200, body: usage };
}

/* POST /api/v1/ai/plan-trip — { text } → a validated draft the user
 * reviews; nothing is saved by this call. */
export async function postPlanTrip(ctx) {
  await authorize(ctx.db, ctx.principal, 'ai.plan', {}, ctx.requestId);
  assertOnlyFields('ai.plan', ctx.body ?? {});
  const { plan, baseCurrency } = await planTrip(ctx.db, {
    text: ctx.body?.text,
    actor: ctx.principal,
    requestId: ctx.requestId,
    ip: ctx.ip,
  });
  return { status: 200, body: { plan, baseCurrency } };
}
