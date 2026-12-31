import type { Database, Query } from '../../infrastructure/database.js';
import { Problem, type Submission } from '../task/input.js';

import { plan, type RenderPlan, type Issue } from '../planner/plan.js';
import type { Infer } from '../../agent/planning.js';
interface Snapshot {
  plan: RenderPlan | null;
  issues: Issue[] | null;
  payload: Submission;
  delivery_id: string | null;
  status:
    | 'awaiting_ack'
    | 'delivered'
    | 'generating'
    | 'needs_selection'
    | 'ready_to_compose'
    | 'accepted'
    | 'cancelled'
    | 'planning'
    | 'planned'
    | 'needs_input'
    | 'failed';
  seq: number;
  revision: number;
  same?: boolean;
}
const select =
  'SELECT * FROM render_snapshot WHERE project_id=$1 AND task_id=$2 AND revision=$3';

export class Tasks {
  constructor(private db: Database) {}

  async get(project: string, task: string, revision?: number) {
    const [row] = await this.db.query<Snapshot>(
      'SELECT s.* FROM render_task t JOIN render_snapshot s USING(project_id,task_id) WHERE t.project_id=$1 AND t.task_id=$2 AND s.revision=COALESCE($3,t.revision)',
      [project, task, revision ?? null],
    );
    if (!row) throw new Problem(404, 'NOT_FOUND');
    return row;
  }

  // Serialize revision changes and cancellation on the same project-scoped head.
  private async lock(q: Query, key: string[]) {
    const [head] = await q<{ revision: number }>(
      'SELECT revision FROM render_task WHERE project_id=$1 AND task_id=$2 FOR UPDATE',
      key,
    );
    if (!head) throw new Problem(404, 'NOT_FOUND');
    return head.revision;
  }

  submit(input: Submission) {
    return this.db.transaction((q) => this.submitIn(q, input));
  }
  async submitIn(q: Query, input: Submission) {
    const key = [input.project_id, input.task_id];
    const args = [...key, input.revision, JSON.stringify(input)];
    const inserted = await q(
      'INSERT INTO render_task(project_id,task_id,revision) VALUES ($1,$2,1) ON CONFLICT DO NOTHING RETURNING revision',
      key,
    );
    const current = inserted.length ? 0 : await this.lock(q, key);
    if (input.revision <= current) {
      const [existing] = await q<Snapshot>(
        'SELECT *,payload=$4::jsonb AS same FROM render_snapshot WHERE project_id=$1 AND task_id=$2 AND revision=$3',
        args,
      );
      if (!existing?.same) throw new Problem(409, 'REVISION_CONFLICT', current);
      return { row: existing, replay: true };
    }
    if (input.revision !== current + 1)
      throw new Problem(409, 'REVISION_GAP', current || undefined);
    if (current) {
      const [old] = await q<Snapshot>(select, [...key, current]);
      if (old?.status === 'cancelled')
        throw new Problem(409, 'TASK_CANCELLED', current);
      if (old?.status === 'generating')
        throw new Problem(409, 'GENERATION_ACTIVE', current);
      await q(
        'UPDATE render_task SET revision=$3 WHERE project_id=$1 AND task_id=$2',
        [...key, input.revision],
      );
    }
    const [row] = await q<Snapshot>(
      'INSERT INTO render_snapshot(project_id,task_id,revision,payload) VALUES($1,$2,$3,$4) RETURNING *',
      args,
    );
    return { row: row!, replay: false };
  }

  async preview(
    project: string,
    task: string,
    revision: number,
    options: { infer?: Infer; profile?: string },
  ) {
    const args = [project, task, revision];
    const claim = await this.db.transaction(async (q) => {
      const current = await this.lock(q, [project, task]);
      if (current !== revision)
        throw new Problem(409, 'STALE_REVISION', current);
      const [row] = await q<Snapshot>(
        "UPDATE render_snapshot SET status='planning', seq=seq+1, updated_at=now() WHERE project_id=$1 AND task_id=$2 AND revision=$3 AND status='accepted' RETURNING *",
        args,
      );
      if (row) return { row, run: true };
      // A worker that died mid-call must not trigger a second paid call.
      const [expired] = await q<Snapshot>(
        "UPDATE render_snapshot SET status='failed',issues=$4,seq=seq+1,updated_at=now() WHERE project_id=$1 AND task_id=$2 AND revision=$3 AND status='planning' AND updated_at < now()-interval '2 minutes' RETURNING *",
        [
          ...args,
          JSON.stringify([
            {
              code: 'PLANNING_UNKNOWN',
              reason: '规划结果未知',
              next_action: '核对模型调用记录后再提交修订版',
            },
          ]),
        ],
      );
      if (expired) return { row: expired, run: false };
      const [prior] = await q<Snapshot>(select, args);
      if (prior?.status === 'cancelled')
        throw new Problem(409, 'TASK_CANCELLED', current);
      return { row: prior!, run: false };
    });
    if (!claim.run) return claim.row;
    // No DB lock during inference. Only this claim may save its result.
    let result: RenderPlan | null = null;
    let issues: Issue[];
    try {
      result = await plan(claim.row.payload, options.infer, options.profile);
      issues = result.issues;
    } catch (err) {
      issues = [
        {
          code: err instanceof Problem ? err.code : 'PLANNING_FAILED',
          reason: '规划失败，未生成视频请求',
          next_action: '核对模型响应和配置后提交修订版',
        },
      ];
    }
    const { row, current } = await this.db.transaction(async (q) => {
      const current = await this.lock(q, [project, task]);
      const state = !result
        ? 'failed'
        : issues.length
          ? 'needs_input'
          : 'planned';
      const [row] = await q<Snapshot>(
        "UPDATE render_snapshot SET status=$4,plan=$5,issues=$6,seq=seq+1,updated_at=now() WHERE project_id=$1 AND task_id=$2 AND revision=$3 AND status='planning' AND seq=$7 RETURNING *",
        [
          ...args,
          state,
          result ? JSON.stringify(result) : null,
          JSON.stringify(issues),
          claim.row.seq,
        ],
      );
      return { row, current };
    });
    if (current !== revision) throw new Problem(409, 'STALE_REVISION', current);
    if (!row) throw new Problem(409, 'PLAN_SUPERSEDED', current);
    return row;
  }

  cancel(project: string, task: string, revision: number) {
    return this.db.transaction(async (q) => {
      const current = await this.lock(q, [project, task]);
      if (revision !== current)
        throw new Problem(409, 'STALE_REVISION', current);
      const args = [project, task, revision];
      await q(
        "UPDATE render_generation SET status='cancelled' WHERE project_id=$1 AND task_id=$2 AND revision=$3 AND status='pending'",
        args,
      );
      const [row] = await q<Snapshot>(
        "UPDATE render_snapshot SET status='cancelled',delivery_id=NULL,seq=seq+1,updated_at=now() WHERE project_id=$1 AND task_id=$2 AND revision=$3 AND status NOT IN ('cancelled','delivered') RETURNING *",
        args,
      );
      if (row) return row;
      const [previous] = await q<Snapshot>(select, args);
      if (previous?.status === 'delivered')
        throw new Problem(409, 'ALREADY_DELIVERED');
      return previous!;
    });
  }
}
