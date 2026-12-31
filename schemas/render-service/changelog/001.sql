--liquibase formatted sql
--changeset render:001
CREATE TABLE IF NOT EXISTS render_task (
  project_id text NOT NULL,
  task_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  PRIMARY KEY(project_id,task_id)
);
CREATE TABLE IF NOT EXISTS render_snapshot (
  project_id text NOT NULL,
  task_id text NOT NULL,
  revision integer NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted','cancelled')),
  seq integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,task_id,revision),
  FOREIGN KEY(project_id,task_id) REFERENCES render_task(project_id,task_id)
);
CREATE TABLE IF NOT EXISTS render_job (
  project_id text NOT NULL,
  job_id uuid PRIMARY KEY,
  run_id text NOT NULL,
  stage text NOT NULL CHECK (stage='render'),
  version text NOT NULL,
  attempt integer NOT NULL CHECK (attempt > 0),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(project_id,run_id,stage,version,attempt)
);
