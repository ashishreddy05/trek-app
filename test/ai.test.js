/* The bring-your-own-key AI assistant: the parts that must never break.
 *
 * The key is the user's money — these tests pin that it is encrypted at
 * rest, never returned over HTTP, and only the masked hint ever comes out.
 * The planner itself is pinned to the trip form's own validation rules: an
 * LLM that hallucinates a negative amount or a 13-legged trip gets its
 * nonsense dropped, not saved.
 *
 * Run: npm test   (requires a migrated + seeded database ending in _test)
 */

import { test, after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as db from '../src/db.js';
import { handle } from '../src/http/app.js';
import { hashPassword } from '../src/auth/password-hash.js';
import { resolvePrincipal } from '../src/auth/principal.js';
import { encryptKey, decryptKey, secretConfigured } from '../src/ai/crypto.js';
import { catalogueEntry, estimateCostUsd } from '../src/ai/catalogue.js';
import { validatePlan } from '../src/ai/service.js';
import { saveAiSettings, readAiSettings, readAiUsage, recordUsage } from '../src/ai/service.js';
import { normaliseAmount } from '../src/money.js';

let server;
let baseUrl;
const PASSWORD = 'secret-passphrase';
const TRAVELLER_ONE = 'emp_t04';

before(async () => {
  server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const hash = await hashPassword(PASSWORD);
  for (const email of ['test.traveller.one@garageplug.test', 'test.traveller.two@garageplug.test']) {
    await db.query(
      `INSERT INTO password_credential (account_id, hash)
       SELECT a.id, $2 FROM account a JOIN employee e ON e.id = a.employee_id WHERE e.work_email = $1
       ON CONFLICT (account_id) DO UPDATE SET hash = EXCLUDED.hash`,
      [email, hash]
    );
  }
  await db.query('DELETE FROM ai_setting WHERE employee_id = $1', [TRAVELLER_ONE]);
  await db.query('DELETE FROM ai_usage WHERE employee_id = $1', [TRAVELLER_ONE]);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
});

async function loginAs(email) {
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').match(/trek_session=([^;]+)/)[0];
}

describe('key security', () => {
  test('the key is encrypted at rest and decrypts back exactly', () => {
    if (!secretConfigured()) return; /* no AI_SECRET in this environment */
    const stored = encryptKey('sk-test-abc123-XYZ');
    assert.ok(!stored.includes('abc123'), 'the stored form must not contain the plaintext');
    assert.equal(decryptKey(stored), 'sk-test-abc123-XYZ');
  });

  test('saving the key stores a masked hint, never the key', async () => {
    if (!secretConfigured()) return;
    const p = await resolvePrincipal(db, TRAVELLER_ONE);
    const settings = await saveAiSettings(db, {
      provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-live-9f8e7d6c5b4a',
      actor: p, requestId: 'req_ai_1', ip: '127.0.0.1',
    });
    assert.equal(settings.keyHint, '••••5b4a', 'only the last four characters ever come out');
    assert.ok(!settings.keyHint.includes('9f8e7d6c'));

    const row = await db.one('SELECT key_encrypted FROM ai_setting WHERE employee_id = $1', [TRAVELLER_ONE]);
    assert.ok(!row.key_encrypted.includes('9f8e7d6c'), 'the database row must not hold plaintext');
    assert.equal(decryptKey(row.key_encrypted), 'sk-live-9f8e7d6c5b4a');
  });

  test('changing the model does not demand the key again', async () => {
    if (!secretConfigured()) return;
    const p = await resolvePrincipal(db, TRAVELLER_ONE);
    await saveAiSettings(db, {
      provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-live-keepme-9999',
      actor: p, requestId: 'req_ai_2', ip: '127.0.0.1',
    });
    const after = await saveAiSettings(db, {
      provider: 'openai', model: 'gpt-4o', apiKey: '',
      actor: p, requestId: 'req_ai_3', ip: '127.0.0.1',
    });
    assert.equal(after.model, 'gpt-4o');
    assert.equal(after.keyHint, '••••9999', 'the stored key survives a model-only change');
    const row = await db.one('SELECT key_encrypted FROM ai_setting WHERE employee_id = $1', [TRAVELLER_ONE]);
    assert.equal(decryptKey(row.key_encrypted), 'sk-live-keepme-9999', 'the ciphertext is not replaced by an empty one');
  });

  test('over HTTP, the key never comes back — only provider, model and hint', async () => {
    const cookie = await loginAs('test.traveller.one@garageplug.test');
    const res = await fetch(`${baseUrl}/api/v1/me/ai-settings`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(!body.includes('9f8e7d6c'), 'no API response may contain the key');
    const parsed = JSON.parse(body);
    assert.ok(Array.isArray(parsed.catalogue) && parsed.catalogue.length === 3);
    assert.ok(parsed.catalogue[0].models.length >= 2, 'each provider offers its models');
    if (!secretConfigured()) return; /* no key was saved in this environment */
    assert.ok(parsed.settings.keyHint.startsWith('••••'));
  });

  test('a key that is not from the catalogue is refused', async () => {
    const cookie = await loginAs('test.traveller.one@garageplug.test');
    const res = await fetch(`${baseUrl}/api/v1/me/ai-settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ provider: 'deepseek', model: 'x', apiKey: 'k' }),
    });
    assert.equal(res.status, 422);
  });

  test('fields outside the declared ones are refused', async () => {
    const cookie = await loginAs('test.traveller.one@garageplug.test');
    const res = await fetch(`${baseUrl}/api/v1/me/ai-settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'k', employeeId: 'emp_t01' }),
    });
    assert.equal(res.status, 422, 'nobody rewrites someone else\'s AI settings');
  });
});

