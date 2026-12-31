import { publishPrompt } from '../delivery/frameflow.js';
import { randomUUID } from 'node:crypto';
import type { FrameJob } from '../../adapters/frameflow.js';
import type { Infer } from '../../agent/planning.js';
import type { Database } from '../../infrastructure/database.js';
import type { FrameConfig } from '../../infrastructure/frameflow.js';
import { prepare } from '../assets/frameflow.js';
import { Problem } from '../task/input.js';
import { Tasks } from './tasks.js';

type Claim = {
  job_id: string;
  payload: FrameJob;
  prepared: Awaited<ReturnType<typeof prepare>> | null;
  retries: number;
};
const owned = 'project_id=$1 AND job_id=$2 AND lease=$3 AND lease_until>now()';

export class FrameWorker {
  private active?: Promise<void>;
  constructor(
    private db: Database,
    private project: string,
    private config: FrameConfig,
    private infer?: Infer,
  ) {}
  tick() {
    return (this.active ??= this.work().finally(() => {
      this.active = undefined;
    }));
  }
  drain() {
    return this.active;
  }
  private async work() {
    const { db, project, config } = this;
    const lease = randomUUID();
    const [row] = await db.query<Claim>(
      `UPDATE render_job SET lease=$4,lease_until=now()+interval '3 minutes',
     status=CASE WHEN status='queued' THEN 'running' ELSE status END
     WHERE job_id=(SELECT job_id FROM render_job WHERE project_id=$1 AND version=$2 AND executor_bucket=$3
     AND status IN ('queued','running','publishing') AND (lease_until IS NULL OR lease_until<=now())
     ORDER BY created_at,job_id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING job_id,payload,prepared,retries`,
      [project, config.version, config.bucket, lease],
    );
    if (!row) return;
    const key = [project, row.job_id, lease];
    const task = 'ff-' + row.job_id;
    const tasks = new Tasks(db);
    const input = row.payload;
    const renew = async () => {
      const active = await db.query(
        "UPDATE render_job SET lease_until=now()+interval '3 minutes' WHERE " +
          owned +
          ' RETURNING job_id',
        key,
      );
      if (!active.length) throw new Problem(409, 'CLAIM_LOST');
    };
    try {
      const snapshot =
        row.prepared ?? (await prepare(project, task, input, config, renew));
      const claimed = await db.transaction(async (q) => {
        const updated = await q(
          'UPDATE render_job SET prepared=$4 WHERE ' +
            owned +
            ' RETURNING job_id',
          [...key, JSON.stringify(snapshot)],
        );
        if (!updated.length) return false;
        await tasks.submitIn(q, snapshot.payload);
        return true;
      });
      if (!claimed) return;
      const result = await tasks.preview(project, task, 1, {
        profile: 'TEXT@1',
        infer: this.infer,
      });
      if (result.status !== 'planned' || !result.plan) {
        const issue = result.issues?.[0];
        await db.query(
          "UPDATE render_job SET status='failed',error=$4,lease=NULL,lease_until=NULL WHERE " +
            owned,
          [
            ...key,
            JSON.stringify({
              code: issue?.code ?? 'PLAN_UNAVAILABLE',
              shot_id: issue?.shot_id,
              retryable: false,
            }),
          ],
        );
        return;
      }
      const publish = await db.query(
        "UPDATE render_job SET status='publishing' WHERE " +
          owned +
          ' RETURNING job_id',
        key,
      );
      if (!publish.length) return;
      await publishPrompt(
        config,
        input,
        snapshot.input_digest,
        result.plan,
        renew,
      );
      await db.query(
        "UPDATE render_job SET status='succeeded',manifest_uri=$4,lease=NULL,lease_until=NULL WHERE " +
          owned,
        [...key, input.output_prefix + 'manifest.json'],
      );
    } catch (err) {
      if (err instanceof Problem && err.code === 'CLAIM_LOST') return;
      const transient = !(err instanceof Problem);
      if (transient && row.retries < 2) {
        await db.query(
          "UPDATE render_job SET retries=retries+1,lease=NULL,lease_until=now()+interval '2 seconds' WHERE " +
            owned,
          key,
        );
        return;
      }
      const error = {
        code: err instanceof Problem ? err.code : 'STORAGE_UNAVAILABLE',
        retryable: transient,
      };
      await db.query(
        "UPDATE render_job SET status='failed',error=$4,lease=NULL,lease_until=NULL WHERE " +
          owned,
        [...key, JSON.stringify(error)],
      );
    }
  }
}
