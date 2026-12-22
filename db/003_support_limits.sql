-- Each actor reuses a single window across API processes and serverless instances.
CREATE TABLE support_limits (
  actor_id uuid PRIMARY KEY REFERENCES actors ON DELETE CASCADE,
  resets_at timestamptz NOT NULL,
  used smallint NOT NULL CHECK (used BETWEEN 1 AND 60)
);
