--liquibase formatted sql
--changeset render:003
ALTER TABLE render_snapshot DROP CONSTRAINT IF EXISTS render_snapshot_status_check;
ALTER TABLE render_snapshot ADD CONSTRAINT render_snapshot_status_check
 CHECK (status IN ('accepted','planning','planned','needs_input','failed','cancelled','generating','awaiting_review'));

CREATE TABLE IF NOT EXISTS render_generation (
  project_id text NOT NULL,
  task_id text NOT NULL,
  revision integer NOT NULL,
  shot_id text NOT NULL,
  position integer NOT NULL,
  attempt_id uuid PRIMARY KEY,
  approval jsonb NOT NULL,
  origin text NOT NULL,
  request jsonb NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','submitting','unknown','queued','running','cancelled','failed','deleted','succeeded')),
  external_id text,
  diagnostic text,
  progress double precision,
  queue_position integer,
  error_code text,
  asset jsonb,
  cancel_sent boolean NOT NULL DEFAULT false,
  download_failures integer NOT NULL DEFAULT 0,
  claim_id uuid,
  submitted_at timestamptz,
  checked_at timestamptz,
  FOREIGN KEY(project_id,task_id,revision) REFERENCES render_snapshot,
  UNIQUE(project_id,task_id,revision,shot_id),
  UNIQUE(origin,external_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS render_approval_once ON render_generation
 (project_id,(approval->>'authorization_id')) WHERE position=0;
