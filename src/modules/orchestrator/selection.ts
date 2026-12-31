import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database, Query } from '../../infrastructure/database.js';
import { id, positiveInt, Problem, text } from '../task/input.js';
import type { RenderPlan } from '../planner/plan.js';
import type { H3Request } from '../gateway/contract.js';
import type { GenerationConfig } from './generation.js';

const base = { revision: positiveInt, seq: positiveInt, attempt_id: z.uuid() };
export const choose = z.strictObject({
  ...base,
  source_range: z.tuple([z.int().nonnegative(), positiveInt]).optional(),
});
export const reject = z.strictObject({ ...base, reason: text.max(2000) });
export const regenerate = z.strictObject({
  ...base,
  authorization_id: id,
  prompt: text.max(64000).optional(),
});
type Command =
  | { op: 'select'; data: z.output<typeof choose> }
  | { op: 'reject'; data: z.output<typeof reject> }
  | { op: 'regenerate'; data: z.output<typeof regenerate> };

type Candidate = {
  attempt_id: string;
  attempt_no: number;
  position: number;
  shot_id: string;
  asset: { sha256: string; nb_read_frames?: number } | null;
  status: string;
  selected_range: [number, number] | null;
  rejected_reason: string | null;
  request: H3Request;
  origin: string;
};
type Snapshot = { plan: RenderPlan | null; seq: number; status: string };
const scope = 'project_id=$1 AND task_id=$2 AND revision=$3';

// At most one selected attempt per shot, regardless of identical file hashes.
export async function selectRange(
  q: Query,
  key: (string | number)[],
  shot: string,
  attempt: string,
  range: [number, number],
) {
  await q(
    'UPDATE render_generation SET selected_range=NULL WHERE ' +
      scope +
      ' AND shot_id=$4 AND selected_range IS NOT NULL',
    [...key, shot],
  );
  const picked = await q(
    "UPDATE render_generation SET selected_range=$2 WHERE attempt_id=$1 AND status='succeeded' AND rejected_reason IS NULL RETURNING attempt_id",
    [attempt, JSON.stringify(range)],
  );
  if (!picked.length) throw new Problem(409, 'CANDIDATE_UNAVAILABLE');
}

export async function refreshSelection(q: Query, key: (string | number)[]) {
  // A cancelled revision can still receive an external result, but cannot become composable.
  const [snapshot] = await q<Snapshot>(
    'SELECT status,plan FROM render_snapshot WHERE ' + scope + ' FOR UPDATE',
    key,
  );
  if (!snapshot?.plan || snapshot.status === 'cancelled') return;
  const [counts] = await q<{ selected: number; active: number }>(
    `SELECT
   count(*) FILTER(WHERE selected_range IS NOT NULL)::int AS selected,
   count(*) FILTER(WHERE status IN ('pending','submitting','queued','running','unknown'))::int AS active
   FROM render_generation WHERE ${scope}`,
    key,
  );
  const status = counts!.active
    ? 'generating'
    : counts!.selected === snapshot.plan.shots.length
      ? 'ready_to_compose'
      : 'needs_selection';
  await q(
    'UPDATE render_snapshot SET status=$4,delivery_id=NULL,seq=seq+1,updated_at=now() WHERE ' +
      scope,
    [...key, status],
  );
}

