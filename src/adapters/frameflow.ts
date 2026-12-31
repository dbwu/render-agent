import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../infrastructure/database.js';
import { id, positiveInt, Problem, text } from '../modules/task/input.js';

export const job = z.strictObject({
  run_id: id,
  stage: z.literal('render'),
  version: id.refine((v) => v.toLowerCase() !== 'latest'),
  attempt: positiveInt,
  prompt: text,
  upstream_manifests: z.array(text),
  output_prefix: text,
});
interface Receipt {
  job_id: string;
  status: string;
  same?: boolean;
}

export async function queue(
  db: Database,
  project: string,
  input: z.output<typeof job>,
) {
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
      'INSERT INTO render_job(project_id,run_id,stage,version,attempt,payload,job_id) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING job_id,status',
      [...key, randomUUID()],
    );
    if (created) return { value: created, replay: false };
    const [prior] = await q<Receipt>(
      'SELECT job_id,status,payload=$6::jsonb AS same FROM render_job WHERE project_id=$1 AND run_id=$2 AND stage=$3 AND version=$4 AND attempt=$5',
      key,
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
) {
  const sql = cancel
    ? "UPDATE render_job SET status='cancelled' WHERE project_id=$1 AND job_id=$2 RETURNING job_id,status"
    : 'SELECT job_id,status FROM render_job WHERE project_id=$1 AND job_id=$2';
  const [value] = await db.query<Receipt>(sql, [project, jobId]);
  if (!value) throw new Problem(404, 'NOT_FOUND');
  return value;
}