describe('spend tracking', () => {
  test('the cost estimate is exact decimal math, not floats', () => {
    const model = catalogueEntry('openai', 'gpt-4o-mini');
    /* 1,000,000 prompt tokens at $0.15 per million = exactly $0.15 */
    assert.equal(estimateCostUsd(1_000_000, 0, model), '0.150000');
    assert.equal(estimateCostUsd(0, 1_000_000, model), '0.600000');
    assert.equal(estimateCostUsd(1000, 500, model), '0.000450');
  });

  test('usage rows total up for the person who spent them', async () => {
    const p = await resolvePrincipal(db, TRAVELLER_ONE);
    await db.query('DELETE FROM ai_usage WHERE employee_id = $1', [TRAVELLER_ONE]);
    await recordUsage(db, { employeeId: TRAVELLER_ONE, purpose: 'trip_draft', provider: 'openai', model: 'gpt-4o-mini', promptTokens: 1000, completionTokens: 500 });
    const usage = await readAiUsage(db, TRAVELLER_ONE);
    assert.equal(usage.totals.requests, 1);
    assert.equal(usage.totals.promptTokens, 1000);
    assert.equal(usage.totals.completionTokens, 500);
    assert.equal(usage.totals.costUsd, '0.000450');
    assert.equal(usage.monthCostUsd, '0.000450');
    assert.equal(usage.recent[0].model, 'gpt-4o-mini');
    void p;
  });
});

describe('the planner validates like the form does', () => {
  test('a good plan survives intact', () => {
    const plan = validatePlan({
      origin: 'Bengaluru, India',
      destination: 'Dubai, UAE',
      purpose: 'Client audit',
      startDate: '2026-12-01', endDate: '2026-12-05',
      currency: 'aed', ownFundsBase: '10000.00',
      legs: [
        { from: 'Bengaluru', to: 'Dubai', departDate: '2026-12-01' },
        { from: 'Dubai', to: 'Bengaluru', departDate: '2026-12-05' },
      ],
      budget: [
        { category: 'travel', description: 'Flights', amount: '40000.00', currency: 'INR' },
        { category: 'accommodation', description: '4 nights', amount: '2000.00', currency: 'AED' },
      ],
    }, 'INR');
    assert.equal(plan.currency, 'AED', 'currency codes are normalised');
    assert.equal(plan.legs.length, 2);
    assert.equal(plan.budget.length, 2);
    assert.equal(normaliseAmount(plan.budget[0].amount), '40000.00');
    assert.deepEqual(plan.warnings, []);
  });

  test('a disconnected or back-dated chain is flagged, not silently accepted', () => {
    const plan = validatePlan({
      origin: 'A', destination: 'C', purpose: 'x',
      startDate: '2026-12-01', endDate: '2026-12-08', currency: 'INR',
      legs: [
        { from: 'Bengaluru', to: 'Dubai', departDate: '2026-12-01' },
        { from: 'London', to: 'Paris', departDate: '2026-11-30' }, /* gap AND backwards */
        { from: 'Paris', to: 'Bengaluru', departDate: '2026-12-08' },
      ],
      budget: [],
    }, 'INR');
    assert.ok(plan.warnings.some((w) => w.includes('does not continue from Dubai')), 'the gap is named');
    assert.ok(plan.warnings.some((w) => w.includes('departs before leg 1')), 'the back-dated leg is named');
    assert.equal(plan.legs.length, 3, 'the legs themselves survive — the facts are valid');
  });

  test('hallucinations are dropped, not coerced', () => {
    const plan = validatePlan({
      origin: '', destination: 'Dubai, UAE', purpose: 'x', startDate: 'not-a-date', endDate: '2026-12-05',
      ownFundsBase: 'lots',
      legs: [
        { from: 'A', to: '' },               /* no arrival city → dropped */
        { from: 'B', to: 'C', departDate: 'garbage' }, /* bad date → null, kept */
      ],
      budget: [
        { category: 'helicopter', description: 'Nope', amount: '1.00' },   /* unknown category */
        { category: 'food', description: 'Dinner', amount: 'three dollars' }, /* non-decimal */
        { category: 'visa', description: 'Visa fee', amount: '7000.00', currency: 'INR' },
      ],
    }, 'INR');
    assert.equal(plan.warnings.length >= 4, true, 'each drop says why');
    assert.equal(plan.legs.length, 1);
    assert.equal(plan.legs[0].departDate, null);
    assert.equal(plan.budget.length, 1, 'only the valid visa line survived');
    assert.equal(plan.budget[0].category, 'visa');
    assert.equal(plan.ownFundsBase, '0.00');
  });

  test('planning without a configured key is a clear 422, not a mystery', async () => {
    const cookie = await loginAs('test.traveller.two@garageplug.test');
    const res = await fetch(`${baseUrl}/api/v1/ai/plan-trip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ text: 'Client meeting in Dubai next week' }),
    });
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.match(body.error.message, /Settings first|configure/i);
  });

  test('an unauthenticated caller gets 401 on every AI route', async () => {
    for (const path of ['/api/v1/me/ai-settings', '/api/v1/me/ai-usage', '/api/v1/ai/plan-trip']) {
      const res = await fetch(`${baseUrl}${path}`, { method: path.endsWith('plan-trip') ? 'POST' : 'GET' });
      assert.equal(res.status, 401, path);
    }
  });
});

describe('cleanup', () => {
  test('the AI test rows leave nothing behind', async () => {
    await db.query('DELETE FROM ai_setting WHERE employee_id = $1', [TRAVELLER_ONE]);
    await db.query('DELETE FROM ai_usage WHERE employee_id = $1', [TRAVELLER_ONE]);
    const settings = await readAiSettings(db, TRAVELLER_ONE);
    assert.equal(settings, null);
  });
});
