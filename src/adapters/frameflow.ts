import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../infrastructure/database.js';
import { id, positiveInt, Problem, text } from '../modules/task/input.js';
import { validatePaths } from '../modules/assets/frameflow.js';
import type { FrameConfig } from '../infrastructure/frameflow.js';

export const job = z.strictObject({
  run_id: id,
  stage: z.literal('render'),
  version: id.refine((v) => v.toLowerCase() !== 'latest'),
  attempt: positiveInt,
  prompt: text,
  upstream_manifests: z.array(text),
  output_prefix: text,
});
export type FrameJob = z.output<typeof job>;
interface Receipt {
  job_id: string;
  status: string;
  same?: boolean;
}

export async function queue(
  db: Database,
  project: string,
  input: z.output<typeof job>,
  config?: FrameConfig,
) {
  if (config) validatePaths(project, input, config);
  return db.transaction(async (q) => {
    const key = [
      project,
      input.run_id,
      input.stage,
      input.version,
      input.attempt,
      JSON.stringify(input),
    ];
    const [created] = await q<Receipt>(
      'INSERT INTO render_job(project_id,run_id,stage,version,attempt,payload,job_id,executor_bucket) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING job_id,status',
      [...key, randomUUID(), config?.bucket ?? null],
    );
    if (created) return { value: created, replay: false };
    const [prior] = await q<Receipt>(
      'SELECT job_id,status,payload=$6::jsonb AND executor_bucket IS NOT DISTINCT FROM $7::text AS same FROM render_job WHERE project_id=$1 AND run_id=$2 AND stage=$3 AND version=$4 AND attempt=$5',
      [...key, config?.bucket ?? null],
    );
    if (!prior?.same) throw new Problem(409, 'JOB_CONFLICT');
    return {
      value: { job_id: prior.job_id, status: prior.status },
      replay: true,
    };
  });
}

export async function lookup(
  db: Database,
  project: string,
  jobId: string,
  cancel: boolean,
  config?: FrameConfig,
) {
  return db.transaction(async (q) => {
    const scope =
      'project_id=$1 AND job_id=$2 AND executor_bucket IS NOT DISTINCT FROM $3::text';
    const key = [project, jobId, config?.bucket ?? null];
    if (cancel) {
      const [changed] = await q<{ executor_bucket: string }>(
        "UPDATE render_job SET status='cancelled',lease=NULL,lease_until=NULL WHERE " +
          scope +
          " AND status IN ('queued','running','publishing') RETURNING executor_bucket",
        key,
      );
      if (changed?.executor_bucket)
        await q(
          "UPDATE render_snapshot SET status='cancelled',seq=seq+1,updated_at=now() WHERE project_id=$1 AND task_id=$2 AND revision=1 AND status IN ('accepted','planning','planned','needs_input')",
          [project, 'ff-' + jobId],
        );
    }
    const [value] = await q<
      Receipt & {
        manifest_uri: string | null;
        error: object | null;
        executor_bucket: string | null;
      }
    >(
      'SELECT job_id,status,manifest_uri,error,executor_bucket FROM render_job WHERE ' +
        scope,
      key,
    );
    if (!value) throw new Problem(404, 'NOT_FOUND');
    return {
      job_id: jobId,
      status: value.status,
      task_id: value.executor_bucket ? 'ff-' + jobId : undefined,
      manifest_uri: value.manifest_uri ?? undefined,
      error: value.error ?? undefined,
    };
  });
}
