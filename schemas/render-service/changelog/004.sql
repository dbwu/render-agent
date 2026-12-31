--liquibase formatted sql
--changeset render:004
ALTER TABLE render_snapshot DROP CONSTRAINT render_snapshot_status_check;
UPDATE render_snapshot SET status='needs_selection',seq=seq+1 WHERE status='awaiting_review';
ALTER TABLE render_snapshot ADD CONSTRAINT render_snapshot_status_check
 CHECK (status IN ('accepted','planning','planned','needs_input','failed','cancelled','generating','needs_selection','ready_to_compose'));

ALTER TABLE render_generation DROP CONSTRAINT render_generation_project_id_task_id_revision_shot_id_key;
ALTER TABLE render_generation ADD COLUMN attempt_no integer NOT NULL DEFAULT 1 CHECK(attempt_no>0);
ALTER TABLE render_generation ADD COLUMN parent_attempt_id uuid REFERENCES render_generation(attempt_id);
ALTER TABLE render_generation ADD COLUMN selected_range jsonb;
ALTER TABLE render_generation ADD COLUMN rejected_reason text;
ALTER TABLE render_generation ADD CONSTRAINT render_candidate_unique UNIQUE(project_id,task_id,revision,shot_id,attempt_no);
ALTER TABLE render_generation ADD CONSTRAINT render_selection_valid CHECK
 (selected_range IS NULL OR (status='succeeded' AND asset IS NOT NULL AND rejected_reason IS NULL));
CREATE UNIQUE INDEX render_selected_once ON render_generation(project_id,task_id,revision,shot_id)
 WHERE selected_range IS NOT NULL;
DROP INDEX render_approval_once;
CREATE UNIQUE INDEX render_approval_once ON render_generation(project_id,(approval->>'authorization_id'))
 WHERE position=0 OR attempt_no>1;
