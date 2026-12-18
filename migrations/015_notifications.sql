-- 015_notifications.sql
-- The in-app notification store. "Records first, delivery second": every
-- workflow moment that waits on a person writes a row here, inside the same
-- transaction as the state change. The sidebar bell reads these rows; email
-- delivery (sendNotificationEmail) is a best-effort step after commit and
-- stamps emailed_at when it succeeds, so a later sweep can retry unsent mail.

CREATE TABLE notification (
  id            text PRIMARY KEY DEFAULT 'ntf_' || encode(gen_random_bytes(8), 'hex'),
  company_id    text REFERENCES company(id) DEFAULT 'co_trek',
  recipient_id  text NOT NULL REFERENCES employee(id),
  kind          text NOT NULL,
  title         text NOT NULL,
  body          text NOT NULL,
  entity_type   text,
  entity_id     text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  read_at       timestamptz,
  emailed_at    timestamptz
);

CREATE INDEX notification_recipient_idx ON notification (recipient_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trek_app') THEN
    GRANT SELECT, INSERT, UPDATE ON notification TO trek_app;
  END IF;
END $$;
