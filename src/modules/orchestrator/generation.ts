import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database, Query } from '../../infrastructure/database.js';
import { GatewayError } from '../../adapters/modelgw.js';
import { Videos } from '../assets/video.js';
import {
  h3,
  resolution,
  type Gateway,
  type H3Request,
} from '../gateway/contract.js';
import { Problem, id, positiveInt } from '../task/input.js';
import type { RenderPlan } from '../planner/plan.js';
import { refreshSelection, selectRange } from './selection.js';

export const approval = z.strictObject({
  revision: positiveInt,
  plan_ref: z.string().min(1),
  authorization_id: id,
  max_shots: positiveInt,
  resolution,
  generate_audio: z.literal(true),
});
export interface GenerationConfig {
  gateway: Gateway;
  videos: Videos;
  maxShots: number;
  token: string;
  pollMs?: number;
}
interface Attempt {
  project_id: string;
  task_id: string;
  revision: number;
  shot_id: string;
  attempt_id: string;
  external_id: string | null;
  request: H3Request;
  status: string;
  cancel_sent: boolean;
  download_failures: number;
  asset: { sha256: string } | null;
  stop: boolean;
}

const match = 'project_id=$1 AND task_id=$2 AND revision=$3';
export class Generation {
  private busy?: Promise<void>;
  constructor(
    private db: Database,
    private project: string,
    private config: GenerationConfig,
  ) {}
  async start(task: string, auth: z.output<typeof approval>) {
    const key = [this.project, task, auth.revision];
    await this.db.transaction(async (q) => {
      const [head] = await q<{ revision: number }>(
        'SELECT revision FROM render_task WHERE project_id=$1 AND task_id=$2 FOR UPDATE',
        key.slice(0, 2),
      );
      if (!head) throw new Problem(404, 'NOT_FOUND');
      if (head.revision !== auth.revision)
        throw new Problem(409, 'STALE_REVISION', head.revision);
      const [row] = await q<{ status: string; plan: RenderPlan | null }>(
        'SELECT status,plan FROM render_snapshot WHERE ' +
          match +
          ' FOR UPDATE',
        key,
      );
      if (!row || row.status === 'cancelled')
        throw new Problem(409, 'TASK_CANCELLED');
      const [existing] = await q<{ same: boolean }>(
        'SELECT approval=$4::jsonb AND origin=$5 AS same FROM render_generation WHERE ' +
          match +
          ' AND attempt_no=1 LIMIT 1',
        [...key, JSON.stringify(auth), this.config.gateway.origin],
      );
      if (existing) {
        if (!existing.same) throw new Problem(409, 'GENERATION_CONFLICT');
        return;
      }
      const plan = row.plan;
      if (
        row.status !== 'planned' ||
        !plan ||
        plan.plan_ref !== auth.plan_ref ||
        plan.issues.length ||
        !plan.shots.length
      )
        throw new Problem(409, 'PLAN_NOT_READY');
      if (plan.shots.length > Math.min(auth.max_shots, this.config.maxShots))
        throw new Problem(403, 'SHOT_BUDGET_EXCEEDED');
      for (const [i, s] of plan.shots.entries()) {
        const inserted = await q(
          "INSERT INTO render_generation(project_id,task_id,revision,shot_id,position,attempt_id,approval,origin,request,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending') ON CONFLICT DO NOTHING RETURNING attempt_id",
          [
            ...key,
            s.id,
            i,
            randomUUID(),
            JSON.stringify(auth),
            this.config.gateway.origin,
            JSON.stringify(h3(s, auth.resolution)),
          ],
        );
        if (!inserted.length) throw new Problem(409, 'AUTHORIZATION_CONFLICT');
      }
      await q(
        "UPDATE render_snapshot SET status='generating',seq=seq+1,updated_at=now() WHERE " +
          match,
        key,
      );
    });
    return this.list(task, auth.revision);
  }
  async list(task: string, rev: number) {
    return this.db.query(
      'SELECT shot_id,attempt_id,attempt_no,parent_attempt_id,selected_range,rejected_reason,external_id,status,progress,queue_position,error_code,asset,submitted_at,checked_at,diagnostic,request,approval,cancel_sent,download_failures FROM render_generation WHERE ' +
        match +
        ' ORDER BY position,attempt_no',
      [this.project, task, rev],
    );
  }
  async video(task: string, rev: number, shot: string, attempt?: string) {
    const [row] = await this.db.query<Attempt>(
      'SELECT asset FROM render_generation WHERE ' +
        match +
        " AND shot_id=$4 AND status='succeeded' AND (($5::uuid IS NULL AND selected_range IS NOT NULL) OR attempt_id=$5)",
      [this.project, task, rev, shot, attempt ?? null],
    );
    if (!row?.asset) throw new Problem(404, 'ASSET_NOT_READY');
    return this.config.videos.open(row.asset.sha256);
  }
  // The timer processes one remote operation at a time. No replay of an ambiguous POST.
  tick() {
    if (!this.busy)
      this.busy = this.step().finally(() => {
        this.busy = undefined;
      });
    return this.busy;
  }
  async drain() {
    await this.busy;
  }
  private async claim(q: Query) {
    const gateway = this.config.gateway;
    const interrupted = await q<Attempt>(
      "UPDATE render_generation SET status='unknown',error_code='SUBMIT_INTERRUPTED',claim_id=null WHERE project_id=$1 AND origin=$2 AND status='submitting' AND submitted_at<now()-interval '4 minutes' RETURNING *",
      [this.project, gateway.origin],
    );
    for (const attempt of interrupted) await this.flagUnknown(q, attempt);
    const [row] = await q<Attempt>(
      `SELECT g.*, (s.status<>'generating' OR t.revision<>g.revision) AS stop
    FROM render_generation g JOIN render_snapshot s USING(project_id,task_id,revision)
    JOIN render_task t USING(project_id,task_id)
    WHERE g.project_id=$1 AND g.origin=$2 AND (g.claim_id IS NULL OR g.checked_at<now()-interval '4 minutes')
    AND (g.status IN ('queued','running') OR
     (g.status='pending' AND s.status='generating' AND t.revision=g.revision AND (g.attempt_no>1 OR NOT EXISTS
       (SELECT 1 FROM render_generation prev WHERE prev.project_id=g.project_id AND prev.task_id=g.task_id AND prev.revision=g.revision
         AND prev.attempt_no=1 AND prev.position<g.position AND prev.status<>'succeeded'))))
    ORDER BY g.checked_at NULLS FIRST,g.position,g.attempt_id LIMIT 1 FOR UPDATE OF g,t`,
      [this.project, gateway.origin],
    );
    if (!row) return;
    const claimId = randomUUID();
    await q(
      `UPDATE render_generation SET checked_at=now(),claim_id=$2,
       submitted_at=CASE WHEN status='pending' THEN now() ELSE submitted_at END,
       status=CASE WHEN status='pending' THEN 'submitting' ELSE status END WHERE attempt_id=$1`,
      [row.attempt_id, claimId],
    );
    return { ...row, claimId };
  }
  private async flagUnknown(q: Query, row: Attempt) {
    await q(
      'UPDATE render_snapshot SET issues=$4,seq=seq+1,updated_at=now() WHERE ' +
        match +
        " AND status='generating'",
      [
        row.project_id,
        row.task_id,
        row.revision,
        JSON.stringify([
          {
            shot_id: row.shot_id,
            code: 'SUBMIT_UNKNOWN',
            reason: '无法确认网关是否受理，已暂停后续镜头',
            next_action: '按 attempt_id 和提交时间核账，不要重复提交',
          },
        ]),
      ],
    );
  }
  private async step() {
    const row = await this.db.transaction((q) => this.claim(q));
    if (!row) return;
    const { gateway, videos } = this.config;
    let status = row.status,
      external = row.external_id,
      error: string | null = null,
      asset = null,
      progress = null,
      position = null,
      diagnostic = null;
    if (row.status === 'pending') {
      try {
        const receipt = await gateway.submit(row.attempt_id, row.request);
        external = receipt.task_id;
        diagnostic = receipt.diagnostic;
        status = 'queued';
      } catch (e) {
        const problem = e instanceof GatewayError ? e : undefined;
        external = problem?.knownId ?? null;
        diagnostic = problem?.diagnostic;
        status = external ? 'queued' : problem?.rejected ? 'failed' : 'unknown';
        error = problem?.code ?? 'SUBMIT_UNKNOWN';
      }
    } else if (external) {
      try {
        const observation = await gateway.query(external);
        status = observation.status;
        progress = observation.progress;
        position = observation.queue_position;
        if (status === 'failed') error = 'GENERATION_FAILED';
        if (status === 'queued' && row.stop && !row.cancel_sent) {
          // DELETE also deletes terminal records. Check state first and never retry it blindly.
          const sent = await this.db.query(
            'UPDATE render_generation SET cancel_sent=true WHERE attempt_id=$1 AND NOT cancel_sent RETURNING attempt_id',
            [row.attempt_id],
          );
          if (sent.length) status = await gateway.cancel(external);
        }
        if (status === 'succeeded') {
          try {
            if (!observation.content?.url) throw Error();
            asset = await videos.save(observation.content.url);
          } catch {
            status = ++row.download_failures >= 3 ? 'failed' : 'running';
            error = 'DOWNLOAD_FAILED';
          }
        }
      } catch (e) {
        status = row.status;
        error = e instanceof GatewayError ? e.code : 'QUERY_UNAVAILABLE';
      }
    }
    await this.db.transaction(async (q) => {
      const updated = await q(
        `UPDATE render_generation SET status=$2,external_id=$3,error_code=$4,asset=$5,
       progress=$6,queue_position=$7,diagnostic=COALESCE($8,diagnostic),claim_id=null,download_failures=$10
       WHERE attempt_id=$1 AND claim_id=$9 AND status IN ('submitting','queued','running') RETURNING attempt_id`,
        [
          row.attempt_id,
          status,
          external,
          error,
          asset ? JSON.stringify(asset) : null,
          progress,
          position,
          diagnostic ?? null,
          row.claimId,
          row.download_failures,
        ],
      );
      if (!updated.length) return;
      const key = [this.project, row.task_id, row.revision];
      if (status === 'unknown') await this.flagUnknown(q, row);
      else if (['failed', 'deleted', 'cancelled'].includes(status)) {
        await q(
          "UPDATE render_generation SET status='cancelled' WHERE " +
            match +
            " AND status='pending'",
          key,
        );
        await q(
          "UPDATE render_snapshot SET status='failed',issues=$4,seq=seq+1,updated_at=now() WHERE " +
            match +
            " AND status='generating'",
          [
            ...key,
            JSON.stringify([
              {
                shot_id: row.shot_id,
                code: error ?? 'REMOTE_' + status.toUpperCase(),
                reason: '模型作业未完成',
                next_action: '核对模型记录和已用额度',
              },
            ]),
          ],
        );
      } else if (status === 'succeeded' && asset) {
        const [active] = await q(
          'SELECT 1 FROM render_snapshot WHERE ' +
            match +
            " AND status='generating' FOR UPDATE",
          key,
        );
        if (active) {
          await selectRange(q, key, row.shot_id, row.attempt_id, [
            0,
            asset.nb_read_frames,
          ]);
          await refreshSelection(q, key);
        }
      }
    });
  }
}
