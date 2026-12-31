import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { connect } from '../src/infrastructure/database.js';
import { Videos } from '../src/modules/assets/video.js';
import { Selections } from '../src/modules/orchestrator/selection.js';
import { ModelGW } from '../src/adapters/modelgw.js';

test('upgrade M4 in place: keep old attempt, measure actual frames, and isolate stale revisions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'm5-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const location = join(dir, 'db');
  const old = new PGlite(location);
  const attempt = randomUUID();
  const clip = await readFile('tests/blue.mp4');
  const sha256 = createHash('sha256').update(clip).digest('hex');
  await writeFile(join(dir, sha256 + '.mp4'), clip);
  try {
    for (const n of ['001', '002', '003'])
      await old.exec(
        await readFile(
          'schemas/render-service/changelog/' + n + '.sql',
          'utf8',
        ),
      );
    await old.exec("INSERT INTO render_task VALUES('P','T',1)");
    await old.query(
      "INSERT INTO render_snapshot(project_id,task_id,revision,payload,status,plan) VALUES ('P','T',1,'{}','awaiting_review',$1)",
      [JSON.stringify({ plan_ref: 'T@1', shots: [{ id: 'A' }] })],
    );
    await old.query(
      `INSERT INTO render_generation(project_id,task_id,revision,shot_id,position,attempt_id,origin,request,approval,status,asset)
      VALUES('P','T',1,'A',0,$1,'https://example.invalid',$2,'{}','succeeded',$3)`,
      [
        attempt,
        JSON.stringify({ content: [{ text: 'original' }] }),
        JSON.stringify({ sha256, nb_read_packets: 1234 }),
      ],
    );
  } finally {
    await old.close();
  }
  const db = await connect(undefined, location);
  try {
    const service = new Selections(db, 'P', {
      videos: new Videos(dir, ['https://example.invalid']),
      gateway: new ModelGW('https://example.invalid'),
      maxShots: 1,
      token: 'test',
    });
    const snap = await service.list('T', 1);
    assert.equal(snap.status, 'needs_selection');
    const data = { attempt_id: attempt, revision: 1, seq: snap.seq };
    await service.change('T', 'A', { op: 'select', data });
    const picked = await service.list('T', 1);
    assert.equal(picked.status, 'ready_to_compose');
    assert.deepEqual(picked.shots[0]?.selected?.source_range, [0, 96]);
    assert.equal(picked.shots[0]?.selected?.attempt_no, 1);
    await db.query(
      "UPDATE render_task SET revision=2 WHERE project_id='P' AND task_id='T'",
    );
    await assert.rejects(
      service.change('T', 'A', {
        op: 'reject',
        data: { ...data, seq: picked.seq, reason: 'old' },
      }),
      /STALE_REVISION/,
    );
  } finally {
    await db.close();
  }
});
