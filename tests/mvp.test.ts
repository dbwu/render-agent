import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { connect } from '../src/infrastructure/database.js';
import { openSession } from '../src/agent/runtime.js';

test('Pi sessions are isolated with no active tools or prior messages', async () => {
  const a = await openSession();
  const b = await openSession();
  try {
    assert.notEqual(a.sessionId, b.sessionId);
    assert.deepEqual(a.getActiveToolNames(), []);
    assert.equal(b.messages.length, 0);
  } finally {
    a.dispose();
    b.dispose();
  }
});

test('M1 HTTP and PostgreSQL contract', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'render-m1-'));
  const start = async (project = 'CAR') =>
    buildApp(await connect(process.env.TEST_DATABASE_URL, dir), project, false);
  let app = await start();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const tasks = '/v1/render/tasks';
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url, payload });
  const get = (url: string) => app.inject({ url });
  const input = {
    type: 'render.submit',
    schema_version: 1,
    project_id: 'CAR',
    task_id: 'FIRST',
    revision: 1,
    shots: [{ prompt: ' 入场 ' }, { id: 'S1', prompt: '退场' }],
  };
  const path = tasks + '/FIRST';
  const job = {
    run_id: 'PL-1',
    version: 'V1',
    attempt: 1,
    stage: 'render',
    prompt: '风景',
    output_prefix: 'obs://demo/run1/',
    upstream_manifests: [],
  };
  let jobId = '';

  await t.test('health and input validation', async () => {
    assert.equal((await get('/ready')).statusCode, 200);
    assert.equal((await get('/health')).json().status, 'ok');
    for (const shots of [
      [],
      [{ prompt: ' ' }],
      [
        { prompt: 'a', id: 'S1' },
        { prompt: 'b', id: 'S1' },
      ],
    ]) {
      assert.equal((await post(tasks, { ...input, shots })).statusCode, 400);
    }
    assert.equal(
      (await post(tasks, { ...input, project_id: 'OTHER' })).statusCode,
      403,
    );
    assert.equal(
      (
        await post(tasks, {
          ...input,
          revision: 2,
          shots: undefined,
          full_prompt: 'a',
        })
      ).json().code,
      'REVISION_GAP',
    );
    assert.equal((await get(path)).statusCode, 404);
  });
  await t.test(
    'concurrent duplicates, stable IDs and exact prompt preservation',
    async () => {
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => post(tasks, input)),
      );
      assert.deepEqual(
        responses.map((r) => r.statusCode).sort(),
        [200, 200, 200, 200, 202],
      );
      const row = (await get(path)).json();
      assert.equal(row.status, 'accepted');
      assert.deepEqual(row.input.shots, [
        { id: 'S2', prompt: ' 入场 ' },
        { id: 'S1', prompt: '退场' },
      ]);
      assert.equal(
        (await post(tasks, { ...input, full_prompt: '更改' })).json().code,
        'REVISION_CONFLICT',
      );
    },
  );
  await t.test(
    'revision history, late replay and stale cancellation',
    async () => {
      const next = {
        ...input,
        shots: undefined,
        full_prompt: '湖面',
        revision: 2,
      };
      assert.equal((await post(tasks, next)).statusCode, 202);
      assert.equal((await post(tasks, input)).json().revision, 1);
      assert.equal((await get(path)).json().input.full_prompt, '湖面');
      assert.equal((await get(path + '?revision=1')).json().revision, 1);
      assert.equal(
        (await post(path + '/cancel', { revision: 1 })).statusCode,
        409,
      );
      for (let i = 0; i < 2; i++)
        assert.equal(
          (await post(path + '/cancel', { revision: 2 })).json().seq,
          2,
        );
      assert.equal((await post(tasks, next)).json().status, 'cancelled');
      assert.equal(
        (await post(tasks, { ...next, revision: 3 })).json().code,
        'TASK_CANCELLED',
      );
    },
  );
  await t.test(
    'FrameFlow fixed version, replay, changed input and independent attempt',
    async () => {
      const url = '/v1/jobs';
      assert.equal(
        (await post(url, { ...job, version: 'Latest' })).statusCode,
        400,
      );
      const results = await Promise.all([post(url, job), post(url, job)]);
      jobId = results[0].json().job_id;
      assert.ok(jobId);
      assert.equal(results[1].json().job_id, jobId);
      assert.equal(
        (await post(url, { ...job, prompt: 'other' })).statusCode,
        409,
      );
      assert.notEqual(
        (
          await post(url, {
            ...job,
            attempt: 2,
            output_prefix: 'obs://demo/run2/',
          })
        ).json().job_id,
        jobId,
      );
    },
  );
  await t.test(
    'reopening the database restores records and enforces project isolation',
    async () => {
      await app.close();
      app = await start('OTHER');
      assert.equal((await get(path)).statusCode, 404);
      assert.equal((await get('/v1/jobs/' + jobId)).statusCode, 404);
      await app.close();
      app = await start();
      assert.equal((await get(path)).json().status, 'cancelled');
      assert.equal((await get('/v1/jobs/' + jobId)).json().status, 'queued');
      assert.equal(
        (await post('/v1/jobs/' + jobId + '/cancel', {})).json().status,
        'cancelled',
      );
      assert.equal((await post('/v1/jobs', job)).json().status, 'cancelled');
    },
  );
});
