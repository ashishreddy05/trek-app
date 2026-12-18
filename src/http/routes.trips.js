/* HTTP route handlers for Trips. */

import { authorize, rejectServerDerived } from '../authz/guard.js';
import { parseQueryLimit, parseQueryStatus, parseQueryCursor } from './validation.js';
import {
  listTrips, readTrip, createTrip, updateTrip, submitTrip, decideTrip,
} from '../trips/service.js';
import { toCsv } from '../reports/service.js';
import { subtractAmounts } from '../money.js';

const notFound = { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };

/* GET /api/v1/trips */
export async function getTrips(ctx) {
  const limitVal = parseQueryLimit(ctx.query);
  if (limitVal.error) return limitVal.error;

  const statusVal = parseQueryStatus(ctx.query, 'trip_status');
  if (statusVal.error) return statusVal.error;

  const cursorVal = parseQueryCursor(ctx.query);
  if (cursorVal.error) return cursorVal.error;

  const requested = ctx.query.get('scope') ?? undefined;

  const { scope, team } = await authorize(
    ctx.db, ctx.principal, 'trip.list', { scope: requested }, ctx.requestId
  );

  const result = await listTrips(ctx.db, {
    scope,
    team,
    employeeId: ctx.principal.employeeId,
    status: statusVal.status,
    limit: limitVal.limit,
    cursor: cursorVal.cursor,
  });

  return { status: 200, body: result };
}

/* GET /api/v1/trips/:id */
export async function getTrip(ctx) {
  const id = ctx.params.id;
  const row = await readTrip(ctx.db, id);

  await authorize(
    ctx.db, ctx.principal, 'trip.read',
    { employeeId: row?.employee_id, type: 'trip', id },
    ctx.requestId
  );

  if (!row) return notFound;
  return { status: 200, body: { trip: row } };
}

/* POST /api/v1/trips */
export async function postTrip(ctx) {
  await authorize(
    ctx.db, ctx.principal, 'trip.create',
    { employeeId: ctx.principal.employeeId },
    ctx.requestId
  );

  rejectServerDerived(ctx.body, []);

  const trip = await createTrip({
    input: ctx.body,
    actor: ctx.principal,
    requestId: ctx.requestId,
    ip: ctx.ip,
  });

  return { status: 201, body: { trip } };
}

/* PATCH /api/v1/trips/:id */
export async function patchTrip(ctx) {
  const id = ctx.params.id;
  const existing = await readTrip(ctx.db, id);

  await authorize(
    ctx.db, ctx.principal, 'trip.update',
    { employeeId: existing?.employee_id, type: 'trip', id },
    ctx.requestId
  );

  if (!existing) return notFound;
  rejectServerDerived(ctx.body, []);

  const trip = await updateTrip({
    id,
    input: ctx.body,
    actor: ctx.principal,
    requestId: ctx.requestId,
    ip: ctx.ip,
  });

  return { status: 200, body: { trip } };
}

/* POST /api/v1/trips/:id/submit */
export async function postSubmitTrip(ctx) {
  const id = ctx.params.id;
  const existing = await readTrip(ctx.db, id);

  await authorize(
    ctx.db, ctx.principal, 'trip.submit',
    { employeeId: existing?.employee_id, type: 'trip', id },
    ctx.requestId
  );

  if (!existing) return notFound;

  const trip = await submitTrip({
    id,
    actor: ctx.principal,
    requestId: ctx.requestId,
    ip: ctx.ip,
  });

  return { status: 200, body: { trip } };
}

/* POST /api/v1/trips/:id/decide */
export async function postDecideTrip(ctx) {
  const id = ctx.params.id;
  const existing = await readTrip(ctx.db, id);

  await authorize(
    ctx.db, ctx.principal, 'trip.decide',
    { employeeId: existing?.employee_id, type: 'trip', id },
    ctx.requestId
  );

  if (!existing) return notFound;

  const trip = await decideTrip({
    id,
    decision: ctx.body?.decision,
    reason: ctx.body?.reason,
    actor: ctx.principal,
    requestId: ctx.requestId,
    ip: ctx.ip,
  });

  return { status: 200, body: { trip } };
}

/* GET /api/v1/trips/:id/statement.csv — the trip's whole money story as one
 * ledger: budget lines, funds issued, every expense, then the totals. This is
 * what Finance hands the traveller at settlement instead of a screenshot.
 * Same guard as opening the trip: if you can read it, you can export it. */
export async function getTripStatement(ctx) {
  const id = ctx.params.id;
  const trip = await readTrip(ctx.db, id);

  await authorize(
    ctx.db, ctx.principal, 'trip.read',
    { employeeId: trip?.employee_id, type: 'trip', id },
    ctx.requestId
  );

  if (!trip) return notFound;

  const t = trip.totals;
  /* Each row names its own kind — a ledger a reader can re-add by hand. */
  const ledger = [];
  for (const b of trip.budget) ledger.push(['Budget line', b.created_at, b.description, b.category, b.amount, b.currency, b.rate_to_base, b.base_amount, '']);
  for (const f of trip.funds) ledger.push(['Fund issued', f.issued_at, (f.note || f.kind.replace('_', ' ')), f.kind, f.amount, f.currency, f.rate_to_base, f.base_amount, '']);
  for (const x of trip.expenses) ledger.push(['Expense', x.expense_date, x.description, x.category, x.amount, x.currency, x.rate_to_base, x.base_amount, x.status]);
  ledger.push(['Summary', trip.created_at, 'Budget total', '', t.budgetBase, trip.base_currency, '1.00000000', t.budgetBase, '']);
  ledger.push(['Summary', trip.created_at, 'Funds issued total', '', t.fundsBase, trip.base_currency, '1.00000000', t.fundsBase, '']);
  ledger.push(['Summary', trip.created_at, 'Approved spend total', '', t.actualBase, trip.base_currency, '1.00000000', t.actualBase, '']);
  /* Exact decimal subtraction, never a float — see src/money.js. */
  const netBalance = trip.reconciliation?.balance_base
    ?? subtractAmounts(t.fundsBase ?? '0.00', t.actualBase ?? '0.00');
  ledger.push(['Summary', trip.created_at, 'Net balance (positive = employee returns)', '', netBalance, trip.base_currency, '1.00000000', netBalance, '']);
  if (trip.reconciliation) {
    ledger.push(['Summary', trip.reconciliation.computed_at, `Reconciliation balance`, trip.reconciliation.decision_note ?? '', trip.reconciliation.balance_base, trip.base_currency, '1.00000000', trip.reconciliation.balance_base, trip.reconciliation.status]);
  }

  /* pg hands back Date objects; String(date) would read "Thu Nov 26". The
   * ISO day is what a ledger is sorted and filed by. */
  const isoDay = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
  const csv = toCsv(
    ledger.map(([type, date, what, category, amount, currency, rate, base, status]) =>
      ({ type, date: isoDay(date), what, category, amount, currency, rate, base, status })),
    [
      { label: 'Type', get: (r) => r.type },
      { label: 'Date', get: (r) => r.date },
      { label: 'Description', get: (r) => r.what },
      { label: 'Category', get: (r) => r.category },
      { label: 'Amount', get: (r) => r.amount },
      { label: 'Currency', get: (r) => r.currency },
      { label: 'Rate to base', get: (r) => r.rate },
      { label: 'In base', get: (r) => r.base },
      { label: 'Status', get: (r) => r.status },
    ]
  );

  return {
    status: 200,
    body: Buffer.from(csv, 'utf8'),
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="trek-statement-${id}.csv"`,
    },
  };
}
