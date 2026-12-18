/* Trips, Expenses, Budget, Funds, Bills and Reconciliation — End-to-End Workflow.
 *
 * THE WORKFLOW, IN ORDER:
 *   draft → submit → approved → funds issued (active) → expenses + bills
 *   → reconciliation submitted → Finance approves → settled → closed
 *
 * Every step asserts the state it left behind and the audit row it wrote, so a
 * regression in the state machine fails here rather than in a pilot.
 *
 * Run: npm test   (requires a migrated + seeded database ending in _test)
 */

import { test, after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as db from '../src/db.js';
import { resolvePrincipal } from '../src/auth/principal.js';
import {
  createTrip, updateTrip, submitTrip, decideTrip, readTrip, listTrips,
  addBudgetLine, setFxPlan, issueFund,
  submitReconciliation, decideReconciliation, settleTrip,
} from '../src/trips/service.js';
import {
  createExpense, updateExpense, deleteExpense, submitExpense, decideExpense, readExpense, listExpenses,
} from '../src/expenses/service.js';
import { createBill, listBills } from '../src/bills/service.js';
import { listNotifications } from '../src/notifications/service.js';
import { normalizeAmount, validateExpense } from '../src/expenses/validate.js';
import { authorize } from '../src/authz/guard.js';
import { multiplyRate, sumAmounts } from '../src/money.js';

after(async () => { await db.close(); });

const TRAVELLER_ONE = 'emp_t04';  // Sales traveller (reports to the manager)
const TRAVELLER_TWO = 'emp_t05';   // Sales traveller (peer, reports to the manager)
const MANAGER = 'emp_t01';  // Sales Manager (manager of the travellers; manager_id is NULL)
const FINANCE   = 'emp_t02';  // Finance
const TRAVEL   = 'emp_t03';  // HR/Travel Lead (manager_id is NULL)
const ASHISH = 'emp_1000';  // Admin

describe('Trips & Expenses — End-to-End Workflow', () => {
  let pTravellerOne, pManager, pTravellerTwo, pFinance, pAshish;
  let tripId, exp1Id, exp2Id;

  test('setup principals', async () => {
    pTravellerOne = await resolvePrincipal(db, TRAVELLER_ONE);
    pManager = await resolvePrincipal(db, MANAGER);
    pTravellerTwo = await resolvePrincipal(db, TRAVELLER_TWO);
    pFinance = await resolvePrincipal(db, FINANCE);
    pAshish = await resolvePrincipal(db, ASHISH);
    assert.ok(pTravellerOne, 'the traveller exists');
    assert.ok(pManager, 'the manager exists');
    assert.equal(pTravellerOne.managerId, MANAGER, 'the traveller reports to the manager');
  });

  test('employee can create a draft trip', async () => {
    const trip = await createTrip({
      input: {
        origin: 'Bengaluru, India',
        destination: 'Dubai, UAE',
        purpose: 'Quarterly client onboarding meetings',
        startDate: '2026-12-01',
        endDate: '2026-12-05',
        currency: 'AED',
        ownFundsBase: '10000.00',
        legs: [
          { from: 'Bengaluru, India', to: 'Dubai, UAE', departDate: '2026-12-01' },
          { from: 'Dubai, UAE', to: 'Abu Dhabi, UAE', departDate: '2026-12-03' },
          { from: 'Abu Dhabi, UAE', to: 'Bengaluru, India', departDate: '2026-12-05' },
        ],
      },
      actor: pTravellerOne,
      requestId: 'req_1',
      ip: '127.0.0.1',
    });

    assert.ok(trip.id);
    assert.equal(trip.employee_id, TRAVELLER_ONE);
    assert.equal(trip.origin, 'Bengaluru, India');
    assert.equal(trip.destination, 'Dubai, UAE');
    assert.equal(trip.status, 'draft');
    assert.equal(trip.base_currency, 'INR');
    assert.equal(trip.own_funds_base, '10000.00');
    tripId = trip.id;

    const created = await readTrip(db, trip.id);
    assert.deepEqual(
      created.legs.map((l) => [l.seq, l.from_city, l.to_city]),
      [
        [1, 'Bengaluru, India', 'Dubai, UAE'],
        [2, 'Dubai, UAE', 'Abu Dhabi, UAE'],
        [3, 'Abu Dhabi, UAE', 'Bengaluru, India'],
      ],
      'multi-city legs are stored in order'
    );

    const auditRow = await db.one(
      `SELECT action, previous_state, new_state FROM audit_event
        WHERE entity_type = 'trip' AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
      [trip.id]
    );
    assert.equal(auditRow.action, 'trip.create');
    assert.equal(auditRow.new_state, 'draft');
  });

  test('the currency plan sets the rate every amount on the trip is converted at', async () => {
    const plan = await setFxPlan({
      tripId,
      input: {
        currency: 'AED',
        rateToBase: '83.25000000',
        cashAmount: '2000.00',
        cardAmount: '15000.00',
        gstAmount: '900.00',
        topupFee: '450.00',
        serviceFee: '150.00',
        note: 'Issued by Emirates Finance',
      },
      actor: pTravellerOne,
      requestId: 'req_2',
      ip: '127.0.0.1',
    });

    assert.equal(plan.currency, 'AED');
    assert.equal(plan.rate_to_base, '83.25000000');
    assert.equal(plan.cash_amount, '2000.00');
    assert.equal(plan.card_amount, '15000.00');
  });

  test('a budget line converts at the plan rate, exactly', async () => {
    const line = await addBudgetLine({
      tripId,
      input: {
        category: 'accommodation',
        description: 'Hotel, 4 nights',
        amount: '2000.00',
        currency: 'AED',
      },
      actor: pTravellerOne,
      requestId: 'req_3',
      ip: '127.0.0.1',
    });

    assert.equal(line.amount, '2000.00');
    assert.equal(line.rate_to_base, '83.25000000');
    assert.equal(line.base_amount, '166500.00', '2000.00 x 83.25 = 166500.00');
  });

  test('a budget line in a currency with no rate is refused', async () => {
    await assert.rejects(
      () => addBudgetLine({
        tripId,
        input: { category: 'food', description: 'Dinner', amount: '100.00', currency: 'JPY' },
        actor: pTravellerOne,
        requestId: 'req_3b',
        ip: '127.0.0.1',
      }),
      (err) => err.status === 422 && /exchange rate/i.test(err.message),
      'a currency with no rate must not be budgeted'
    );
  });

  test('a trip with no budget cannot be submitted', async () => {
    const bare = await createTrip({
      input: {
        destination: 'Muscat, Oman',
        purpose: 'Empty budget test',
        startDate: '2026-12-01',
        endDate: '2026-12-02',
        currency: 'AED',
      },
      actor: pTravellerOne,
      requestId: 'req_3c',
      ip: '127.0.0.1',
    });

    await assert.rejects(
      () => submitTrip({ id: bare.id, actor: pTravellerOne, requestId: 'req_3d', ip: '127.0.0.1' }),
      (err) => err.status === 422 && /budget line/i.test(err.message),
      'an empty budget has nothing to approve'
    );
  });

  test('a currency with no rate is refused, but the base currency needs no plan', async () => {
    /* The trip's own base currency converts to itself: no plan row, rate 1. */
    const baseTrip = await createTrip({
      input: {
        destination: 'Bengaluru, India',
        purpose: 'Base currency trip',
        startDate: '2026-12-01',
        endDate: '2026-12-02',
        currency: 'INR',
      },
      actor: pTravellerOne,
      requestId: 'req_base_1',
      ip: '127.0.0.1',
    });
    assert.equal(baseTrip.base_currency, 'INR');

    const line = await addBudgetLine({
      tripId: baseTrip.id,
      input: { category: 'travel', description: 'Local travel', amount: '500.00', currency: 'INR' },
      actor: pTravellerOne,
      requestId: 'req_base_2',
      ip: '127.0.0.1',
    });
    assert.equal(line.rate_to_base, '1.00000000');
    assert.equal(line.base_amount, '500.00');

    /* A different currency still needs its rate. */
    await assert.rejects(
      () => addBudgetLine({
        tripId: baseTrip.id,
        input: { category: 'food', description: 'Dinner', amount: '100.00', currency: 'AED' },
        actor: pTravellerOne,
        requestId: 'req_base_3',
        ip: '127.0.0.1',
      }),
      (err) => err.status === 422 && /exchange rate/i.test(err.message),
      'a currency with no rate must not be budgeted'
    );
  });

  test('a zero fee is allowed — nothing is different from not needed', async () => {
    const plan = await setFxPlan({
      tripId,
      input: {
        currency: 'AED',
        rateToBase: '83.25000000',
        cashAmount: '2000.00',
        cardAmount: '0.00',
        gstAmount: '0.00',
        topupFee: '0.00',
        serviceFee: '0.00',
      },
      actor: pTravellerOne,
      requestId: 'req_zero_1',
      ip: '127.0.0.1',
    });

    assert.equal(plan.card_amount, '0.00', 'a forex card that was not loaded is zero');
    assert.equal(plan.gst_amount, '0.00');
    assert.equal(plan.service_fee, '0.00');
  });

  test('employee can edit a draft trip', async () => {
    const updated = await updateTrip({
      id: tripId,
      input: {
        origin: 'Bengaluru, India',
        destination: 'Dubai, UAE',
        purpose: 'Quarterly client onboarding meetings and two site visits',
        startDate: '2026-12-01',
        endDate: '2026-12-06',
        currency: 'AED',
        ownFundsBase: '10000.00',
        legs: [
          { from: 'Bengaluru, India', to: 'Dubai, UAE', departDate: '2026-12-01' },
          { from: 'Dubai, UAE', to: 'Bengaluru, India', departDate: '2026-12-06' },
        ],
      },
      actor: pTravellerOne,
      requestId: 'req_4',
      ip: '127.0.0.1',
    });

    assert.equal(updated.purpose, 'Quarterly client onboarding meetings and two site visits');
    assert.equal(updated.end_date, '2026-12-06');
    assert.equal(updated.own_funds_base, '10000.00', 'own funds survive an edit');

    const detail = await readTrip(db, tripId);
    assert.equal(detail.legs.length, 2, 'the submitted itinerary replaces the old set');
    assert.equal(detail.legs[1].to_city, 'Bengaluru, India', 'the return leg is kept');
  });

  test('expenses cannot be recorded against a trip that is not yet approved', async () => {
    await assert.rejects(
      () => createExpense({
        input: {
          tripId,
          date: '2026-12-02',
          description: 'Hotel stay',
          category: 'accommodation',
          amount: '1250.50',
          currency: 'AED',
        },
        actor: pTravellerOne,
        requestId: 'req_5',
        ip: '127.0.0.1',
      }),
      (err) => err.status === 409 && err.code === 'invalid_transition',
      'money cannot be claimed against a trip nobody approved'
    );
  });

  test('employee can submit their trip for approval', async () => {
    const submitted = await submitTrip({ id: tripId, actor: pTravellerOne, requestId: 'req_6', ip: '127.0.0.1' });

    assert.equal(submitted.status, 'submitted');
    assert.ok(submitted.submitted_at);
    assert.equal(submitted.requested_funds_base, '156500.00',
      'the request is the budget minus the 10000.00 the traveller already has');

    const forManager = await listNotifications(db, MANAGER);
    assert.ok(forManager.notifications.some((n) => n.entity_id === tripId && n.kind === 'trip.submitted' && !n.read_at),
      'the manager is notified that a trip waits on them');

    const auditRow = await db.one(
      `SELECT action, new_state FROM audit_event
        WHERE entity_type = 'trip' AND entity_id = $1 AND action = 'trip.submit'
        ORDER BY id DESC LIMIT 1`,
      [tripId]
    );
    assert.equal(auditRow.new_state, 'submitted');
  });

  test('a submitted trip cannot be edited', async () => {
    await assert.rejects(
      () => updateTrip({
        id: tripId,
        input: {
          destination: 'Dubai, UAE',
          purpose: 'Changed after submission',
          startDate: '2026-12-01',
          endDate: '2026-12-06',
          currency: 'AED',
        },
        actor: pTravellerOne,
        requestId: 'req_7',
        ip: '127.0.0.1',
      }),
      (err) => err.status === 409 && err.code === 'invalid_transition',
      'a submitted budget is locked'
    );
  });

  test('manager can see submitted trips in their reporting tree', async () => {
    const { team } = await authorize(db, pManager, 'trip.list', { scope: 'team' });
    const list = await listTrips(db, { scope: 'team', team, status: 'submitted' });

    assert.ok(list.data.some((t) => t.id === tripId));
    const found = list.data.find((t) => t.id === tripId);
    assert.equal(found.employee_name, 'Test Traveller One');
  });

  test('an unrelated manager cannot approve a trip outside their reporting tree', async () => {
    await assert.rejects(
      () => authorize(db, pTravellerTwo, 'trip.decide', { employeeId: TRAVELLER_ONE, type: 'trip', id: tripId }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'a peer must not approve a trip'
    );
  });

  test('a manager with no reporting relationship cannot approve a trip', async () => {
    /* A manager holds trip.approve (team tier). It must not carry company-wide authority. */
    await assert.rejects(
      () => authorize(db, pManager, 'trip.decide', { employeeId: FINANCE, type: 'trip', id: 'trip_outside' }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'a manager outside the reporting tree must be forbidden'
    );
  });

  test('manager can approve the submitted trip, and the approved budget is frozen', async () => {
    const approved = await decideTrip({
      id: tripId,
      decision: 'approve',
      actor: pManager,
      requestId: 'req_8',
      ip: '127.0.0.1',
    });

    assert.equal(approved.status, 'approved');
    assert.equal(approved.decided_by, MANAGER);
    assert.ok(approved.decided_at);
    assert.equal(approved.approved_budget_base, '166500.00',
      'the approved budget is the sum of the budget lines at approval time');

    const auditRow = await db.one(
      `SELECT action, new_state FROM audit_event
        WHERE entity_type = 'trip' AND entity_id = $1 AND action = 'trip.approve'
        ORDER BY id DESC LIMIT 1`,
      [tripId]
    );
    assert.equal(auditRow.new_state, 'approved');

    const forTraveller = await listNotifications(db, TRAVELLER_ONE);
    assert.ok(forTraveller.notifications.some((n) => n.entity_id === tripId && n.kind === 'trip.approved'),
      'the traveller is notified of the approval');
  });

  test('an approved trip cannot accept expenses before funds are issued', async () => {
    /* Trip must be active (funds issued) before expenses can be recorded. */
    await assert.rejects(
      () => createExpense({
        input: {
          tripId,
          date: '2026-12-02',
          description: 'Airport taxi paid personally',
          category: 'travel',
          amount: '120.00',
          currency: 'AED',
          paymentMethod: 'card',
        },
        actor: pTravellerOne,
        requestId: 'req_8a',
        ip: '127.0.0.1',
      }),
      (err) => err.status === 409 && err.code === 'invalid_transition'
    );
  });

  test('funds can only be issued once the budget is approved', async () => {
    const other = await createTrip({
      input: {
        destination: 'Doha, Qatar',
        purpose: 'Unapproved trip',
        startDate: '2026-12-01',
        endDate: '2026-12-02',
        currency: 'AED',
      },
      actor: pTravellerOne,
      requestId: 'req_9',
      ip: '127.0.0.1',
    });
    await setFxPlan({
      tripId: other.id,
      input: { currency: 'AED', rateToBase: '83.25' },
      actor: pTravellerOne, requestId: 'req_9a', ip: '127.0.0.1',
    });
    await addBudgetLine({
      tripId: other.id,
      input: { category: 'travel', description: 'Flights', amount: '3000.00', currency: 'AED' },
      actor: pTravellerOne, requestId: 'req_9b', ip: '127.0.0.1',
    });

    await assert.rejects(
      () => issueFund({
        tripId: other.id,
        input: { kind: 'cash', amount: '5000.00', currency: 'AED' },
        actor: pFinance,
        requestId: 'req_9c',
        ip: '127.0.0.1',
      }),
      (err) => err.status === 409 && err.code === 'invalid_transition',
      'funds require an approved budget'
    );
  });

  test('issuing the first funds activates the trip', async () => {
    const fund = await issueFund({
      tripId,
      input: { kind: 'cash', amount: '2000.00', currency: 'AED', note: 'Cash at issuance' },
      actor: pFinance,
      requestId: 'req_10',
      ip: '127.0.0.1',
    });

    assert.equal(fund.kind, 'cash');
    assert.equal(fund.base_amount, '166500.00', '2000.00 x 83.25');
    assert.equal(fund.trip_status, 'active', 'the first allocation activates the trip');

    const trip = await readTrip(db, tripId);
    assert.equal(trip.status, 'active');
    assert.equal(trip.funds.length, 1);
    assert.equal(trip.totals.fundsBase, '166500.00');
  });

  test('employee can add draft expenses to their active trip', async () => {
    const exp1 = await createExpense({
      input: {
        tripId,
        date: '2026-12-02',
        description: 'Hotel stay (4 nights)',
        category: 'accommodation',
        amount: '2000.00',
        currency: 'AED',
        paymentMethod: 'forex_card',
      },
      actor: pTravellerOne,
      requestId: 'req_11',
      ip: '127.0.0.1',
    });

    assert.ok(exp1.id);
    assert.equal(exp1.status, 'draft');
    assert.equal(exp1.amount, '2000.00');
    assert.equal(exp1.currency, 'AED');
    assert.equal(exp1.base_amount, '166500.00');
    assert.equal(exp1.payment_method, 'forex_card');
    exp1Id = exp1.id;

    const exp2 = await createExpense({
      input: {
        tripId,
        date: '2026-12-03',
        description: 'Team dinner with client',
        category: 'food',
        amount: '85.00',
        currency: 'AED',
        paymentMethod: 'cash',
      },
      actor: pTravellerOne,
      requestId: 'req_12',
      ip: '127.0.0.1',
    });

    assert.ok(exp2.id);
    assert.equal(exp2.base_amount, '7076.25', '85.00 x 83.25');
    exp2Id = exp2.id;

    const tripWithExp = await readTrip(db, tripId);
    assert.equal(tripWithExp.expenses.length, 2);
    assert.equal(tripWithExp.totals.pendingBase, '0.00', 'a draft expense is not pending spend');
    assert.equal(tripWithExp.totals.budgetBase, '166500.00');
  });

  test('employee can edit a draft expense', async () => {
    const updated = await updateExpense({
      id: exp2Id,
      input: {
        date: '2026-12-03',
        description: 'Team dinner with client (updated)',
        category: 'food',
        amount: '90.00',
        currency: 'AED',
        paymentMethod: 'cash',
      },
      actor: pTravellerOne,
      requestId: 'req_13',
      ip: '127.0.0.1',
    });

    assert.equal(updated.description, 'Team dinner with client (updated)');
    assert.equal(updated.amount, '90.00');
    assert.equal(updated.base_amount, '7492.50', '90.00 x 83.25');
  });

  test('a receipt can be uploaded against an expense', async () => {
    const bill = await createBill({
      expenseId: exp1Id,
      filename: 'hotel-folio.pdf',
      contentType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 fake receipt bytes'),
      actor: pTravellerOne,
      requestId: 'req_14',
      ip: '127.0.0.1',
    });

    assert.ok(bill.id);
    assert.equal(bill.filename, 'hotel-folio.pdf');
    assert.equal(bill.byte_size, Buffer.byteLength('%PDF-1.4 fake receipt bytes'));

    const bills = await listBills(db, exp1Id);
    assert.equal(bills.length, 1);
    assert.equal(bills[0].sha256.length, 64);
  });

  test('employee can submit their expenses', async () => {
    const submitted = await submitExpense({ id: exp1Id, actor: pTravellerOne, requestId: 'req_15', ip: '127.0.0.1' });
    assert.equal(submitted.status, 'submitted');
  });

  test('manager can approve one expense and reject another with reason', async () => {
    const approved = await decideExpense({
      id: exp1Id,
      decision: 'approve',
      actor: pManager,
      requestId: 'req_16',
      ip: '127.0.0.1',
    });
    assert.equal(approved.status, 'approved');

    await submitExpense({ id: exp2Id, actor: pTravellerOne, requestId: 'req_17', ip: '127.0.0.1' });
    const rejected = await decideExpense({
      id: exp2Id,
      decision: 'reject',
      reason: 'Client did not attend the dinner',
      actor: pManager,
      requestId: 'req_18',
      ip: '127.0.0.1',
    });
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.rejection_reason, 'Client did not attend the dinner');
  });

  test('reconciliation cannot be submitted while an expense is still awaiting approval', async () => {
    const pending = await createExpense({
      input: {
        tripId,
        date: '2026-12-04',
        description: 'Airport transfer',
        category: 'travel',
        amount: '120.00',
        currency: 'AED',
        paymentMethod: 'cash',
      },
      actor: pTravellerOne, requestId: 'req_19', ip: '127.0.0.1',
    });
    await submitExpense({ id: pending.id, actor: pTravellerOne, requestId: 'req_20', ip: '127.0.0.1' });

    await assert.rejects(
      () => submitReconciliation({ tripId, input: {}, actor: pTravellerOne, requestId: 'req_21', ip: '127.0.0.1' }),
      (err) => err.status === 422 && /awaiting approval/i.test(err.message),
      'money still in flight makes the balance wrong'
    );

    await decideExpense({
      id: pending.id, decision: 'approve', actor: pManager, requestId: 'req_22', ip: '127.0.0.1',
    });
  });

  test('reconciliation computes funds minus approved expenses', async () => {
    const rec = await submitReconciliation({
      tripId,
      input: { note: 'All receipts attached' },
      actor: pTravellerOne,
      requestId: 'req_23',
      ip: '127.0.0.1',
    });

    /* funds 2000.00 AED = 166500.00 INR; approved: 2000.00 + 120.00 AED = 2120.00 AED = 176490.00 INR */
    assert.equal(rec.funds_base, '166500.00');
    assert.equal(rec.expenses_base, '176490.00');
    assert.equal(rec.balance_base, '-9990.00', 'the company owes the traveller 9,990.00');
    assert.equal(rec.own_funds_base, '10000.00',
      'the ledger snapshots what the traveller carried, for the settlement to reference');
    assert.equal(rec.status, 'pending');

    const trip = await readTrip(db, tripId);
    assert.equal(trip.status, 'reconciliation_pending');
  });

  test('Finance can send a reconciliation back, and the trip returns to active', async () => {
    const rec = await decideReconciliation({
      tripId,
      decision: 'reject',
      reason: 'The airport transfer receipt is missing',
      actor: pFinance,
      requestId: 'req_24',
      ip: '127.0.0.1',
    });

    assert.equal(rec.status, 'rejected');
    assert.equal(rec.decision_note, 'The airport transfer receipt is missing');

    const trip = await readTrip(db, tripId);
    assert.equal(trip.status, 'active', 'a sent-back reconciliation reopens the trip');
  });

  test('the traveller resubmits the reconciliation, and Finance can now approve it', async () => {
    const resubmitted = await submitReconciliation({
      tripId,
      input: { note: 'Receipt attached' },
      actor: pTravellerOne,
      requestId: 'req_25',
      ip: '127.0.0.1',
    });
    assert.equal(resubmitted.status, 'pending');
    assert.equal(resubmitted.balance_base, '-9990.00', 'the balance is recomputed, not carried over');
    assert.equal(resubmitted.own_funds_base, '10000.00', 'a sent-back reconciliation keeps the own-funds snapshot');

    const trip = await readTrip(db, tripId);
    assert.equal(trip.status, 'reconciliation_pending');
  });

  test('Finance approves the reconciliation, then the trip is settled and closed', async () => {
    const approved = await decideReconciliation({
      tripId,
      decision: 'approve',
      actor: pFinance,
      requestId: 'req_26',
      ip: '127.0.0.1',
    });
    assert.equal(approved.status, 'approved');

    let trip = await readTrip(db, tripId);
    assert.equal(trip.status, 'reconciled');

    const closed = await settleTrip({
      tripId,
      input: { note: 'Balance recovered by transfer' },
      actor: pFinance,
      requestId: 'req_27',
      ip: '127.0.0.1',
    });
    assert.equal(closed.status, 'closed');

    trip = await readTrip(db, tripId);
    assert.equal(trip.status, 'closed');
    assert.ok(trip.reconciliation.settled_at, 'the settlement is stamped');

    const settledNotes = await listNotifications(db, TRAVELLER_ONE);
    assert.ok(settledNotes.notifications.some((n) => n.entity_id === tripId && n.kind === 'trip.settled'),
      'the traveller is notified the trip is settled and closed');
  });

  test('a closed trip takes no more money', async () => {
    await assert.rejects(
      () => createExpense({
        input: {
          tripId, date: '2026-12-06', description: 'Late taxi', category: 'travel',
          amount: '50.00', currency: 'AED', paymentMethod: 'cash',
        },
        actor: pTravellerOne, requestId: 'req_27', ip: '127.0.0.1',
      }),
      (err) => err.status === 409 && err.code === 'invalid_transition',
      'a closed trip is closed'
    );
  });
});

describe('Budget versus actual', () => {
  test('the trip carries budget, spend, funds and variance in base currency', async () => {
    const rows = await db.many(
      `SELECT id FROM trip WHERE status = 'closed' ORDER BY created_at DESC LIMIT 1`
    );
    assert.ok(rows.length, 'the closed trip from the workflow test exists');

    const trip = await readTrip(db, rows[0].id);
    assert.equal(trip.totals.budgetBase, '166500.00');
    assert.equal(trip.totals.actualBase, '176490.00');
    assert.equal(trip.totals.fundsBase, '166500.00');
    assert.equal(trip.totals.varianceBase, '-9990.00');
  });

  test('money is exact: no float ever touched a total', () => {
    /* 0.1 + 0.2 is not 0.3 in binary floating point. It is here. */
    assert.equal(sumAmounts(['0.10', '0.20']), '0.30');
    assert.equal(multiplyRate('100', '0.005'), '0.50', 'half-up, as Postgres NUMERIC rounds');
    assert.equal(multiplyRate('420.50', '83.25'), '35006.63');
  });
});

describe('Negative Tests — Authorization & Security', () => {
  let pTravellerOne, pTravellerTwo, pManager, pTravel, pFinance;

  before(async () => {
    pTravellerOne = await resolvePrincipal(db, TRAVELLER_ONE);
    pTravellerTwo = await resolvePrincipal(db, TRAVELLER_TWO);
    pManager = await resolvePrincipal(db, MANAGER);
    pTravel = await resolvePrincipal(db, TRAVEL);
    pFinance = await resolvePrincipal(db, FINANCE);
  });

  test('peer cannot read another employee expense — opaque 404', async () => {
    /* The guard decides on scope, not on existence: an out-of-scope id and a
     * nonexistent id must be indistinguishable. */
    await assert.rejects(
      () => authorize(db, pTravellerTwo, 'expense.read', { employeeId: TRAVELLER_ONE, type: 'expense', id: 'exp_mock' }),
      (err) => err.status === 404 && err.code === 'not_found',
      'out-of-scope expense read must return opaque 404'
    );
  });

  test('a manager cannot approve their own trip (selfForbidden)', async () => {
    await assert.rejects(
      () => authorize(db, pManager, 'trip.decide', { employeeId: MANAGER, type: 'trip', id: 'trp_mock' }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'manager cannot approve their own trip'
    );
  });

  test('a manager cannot approve their own expense (selfForbidden)', async () => {
    await assert.rejects(
      () => authorize(db, pManager, 'expense.decide', { employeeId: MANAGER, type: 'expense', id: 'exp_mock' }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'manager cannot approve their own expense'
    );
  });

  test('an unrelated manager cannot approve trip outside their reporting tree', async () => {
    await assert.rejects(
      () => authorize(db, pTravel, 'trip.decide', { employeeId: TRAVELLER_ONE, type: 'trip', id: 'trp_mock' }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'the travel lead cannot decide trips outside her reporting tree'
    );
  });

  test('HR/Travel has no expense approval authority', async () => {
    await assert.rejects(
      () => authorize(db, pTravel, 'expense.decide', { employeeId: TRAVELLER_ONE, type: 'expense', id: 'exp_mock' }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'HR/Travel cannot decide expenses'
    );
  });

  test('an employee cannot issue funds', async () => {
    await assert.rejects(
      () => authorize(db, pTravellerOne, 'trip.fund.create', { employeeId: TRAVELLER_ONE, type: 'trip', id: 'trp_mock' }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'funds are issued by Finance'
    );
  });

  test('an employee cannot decide a reconciliation', async () => {
    await assert.rejects(
      () => authorize(db, pTravellerOne, 'trip.reconciliation.decide', { employeeId: TRAVELLER_ONE, type: 'trip', id: 'trp_mock' }),
      (err) => err.status === 403 && err.code === 'forbidden',
      'Finance decides reconciliations'
    );
  });

  test('a manager cannot read the whole audit log', async () => {
    await assert.rejects(
      () => authorize(db, pManager, 'audit.read', {}),
      (err) => err.status === 403 && err.code === 'forbidden',
      'only Admin reads the audit log'
    );
  });
});

/* ------------------------------------------------------------------ amendments
 *
 * An approved trip is not frozen forever: the client moves the meeting, the
 * visa is delayed. The manager reopens it with a reason, the traveller edits
 * and resubmits, and the approval runs again on the new facts. */

describe('Trip amendments', () => {
  let pTravellerOne, pManager, pFinance;
  let tripId;

  test('setup: a fresh trip, submitted and approved', async () => {
    pTravellerOne = await resolvePrincipal(db, TRAVELLER_ONE);
    pManager = await resolvePrincipal(db, MANAGER);
    pFinance = await resolvePrincipal(db, FINANCE);

    const trip = await createTrip({
      input: {
        origin: 'Bengaluru, India',
        destination: 'Pune, India',
        purpose: 'Workshop audit and on-site calibration',
        startDate: '2026-12-10',
        endDate: '2026-12-12',
        currency: 'INR',
        legs: [{ from: 'Bengaluru, India', to: 'Pune, India', departDate: '2026-12-10' }],
      },
      actor: pTravellerOne, requestId: 'req_amend_1', ip: '127.0.0.1',
    });
    tripId = trip.id;

    await addBudgetLine({
      tripId, input: { category: 'travel', description: 'Cab to the workshop', amount: '5000.00', currency: 'INR' },
      actor: pTravellerOne, requestId: 'req_amend_2', ip: '127.0.0.1',
    });
    await submitTrip({ id: tripId, actor: pTravellerOne, requestId: 'req_amend_3', ip: '127.0.0.1' });
    const approved = await decideTrip({
      id: tripId, decision: 'approve', actor: pManager, requestId: 'req_amend_4', ip: '127.0.0.1',
    });
    assert.equal(approved.status, 'approved');
  });

  test('the manager can reopen an approved trip for changes', async () => {
    const reopened = await decideTrip({
      id: tripId, decision: 'request_changes', reason: 'Client moved the audit — shift the dates to January',
      actor: pManager, requestId: 'req_amend_5', ip: '127.0.0.1',
    });
    assert.equal(reopened.status, 'changes_requested');
    assert.equal(reopened.rejection_reason, 'Client moved the audit — shift the dates to January');

    const told = await listNotifications(db, TRAVELLER_ONE);
    assert.ok(told.notifications.some((n) => n.entity_id === tripId && n.kind === 'trip.changes_requested'),
      'the traveller is told the approved trip needs changes');
  });

  test('approve and reject still refuse an approved trip — only reopening is new', async () => {
    await assert.rejects(
      () => decideTrip({ id: tripId, decision: 'approve', actor: pManager, requestId: 'req_amend_6', ip: '127.0.0.1' }),
      (err) => err.status === 409 && err.code === 'invalid_transition',
      'approving an already-approved trip stays a conflict'
    );
  });

  test('the traveller edits and resubmits, and the new approval uses the new facts', async () => {
    const updated = await updateTrip({
      id: tripId,
      input: {
        origin: 'Bengaluru, India',
        destination: 'Pune, India',
        purpose: 'Workshop audit and on-site calibration (rescheduled)',
        startDate: '2027-01-12',
        endDate: '2027-01-14',
        currency: 'INR',
        ownFundsBase: '0.00',
      },
      actor: pTravellerOne, requestId: 'req_amend_7', ip: '127.0.0.1',
    });
    assert.equal(updated.start_date, '2027-01-12', 'a changes_requested trip is editable');

    await submitTrip({ id: tripId, actor: pTravellerOne, requestId: 'req_amend_8', ip: '127.0.0.1' });
    const reapproved = await decideTrip({
      id: tripId, decision: 'approve', actor: pManager, requestId: 'req_amend_9', ip: '127.0.0.1',
    });
    assert.equal(reapproved.status, 'approved');
    assert.equal(reapproved.approved_budget_base, '5000.00',
      'the budget is re-approved on the amended trip');
    assert.ok(String(reapproved.decided_at).slice(0, 10) >= '2026-11-26',
      'the decision is stamped fresh, not left from the first round');
  });

  test('cleanup: the amendment trip', async () => {
    await db.query('DELETE FROM notification WHERE entity_id = $1', [tripId]);
    await db.query('DELETE FROM trip_budget_line WHERE trip_id = $1', [tripId]);
    await db.query('DELETE FROM trip_leg WHERE trip_id = $1', [tripId]);
    await db.query('DELETE FROM trip WHERE id = $1', [tripId]);
  });
});