export class Selections {
  constructor(
    private db: Database,
    private project: string,
    private config: GenerationConfig,
  ) {}
  async list(task: string, revision: number) {
    const key = [this.project, task, revision];
    return this.db.transaction(async (q) => {
      const [snap] = await q<Snapshot>(
        'SELECT plan,status,seq FROM render_snapshot WHERE ' +
          scope +
          ' FOR SHARE',
        key,
      );
      if (!snap?.plan) throw new Problem(404, 'PLAN_NOT_FOUND');
      const rows = await q<Candidate>(
        'SELECT shot_id,attempt_id,attempt_no,selected_range,asset,request FROM render_generation WHERE ' +
          scope +
          ' AND selected_range IS NOT NULL ORDER BY position',
        key,
      );
      return {
        revision,
        seq: snap.seq,
        status: snap.status,
        plan_ref: snap.plan.plan_ref,
        shots: snap.plan.shots.map((s) => {
          const candidate = rows.find((r) => r.shot_id === s.id);
          return {
            shot_id: s.id,
            planned_range: s.range,
            selected: candidate
              ? {
                  attempt_id: candidate.attempt_id,
                  attempt_no: candidate.attempt_no,
                  asset: candidate.asset,
                  source_range: candidate.selected_range,
                  model_config: {
                    model: candidate.request.model,
                    resolution: candidate.request.resolution,
                    ratio: candidate.request.ratio,
                    duration: candidate.request.duration,
                    generate_audio: candidate.request.generate_audio,
                  },
                  prompt: candidate.request.content[0]!.text,
                }
              : null,
          };
        }),
      };
    });
  }
  async change(task: string, shot: string, cmd: Command) {
    const { revision, attempt_id, seq } = cmd.data;
    const key = [this.project, task, revision];
    return this.db.transaction(async (q) => {
      const [head] = await q<{ revision: number }>(
        'SELECT revision FROM render_task WHERE project_id=$1 AND task_id=$2 FOR UPDATE',
        key.slice(0, 2),
      );
      if (!head) throw new Problem(404, 'NOT_FOUND');
      if (head.revision !== revision)
        throw new Problem(409, 'STALE_REVISION', head.revision);
      const [snap] = await q<Snapshot>(
        'SELECT status,seq,plan FROM render_snapshot WHERE ' +
          scope +
          ' FOR UPDATE',
        key,
      );
      if (!snap?.plan || snap.status === 'cancelled')
        throw new Problem(409, 'TASK_UNAVAILABLE');
      const [row] = await q<Candidate>(
        'SELECT * FROM render_generation WHERE ' +
          scope +
          ' AND shot_id=$4 AND attempt_id=$5',
        [...key, shot, attempt_id],
      );
      if (!row) throw new Problem(404, 'CANDIDATE_NOT_FOUND');
      if (cmd.op === 'regenerate') {
        const [old] = await q<{ attempt_id: string; same: boolean }>(
          `SELECT attempt_id,approval=$2::jsonb AND parent_attempt_id=$3 AS same
         FROM render_generation WHERE project_id=$1 AND approval->>'authorization_id'=$4 AND (position=0 OR attempt_no>1)`,
          [
            this.project,
            JSON.stringify(cmd.data),
            attempt_id,
            cmd.data.authorization_id,
          ],
        );
        if (old) {
          if (!old.same) throw new Problem(409, 'AUTHORIZATION_CONFLICT');
          return { attempt_id: old.attempt_id, replay: true };
        }
      }
      if (snap.seq !== seq) throw new Problem(409, 'STALE_SELECTION');
      if (
        ![
          'awaiting_ack',
          'ready_to_compose',
          'needs_selection',
          'failed',
        ].includes(snap.status)
      )
        throw new Problem(409, 'TASK_BUSY');
      if (cmd.op === 'regenerate') {
        if (
          row.origin !== this.config.gateway.origin ||
          !['succeeded', 'failed', 'cancelled'].includes(row.status)
        )
          throw new Problem(409, 'ATTEMPT_UNAVAILABLE');
        const [latest] = await q<{ n: number }>(
          'SELECT max(attempt_no) AS n FROM render_generation WHERE ' +
            scope +
            ' AND shot_id=$4',
          [...key, shot],
        );
        const next = randomUUID();
        const request = cmd.data.prompt
          ? {
              ...row.request,
              content: [{ type: 'text', text: cmd.data.prompt }],
            }
          : row.request;
        const created = await q(
          `INSERT INTO render_generation(project_id,task_id,revision,shot_id,position,
          attempt_id,approval,origin,request,status,attempt_no,parent_attempt_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11) ON CONFLICT DO NOTHING RETURNING attempt_id`,
          [
            ...key,
            shot,
            row.position,
            next,
            JSON.stringify(cmd.data),
            row.origin,
            JSON.stringify(request),
            latest!.n + 1,
            attempt_id,
          ],
        );
        if (!created.length) throw new Problem(409, 'AUTHORIZATION_CONFLICT');
        await q(
          "UPDATE render_snapshot SET status='generating',delivery_id=NULL,issues=NULL,seq=seq+1,updated_at=now() WHERE " +
            scope,
          key,
        );
        return { attempt_id: next, replay: false };
      }
      if (row.status !== 'succeeded' || !row.asset || row.rejected_reason)
        throw new Problem(409, 'CANDIDATE_UNAVAILABLE');
      if (cmd.op === 'reject') {
        await q(
          'UPDATE render_generation SET selected_range=NULL,rejected_reason=$2 WHERE attempt_id=$1',
          [attempt_id, cmd.data.reason],
        );
      } else {
        if (!row.asset.nb_read_frames) {
          // M4 stored packet counts only. Never use packet count as a source frame index.
          const info = await this.config.videos
            .reprobe(row.asset.sha256)
            .catch(() => {
              throw new Problem(409, 'ASSET_UNREADABLE');
            });
          row.asset = { ...row.asset, ...info };
          await q('UPDATE render_generation SET asset=$2 WHERE attempt_id=$1', [
            attempt_id,
            JSON.stringify(row.asset),
          ]);
        }
        const length = row.asset.nb_read_frames!;
        const range = cmd.data.source_range ?? [0, length];
        if (range[0] >= range[1] || range[1] > length)
          throw new Problem(400, 'INVALID_SOURCE_RANGE');
        await selectRange(q, key, shot, attempt_id, range);
      }
      await refreshSelection(q, key);
      return { attempt_id, replay: false };
    });
  }
}
