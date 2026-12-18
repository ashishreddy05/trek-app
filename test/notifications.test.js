/* The notification store, from the outside.
 *
 * Every workflow moment that waits on a person writes a row. These checks pin
 * the three properties that make the bell trustworthy: the right person is
 * told, nobody else can see it, and reading it clears it.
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
import { createTrip, addBudgetLine, submitTrip } from '../src/trips/service.js';
import { listNotifications, markNotificationsRead } from '../src/notifications/service.js';

let server;
let baseUrl;
const PASSWORD = 'secret-passphrase';

const TRAVELLER_ONE = 'emp_t04';
const TRAVELLER_TWO = 'emp_t05';
const MANAGER = 'emp_t01';

before(async () => {
  server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const hash = await hashPassword(PASSWORD);
  for (const email of [
    'test.traveller.one@garageplug.test',
    'test.traveller.two@garageplug.test',
    'test.manager@garageplug.test',
  ]) {
    await db.query(
      `INSERT INTO password_credential (account_id, hash)
       SELECT a.id, $2 FROM account a JOIN employee e ON e.id = a.employee_id WHERE e.work_email = $1
       ON CONFLICT (account_id) DO UPDATE SET hash = EXCLUDED.hash`,
      [email, hash]
    );
  }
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

describe('the notification store', () => {
  let tripId;
  let pTravellerOne, pManager;

  test('setup: a submitted trip, which notifies the manager', async () => {
    pTravellerOne = await resolvePrincipal(db, TRAVELLER_ONE);
    pManager = await resolvePrincipal(db, MANAGER);

    const trip = await createTrip({
      input: {
        origin: 'Bengaluru, India',
        destination: 'Chennai, India',
        purpose: 'Dealership audit and service-centre review',
        startDate: '2026-12-01',
        endDate: '2026-12-03',
        currency: 'INR',
      },
      actor: pTravellerOne,
      requestId: 'req_notif_1',
      ip: '127.0.0.1',
    });
    tripId = trip.id;

    await addBudgetLine({
      tripId, input: {
        category: 'travel', description: 'Cab to the dealership', amount: '3000.00', currency: 'INR',
      },
      actor: pTravellerOne, requestId: 'req_notif_2', ip: '127.0.0.1',
    });

    const submitted = await submitTrip({
      id: tripId, actor: pTravellerOne, requestId: 'req_notif_3', ip: '127.0.0.1',
    });
    assert.equal(submitted.status, 'submitted');
  });

  test('the manager is told; the traveller is not told about their own submission', async () => {
    const forManager = await listNotifications(db, MANAGER);
    const last = forManager.notifications.find((n) => n.entity_id === tripId);
    assert.ok(last, 'the manager has a notification for this trip');
    assert.equal(last.kind, 'trip.submitted');
    assert.ok(last.title.includes('Chennai'));
    assert.ok(!last.read_at, 'it is unread');

    const forTraveller = await listNotifications(db, TRAVELLER_ONE);
    assert.ok(!forTraveller.notifications.some((n) => n.entity_id === tripId && n.kind === 'trip.submitted'),
      'submitting your own trip does not notify yourself');
  });

  test('over HTTP: strictly the caller’s own notifications', async () => {
    const managerCookie = await loginAs('test.manager@garageplug.test');
    const peerCookie = await loginAs('test.traveller.two@garageplug.test');

    const mine = await fetch(`${baseUrl}/api/v1/notifications`, { headers: { cookie: managerCookie } });
    assert.equal(mine.status, 200);
    const mineBody = await mine.json();
    assert.ok(mineBody.notifications.some((n) => n.entity_id === tripId && n.kind === 'trip.submitted'));
    assert.ok(mineBody.unread >= 1);

    const theirs = await fetch(`${baseUrl}/api/v1/notifications`, { headers: { cookie: peerCookie } });
    assert.equal(theirs.status, 200);
    const theirsBody = await theirs.json();
    assert.ok(!theirsBody.notifications.some((n) => n.entity_id === tripId),
      'a peer never sees the manager’s notifications');

    /* Reading clears exactly what was asked. */
    const target = mineBody.notifications.find((n) => n.entity_id === tripId);
    const mark = await fetch(`${baseUrl}/api/v1/notifications/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: managerCookie },
      body: JSON.stringify({ ids: [target.id] }),
    });
    assert.equal(mark.status, 200);
    const markBody = await mark.json();
    assert.ok(!markBody.notifications.some((n) => n.id === target.id && !n.read_at),
      'the chosen notification is read');

    /* And without ids, everything the caller has is cleared. */
    const all = await fetch(`${baseUrl}/api/v1/notifications/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: managerCookie },
      body: JSON.stringify({}),
    });
    assert.equal(all.status, 200);
    assert.equal((await all.json()).unread, 0);
  });

  test('an unauthenticated caller gets 401, never a leak', async () => {
    const res = await fetch(`${baseUrl}/api/v1/notifications`);
    assert.equal(res.status, 401);
  });

  test('cleanup: the test trip and its notifications', async () => {
    await db.query('DELETE FROM notification WHERE entity_id = $1', [tripId]);
    await db.query('DELETE FROM trip_budget_line WHERE trip_id = $1', [tripId]);
    await db.query('DELETE FROM trip WHERE id = $1', [tripId]);
    const after = await markNotificationsRead(db, MANAGER);
    assert.equal(after.unread, 0);
  });
});
