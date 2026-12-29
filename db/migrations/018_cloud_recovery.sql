-- Durable intent before the non-idempotent GitHub workflow dispatch.
CREATE TABLE cloud_dispatch_intents (
  build_run_id bigint PRIMARY KEY REFERENCES build_runs(id),
  job_id bigint NOT NULL UNIQUE REFERENCES job_queue(id),
  state text NOT NULL CHECK (state IN ('dispatching','confirmed','uncertain')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cloud_dispatch_recovery ON cloud_dispatch_intents(updated_at) WHERE state='dispatching';
ALTER TABLE build_runs
  ADD COLUMN cloud_sync_attempted_at timestamptz,
  ADD COLUMN cloud_sync_verified_at timestamptz,
  ADD COLUMN cloud_sync_error text CHECK (cloud_sync_error IS NULL OR cloud_sync_error IN ('upstream-unavailable','lineage-mismatch','artifact-unavailable')),
  ADD COLUMN cloud_run_attempt integer;
CREATE INDEX cloud_sync_candidates ON build_runs(cloud_sync_attempted_at NULLS FIRST) WHERE github_run_id IS NOT NULL;

-- One bounded recovery request per GUID. A failed/ambiguous replay is visible, not endlessly repeated.
CREATE TABLE cloud_webhook_replays (
  guid text PRIMARY KEY,
  delivery_id bigint NOT NULL,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz
);
CREATE TABLE cloud_webhook_scan (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  attempted_at timestamptz NOT NULL,
  verified_at timestamptz
);
