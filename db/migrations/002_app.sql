-- Conversations and the effects of the workflows.

-- Collected but unauthenticated credentials are removed before a state is written.
CREATE TABLE conversations (
  conversation_id uuid PRIMARY KEY,
  state           jsonb NOT NULL,
  history         jsonb NOT NULL,
  chat_context    jsonb NOT NULL,
  summary         text NOT NULL,
  pending_summary jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Idempotency record: one row per applied operation, written with its effect in one transaction.
CREATE TABLE operations (
  operation_id text PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('change_scheduled', 'employee_callback', 'callback_scheduled')),
  customer_id  text NOT NULL,
  request      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- The pending Abschlag of a customer; a newer operation replaces it.
CREATE TABLE scheduled_changes (
  customer_id  text PRIMARY KEY,
  amount       numeric(10, 2) NOT NULL CHECK (amount > 0),
  operation_id text NOT NULL REFERENCES operations,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE callbacks (
  operation_id     text PRIMARY KEY REFERENCES operations,
  customer_id      text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('employee', 'scheduled')),
  requested_amount numeric(10, 2),
  topic            text,
  time_window      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (CASE kind
           WHEN 'employee' THEN requested_amount IS NOT NULL
           ELSE topic IS NOT NULL AND time_window IS NOT NULL
         END)
);
