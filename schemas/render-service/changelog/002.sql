--liquibase formatted sql
--changeset render:002
ALTER TABLE render_snapshot ADD COLUMN IF NOT EXISTS plan jsonb;
ALTER TABLE render_snapshot ADD COLUMN IF NOT EXISTS issues jsonb;
ALTER TABLE render_snapshot DROP CONSTRAINT IF EXISTS render_snapshot_status_check;
ALTER TABLE render_snapshot ADD CONSTRAINT render_snapshot_status_check
 CHECK (status IN ('accepted','planning','planned','needs_input','failed','cancelled'));
