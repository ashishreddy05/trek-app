-- 016_ai_assistant.sql
-- Bring-your-own-key AI assistance.
--
-- The key is the user's own provider key (OpenAI, Anthropic, Gemini). It is
-- stored ENCRYPTED (AES-256-GCM, key derived from the server-only AI_SECRET
-- env) and is never returned by any API, never logged, and never sent
-- anywhere except the provider the user chose. The API returns only a masked
-- hint (last four characters) so the user can tell a key is configured.
--
-- ai_usage records every call's exact token counts and an estimated cost, so
-- each person can see what their own assistant use spends. Cost is an
-- estimate from the catalogue's published prices, not a bill.

CREATE TABLE ai_setting (
  employee_id   text PRIMARY KEY REFERENCES employee(id),
  provider      text NOT NULL,
  model         text NOT NULL,
  key_encrypted text NOT NULL,
  key_hint      text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_usage (
  id                text PRIMARY KEY DEFAULT 'aiu_' || encode(gen_random_bytes(8), 'hex'),
  employee_id       text NOT NULL REFERENCES employee(id),
  purpose           text NOT NULL,
  provider          text NOT NULL,
  model             text NOT NULL,
  prompt_tokens     integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  cost_usd          numeric(12, 6) NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ai_usage_employee_idx ON ai_usage (employee_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trek_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ai_setting TO trek_app;
    GRANT SELECT, INSERT ON ai_usage TO trek_app;
  END IF;
END $$;
