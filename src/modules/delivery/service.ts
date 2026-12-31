import { randomUUID } from 'node:crypto';
import type { Database, Query } from '../../infrastructure/database.js';
import { Problem } from '../task/input.js';
import type { Selections } from '../orchestrator/selection.js';
import { Tasks } from '../orchestrator/tasks.js';
import type { Videos } from '../assets/video.js';
import { compose } from '../composer/compose.js';

import type { Film, Stored, Receipt, Identity, Result } from './contract.js';
const scope = 'project_id=$1 AND task_id=$2 AND revision=$3';
export class Deliveries {
  private busy = false;
  constructor(
    private db: Database,
    private project: string,
    private selections: Selections,
    private videos: Videos,
  ) {}
  private async lock(q: Query, task: string, revision: number) {
    const [head] = await q<{ revision: number }>(
      'SELECT revision FROM render_task WHERE project_id=$1 AND task_id=$2 FOR UPDATE',
      [this.project, task],
    );
    if (!head) throw new Problem(404, 'NOT_FOUND');
    if (head.revision !== revision)
      throw new Problem(409, 'STALE_REVISION', head.revision);
    const [row] = await q<{
      seq: number;
      status: string;
      delivery_id: string | null;
    }>(
      'SELECT seq,status,delivery_id FROM render_snapshot WHERE ' +
        scope +
        ' FOR UPDATE',
      [this.project, task, revision],
    );
    return row!;
  }
  async current(task: string, revision: number) {
    const [row] = await this.db.query<Stored>(
      'SELECT d.result,d.manifest,d.source_seq FROM render_delivery d JOIN render_snapshot s USING(project_id,task_id,revision,delivery_id) JOIN render_task t USING(project_id,task_id,revision) WHERE ' +
        scope,
      [this.project, task, revision],
    );
    if (!row) throw new Problem(404, 'DELIVERY_NOT_FOUND');
    return row;
  }
  async publish(task: string, revision: number, seq: number) {
    const snapshot = await new Tasks(this.db).get(this.project, task);
    if (snapshot.revision !== revision)
      throw new Problem(409, 'STALE_REVISION', snapshot.revision);
    if (snapshot.delivery_id) {
      const previous = await this.current(task, revision);
      if (previous.source_seq === seq) return previous.result;
    }
    const output = snapshot.plan?.output;
    if (
      snapshot.status !== 'ready_to_compose' ||
      !output?.fps ||
      !output.size_px
    )
      throw new Problem(409, 'NOT_READY_TO_COMPOSE');
    const list = await this.selections.list(task, revision);
    if (list.seq !== seq || snapshot.seq !== seq)
      throw new Problem(409, 'STALE_SELECTION');
    if (this.busy) throw new Problem(409, 'COMPOSER_BUSY');
    this.busy = true;
    let film: Film;
    try {
      film = await compose(
        this.videos,
        list,
        output.fps,
        output.size_px,
        snapshot.payload.output?.duration_seconds,
      );
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem(422, 'EXPORT_FAILED');
    } finally {
      this.busy = false;
    }
    // No database locks during encoding. Only publish a still-current selection.
    return this.db.transaction(async (q) => {
      const row = await this.lock(q, task, revision);
      const key = [this.project, task, revision];
      if (row.delivery_id) {
        const [prior] = await q<Stored>(
          'SELECT result FROM render_delivery WHERE delivery_id=$1 AND source_seq=$2',
          [row.delivery_id, seq],
        );
        if (prior) return prior.result;
      }
      if (row.seq !== seq || row.status !== 'ready_to_compose')
        throw new Problem(409, 'STALE_SELECTION');
      const delivery_id = randomUUID();
      const identity: Identity = {
        schema_version: 1,
        project_id: this.project,
        task_id: task,
        revision,
        delivery_id,
      };
      const base = '/v1/render/tasks/' + task + '/deliveries/' + delivery_id;
      const query = '?revision=' + revision;
      const result: Result = {
        type: 'render.result',
        ...identity,
        output: film.output,
        video_ref: base + '/video' + query,
        manifest_ref: base + '/manifest' + query,
        full_prompt: film.shots.map((s) => s.id + ' ' + s.prompt).join('\n'),
      };
      const manifest = {
        ...identity,
        ...film,
        full_prompt: result.full_prompt,
      };
      await q(
        'INSERT INTO render_delivery(project_id,task_id,revision,delivery_id,source_seq,result,manifest) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [
          ...key,
          delivery_id,
          seq,
          JSON.stringify(result),
          JSON.stringify(manifest),
        ],
      );
      await q(
        "UPDATE render_snapshot SET status='awaiting_ack',delivery_id=$4,seq=seq+1,updated_at=now() WHERE " +
          scope,
        [...key, delivery_id],
      );
      return result;
    });
  }
  async acknowledge(task: string, receipt: Receipt) {
    const { revision, delivery_id } = receipt;
    if (receipt.project_id !== this.project || receipt.task_id !== task)
      throw new Problem(409, 'RECEIPT_MISMATCH');
    return this.db.transaction(async (q) => {
      const row = await this.lock(q, task, revision);
      if (row.delivery_id !== delivery_id)
        throw new Problem(409, 'RECEIPT_MISMATCH');
      if (row.status === 'awaiting_ack') {
        await q(
          'UPDATE render_delivery SET receipt=$2,acknowledged_at=now() WHERE delivery_id=$1',
          [delivery_id, JSON.stringify(receipt)],
        );
        await q(
          "UPDATE render_snapshot SET status='delivered',seq=seq+1,updated_at=now() WHERE " +
            scope,
          [this.project, task, revision],
        );
      }
      return {
        delivery_id,
        status: 'delivered',
        replay: row.status === 'delivered',
      };
    });
  }
}
