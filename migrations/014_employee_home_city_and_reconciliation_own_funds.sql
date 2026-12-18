-- 014_employee_home_city_and_reconciliation_own_funds.sql
-- 1. Server-side persistence for employee home city / departure base.
-- 2. Explicit own_funds_base tracking in trip_reconciliation ledger.

ALTER TABLE employee ADD COLUMN IF NOT EXISTS home_city text;

ALTER TABLE trip_reconciliation ADD COLUMN IF NOT EXISTS own_funds_base numeric(14, 2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'trip_reconciliation_own_funds_non_negative'
  ) THEN
    ALTER TABLE trip_reconciliation ADD CONSTRAINT trip_reconciliation_own_funds_non_negative CHECK (own_funds_base >= 0);
  END IF;
END $$;

-- Backfill own_funds_base from trip for any existing reconciliations
UPDATE trip_reconciliation r
   SET own_funds_base = t.own_funds_base
  FROM trip t
 WHERE r.trip_id = t.id AND t.own_funds_base > 0;
