-- MINE OS API database schema (Postgres 14+).
-- Apply with: psql "$DATABASE_URL" -f schema.sql
-- The in-memory repository in src/store.ts implements the same contract for
-- development/tests; this schema is the production persistence target.
-- Principles: append-only audit, soft deletion for operational records,
-- optimistic locking via investigations.version, idempotency keys with TTL.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS sites (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  key_hash    TEXT NOT NULL UNIQUE,           -- SHA-256 hex digest; plaintext secrets never stored
  role        TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'engineer', 'admin')),
  sites       TEXT[] NOT NULL DEFAULT '{}',   -- empty = all sites (admin keys only)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS investigations (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       TEXT NOT NULL REFERENCES sites(id),
  title         TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  status        TEXT NOT NULL DEFAULT 'created'
                CHECK (status IN ('created', 'planning', 'awaiting_approval', 'completed', 'rejected', 'cancelled')),
  trigger       JSONB NOT NULL DEFAULT '{}'::jsonb,
  snapshot_id   TEXT,
  agent_ids     TEXT[] NOT NULL DEFAULT '{}',
  created_by    TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS investigations_site_created_idx
  ON investigations (site_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS investigations_site_status_idx
  ON investigations (site_id, status) WHERE deleted_at IS NULL;

-- Append-only audit trail. Application role must have no UPDATE/DELETE here.
-- `seq` is a monotonically increasing identity used for stable newest-first
-- ordering even when several entries share a millisecond timestamp.
CREATE TABLE IF NOT EXISTS audit_log (
  seq         BIGINT GENERATED ALWAYS AS IDENTITY,
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id    TEXT NOT NULL,
  role        TEXT NOT NULL,
  site_id     TEXT,
  action      TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor_idx ON audit_log (actor_id, at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  actor_id      TEXT NOT NULL,
  idem_key      TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status        INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (actor_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idempotency_expires_idx ON idempotency_keys (expires_at);

-- Shared fixed-window rate-limit counters (multi-instance safe; see
-- PostgresRateLimiter). One row per actor key, reset in place per window.
CREATE TABLE IF NOT EXISTS rate_windows (
  key          TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0)
);

-- Industrial device registry. Devices are registered per site and mapped to
-- the site's equipment ids (external_key, e.g. the gateway tag prefix or asset
-- id). last_seen_at is updated on every accepted telemetry batch, so "online"
-- is a freshness question, never the last known status flag.
CREATE TABLE IF NOT EXISTS devices (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      TEXT NOT NULL REFERENCES sites(id),
  name         TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  kind         TEXT NOT NULL CHECK (kind IN ('pump','generator','feeder','inverter','valve','sensor','meter','gateway','other')),
  external_key TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ,
  UNIQUE (site_id, external_key)
);
CREATE INDEX IF NOT EXISTS devices_site_idx ON devices (site_id);

-- Historical telemetry. Duplicate protection: one row per (device, metric,
-- observed_at) — re-delivery of the same reading is a no-op, counted as a
-- duplicate. Retention is enforced by the retention job (src/retention.ts).
CREATE TABLE IF NOT EXISTS telemetry_samples (
  seq         BIGINT GENERATED ALWAYS AS IDENTITY,
  site_id     TEXT NOT NULL,
  device_id   UUID NOT NULL REFERENCES devices(id),
  metric      TEXT NOT NULL,
  value       DOUBLE PRECISION NOT NULL,
  unit        TEXT,
  quality     REAL,
  observed_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (seq),
  UNIQUE (device_id, metric, observed_at)
);
CREATE INDEX IF NOT EXISTS telemetry_site_time_idx ON telemetry_samples (site_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS telemetry_device_time_idx ON telemetry_samples (device_id, observed_at DESC);

-- Durable outbox for Temporal workflow starts. The investigation row and its
-- outbox entry are the recovery record: a relay claims pending rows with a
-- lease (FOR UPDATE SKIP LOCKED), starts the workflow at-least-once under the
-- deterministic workflow id, and marks rows started/dead. Dead rows are kept
-- for operator inspection (never silently dropped).
CREATE TABLE IF NOT EXISTS workflow_outbox (
  investigation_id UUID PRIMARY KEY REFERENCES investigations(id),
  site_id         TEXT NOT NULL,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'started', 'dead')),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  workflow_id     TEXT,
  last_error      TEXT,
  lease_until     TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workflow_outbox_pending_idx
  ON workflow_outbox (next_attempt_at, created_at) WHERE status = 'pending';

-- Retention: delete expired idempotency keys and stale rate_windows rows
-- periodically; audit_log and investigations are retained per site
-- records-retention policy (soft delete only).
