--liquibase formatted sql
--changeset render:006
ALTER TABLE render_job DROP CONSTRAINT render_job_status_check;
ALTER TABLE render_job ADD CONSTRAINT render_job_status_check
 CHECK(status IN ('queued','running','publishing','succeeded','failed','cancelled'));
-- Old M0 demo jobs must never start automatically after an upgrade.
ALTER TABLE render_job ADD COLUMN executor_bucket text;
ALTER TABLE render_job ADD COLUMN lease uuid;
ALTER TABLE render_job ADD COLUMN lease_until timestamptz;
ALTER TABLE render_job ADD COLUMN retries integer NOT NULL DEFAULT 0;
ALTER TABLE render_job ADD COLUMN prepared jsonb;
ALTER TABLE render_job ADD COLUMN manifest_uri text;
ALTER TABLE render_job ADD COLUMN error jsonb;
CREATE INDEX render_job_pending ON render_job(project_id,version,executor_bucket,created_at)
 WHERE status IN ('queued','running','publishing');
