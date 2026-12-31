--liquibase formatted sql
--changeset render:005
ALTER TABLE render_snapshot DROP CONSTRAINT render_snapshot_status_check;
ALTER TABLE render_snapshot ADD CONSTRAINT render_snapshot_status_check
 CHECK (status IN ('accepted','planning','planned','needs_input','failed','cancelled','generating','needs_selection','ready_to_compose','awaiting_ack','delivered'));

CREATE TABLE render_delivery (
 delivery_id uuid PRIMARY KEY,
 project_id text NOT NULL,
 task_id text NOT NULL,
 revision integer NOT NULL,
 source_seq integer NOT NULL,
 result jsonb NOT NULL,
 manifest jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 receipt jsonb,
 acknowledged_at timestamptz,
 UNIQUE(project_id,task_id,revision,source_seq),
 FOREIGN KEY(project_id,task_id,revision) REFERENCES render_snapshot(project_id,task_id,revision)
);
ALTER TABLE render_snapshot ADD COLUMN delivery_id uuid REFERENCES render_delivery(delivery_id);
ALTER TABLE render_snapshot ADD CONSTRAINT render_delivery_status CHECK
 ((status IN ('awaiting_ack','delivered')) = (delivery_id IS NOT NULL));
