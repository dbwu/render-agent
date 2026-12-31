import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connect } from '../src/infrastructure/database.js';
import { frameConfig } from '../src/infrastructure/frameflow.js';
import { FrameWorker } from '../src/modules/orchestrator/frameflow.js';
import { buildApp } from '../src/app.js';
import { generationConfig } from '../src/infrastructure/modelgw.js';

const hash = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');
const token = 'local-frameflow-test-token';
const env = {
  FRAMEFLOW_ENABLED: 'true',
  FRAMEFLOW_TOKEN: token,
  FRAMEFLOW_BUCKET: 'demo',
  FRAMEFLOW_VERSION: 'V3',
  FRAMEFLOW_OBS_ENDPOINT: 'https://obs.example.invalid',
  FRAMEFLOW_OBS_AK: 'test',
  FRAMEFLOW_OBS_SK: 'fixture',
};
test('OBS configuration fails closed and signs private GET and create-only PUT', async (t) => {
  assert.equal(frameConfig({}), undefined);
  assert.throws(() => frameConfig({ ...env, FRAMEFLOW_OBS_SK: '' }));
  const { store } = frameConfig(env)!;
  const methods: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const u = new URL(url);
    assert.equal(u.hostname, 'demo.obs.example.invalid');
    assert.equal(u.pathname, '/test.txt');
    assert.ok(u.searchParams.has('Signature'));
    assert.equal(init.redirect, 'error');
    methods.push(init.method!);
    if (init.method === 'PUT')
      assert.equal(
        new Headers(init.headers).get('x-obs-forbid-overwrite'),
        'true',
      );
    return new Response('ok');
  });
  await store.create('test.txt', Buffer.from('ok'), 'text/plain');
  assert.equal((await store.read('test.txt', 2))?.toString(), 'ok');
  await assert.rejects(store.read('test.txt', 1), { code: 'OBJECT_TOO_LARGE' });
  assert.deepEqual(methods, ['PUT', 'GET', 'GET']);
});

test('M3 FrameFlow jobs through Fastify, task planner and object store', async (t) => {
  const db = await connect(process.env.TEST_DATABASE_URL, 'memory://');
  const objects = new Map<string, Buffer>();
  const writes: string[] = [];
  const root = 'projects/P1/runs/PL-0128/';
  const prefix = 'obs://demo/' + root;
  let interrupt = false;
  let cancelDuringWrite: () => Promise<void> = async () => {};
  const frame = {
    ...frameConfig(env)!,
    pollMs: 0,
    store: {
      async read(key: string) {
        return objects.get(key) ?? null;
      },
      async create(key: string, data: Buffer) {
        if (interrupt && key.endsWith('manifest.json')) {
          interrupt = false;
          throw Error('interrupted');
        }
        assert.ok(!objects.has(key));
        objects.set(key, data);
        writes.push(key);
        await cancelDuringWrite();
      },
    },
  };
  let calls = 0;
  const infer = async (full: string) => {
    calls++;
    return JSON.stringify({
      context: '',
      shots: [
        { source: full, duration_seconds: 4, checks: [], refinement: '' },
      ],
      questions: [],
    });
  };
  const worker = () => new FrameWorker(db, 'P1', frame, infer);
  const renderToken = 'local-standalone-render-token';
  const generation = generationConfig({
    RENDER_ENABLE_H3: 'true',
    MODELGW_AUTH: 'none',
    MODELGW_BASE_URL: 'http://127.0.0.1:1',
    RENDER_API_TOKEN: renderToken,
    RENDER_MAX_SHOTS: '3',
    MODELGW_OBS_ORIGINS: 'https://example.invalid',
  })!;
  generation.pollMs = 0;
  const app = buildApp(db, 'P1', false, false, {
    frame,
    infer,
    profile: 'mh3Cinema',
    generation,
  });
  t.after(() => app.close());
  const base = '/v1/jobs';
  const headers = { authorization: 'Bearer ' + token };
  const auth = (url: string) =>
    url.startsWith(base) ? headers : { authorization: 'Bearer ' + renderToken };
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url, headers: auth(url), payload });
  const get = async (url: string) =>
    (await app.inject({ url, headers: auth(url) })).json();
  const uris = ['writer', 'director', 'script-supervisor'].map(
    (stage) => prefix + stage + '/V1/attempt-1/manifest.json',
  );
  const input = (attempt: number) => ({
    run_id: 'PL-0128',
    stage: 'render',
    version: 'V3',
    attempt,
    prompt: '清晨，曜石蓝 SUV',
    upstream_manifests: uris,
    output_prefix: prefix + 'render/V3/attempt-' + attempt + '/',
  });
  function seed(board = '00–03s 驶入隧道\n03–07s 驶出隧道\n07–12s 棚拍') {
    for (const [i, role] of ['script', 'storyboard', 'continuity'].entries()) {
      const path = uris[i]!.slice('obs://demo/'.length);
      const parent = path.slice(0, -13);
      const key = role + '.txt';
      const data = Buffer.from(['汽车广告', board, '保持车身颜色一致'][i]!);
      objects.set(parent + key, data);
      const files: object[] = [
        { role, key, mime: 'text/plain', sha256: hash(data) },
      ];
      if (i === 1) {
        const png = Buffer.from('89504e470d0a1a0a', 'hex');
        objects.set(parent + 'frames/001.png', png);
        files.push({
          role: 'frame',
          order: 1,
          key: 'frames/001.png',
          mime: 'image/png',
          sha256: hash(png),
        });
      }
      objects.set(
        path,
        Buffer.from(
          JSON.stringify({
            schema_version: 1,
            run_id: 'PL-0128',
            stage: parent.split('/')[4],
            version: 'V1',
            attempt: 1,
            input_digest: hash('input'),
            files,
          }),
        ),
      );
    }
  }
  async function submit(n: number) {
    const r = await post(base, input(n));
    assert.equal(r.statusCode, 202, r.body);
    return base + '/' + r.json().job_id;
  }
  seed();
  await t.test(
    'requires token, scoped paths and fixed executor version',
    async () => {
      assert.equal(
        (await app.inject({ method: 'POST', url: base, payload: input(1) }))
          .statusCode,
        401,
      );
      for (const change of [
        { version: 'V2' },
        { output_prefix: input(1).output_prefix.replace('P1', 'P2') },
        {
          upstream_manifests: uris.map((u) => u.replace('PL-0128', 'PL-0129')),
        },
        { upstream_manifests: uris.slice().reverse() },
      ]) {
        assert.ok(
          (await post(base, { ...input(1), ...change })).statusCode >= 400,
        );
      }
    },
  );
  await t.test(
    'two workers claim once, 3/4/5 seconds, no generation, manifest last',
    async () => {
      const url = await submit(1);
      await Promise.all([worker().tick(), worker().tick()]);
      const result = await get(url);
      assert.equal(result.status, 'succeeded', JSON.stringify(result));
      assert.equal(
        result.manifest_uri,
        input(1).output_prefix + 'manifest.json',
      );
      const out = root + 'render/V3/attempt-1/';
      assert.deepEqual(writes, [out + 'prompt.txt', out + 'manifest.json']);
      const data = objects.get(writes[0]!)!;
      assert.match(data.toString(), /3s[\s\S]*4s[\s\S]*5s/);
      for (const word of ['曜石蓝', '汽车广告', '保持车身颜色一致', '棚拍'])
        assert.ok(data.toString().includes(word));
      const m = JSON.parse(objects.get(writes[1]!)!.toString());
      assert.deepEqual(m.files, [
        {
          role: 'prompt',
          mime: 'text/plain',
          key: 'prompt.txt',
          sha256: hash(data),
        },
      ]);
      const task = '/v1/render/tasks/' + result.task_id;
      assert.equal((await app.inject({ url: task, headers })).statusCode, 401);
      assert.deepEqual(
        (await get(task + '/plan')).plan.shots.map(
          (s: any) => s.duration_seconds,
        ),
        [3, 4, 5],
      );
      assert.equal(
        (await post(task + '/generate', {})).json().code,
        'FRAMEFLOW_MANAGED',
      );
      assert.equal((await post(base, input(1))).json().job_id, result.job_id);
      assert.equal(
        (await post(url + '/cancel', {})).json().status,
        'succeeded',
      );
      assert.equal(calls, 0);
    },
  );
  await t.test(
    'resume after interrupted upload, no second inference or prompt write',
    async () => {
      seed('湖面 4 秒');
      const url = await submit(2);
      interrupt = true;
      await worker().tick();
      assert.equal((await get(url)).status, 'publishing');
      assert.equal(calls, 1);
      objects.delete(uris[0]!.slice(11));
      await db.query(
        'UPDATE render_job SET lease_until=now() WHERE job_id=$1',
        [(await get(url)).job_id],
      );
      await worker().tick();
      assert.equal((await get(url)).status, 'succeeded');
      assert.equal(calls, 1);
      assert.equal(writes.length, 4);
    },
  );
  await t.test(
    'bad checksum, traversal, frame order and output conflict stop publication',
    async () => {
      for (const [i, code] of [
        'CHECKSUM_MISMATCH',
        'INVALID_FILE_KEY',
        'INVALID_FILE_ROLE_OR_ORDER',
        'OUTPUT_CONFLICT',
      ].entries()) {
        seed();
        const key = uris[1]!.slice(11);
        const doc = JSON.parse(objects.get(key)!.toString());
        if (i === 0) doc.files[0].sha256 = hash('broken');
        if (i === 1) doc.files[1].key = '../frame.png';
        if (i === 2) doc.files[1].order = 2;
        if (i === 3)
          objects.set(
            root + 'render/V3/attempt-6/prompt.txt',
            Buffer.from('other'),
          );
        objects.set(key, Buffer.from(JSON.stringify(doc)));
        const url = await submit(i + 3);
        await worker().tick();
        const state = await get(url);
        assert.equal(state.status, 'failed');
        assert.equal(state.error.code, code);
      }
      assert.equal(writes.length, 4);
    },
  );
  await t.test('cancel during publication fences late completion', async () => {
    seed();
    const url = await submit(7);
    cancelDuringWrite = async () => {
      await post(url + '/cancel', {});
    };
    await worker().tick();
    const result = await get(url);
    assert.equal(result.status, 'cancelled');
    assert.equal(
      (await get('/v1/render/tasks/' + result.task_id)).status,
      'cancelled',
    );
    assert.equal(writes.length, 5);
    assert.equal(result.manifest_uri, undefined);
    assert.deepEqual(
      await db.query(
        "SELECT attempt_id FROM render_generation WHERE project_id='P1' AND task_id LIKE 'ff-%'",
      ),
      [],
    );
  });
  await t.test(
    'automatic worker recovers an expired claim and respects a queued cancellation',
    async () => {
      cancelDuringWrite = async () => {};
      const cancelled = await submit(8);
      await post(cancelled + '/cancel', {});
      const url = await submit(9);
      await db.query(
        "UPDATE render_job SET status='running',lease_until=now()-interval '1 minute' WHERE job_id=$1",
        [(await get(url)).job_id],
      );
      const background = buildApp(
        { ...db, close: async () => {} },
        'P1',
        false,
        false,
        { frame: { ...frame, pollMs: 30 }, infer },
      );
      try {
        await background.ready();
        for (let n = 0; n < 100 && (await get(url)).status !== 'succeeded'; n++)
          await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal((await get(url)).status, 'succeeded');
        assert.equal((await get(cancelled)).status, 'cancelled');
        assert.equal(writes.length, 7);
      } finally {
        await background.close();
      }
    },
  );
  await t.test(
    'missing timing identifies the held shot and writes nothing',
    async () => {
      seed('镜头1 展示湖面');
      const url = await submit(10);
      await worker().tick();
      const result = await get(url);
      assert.equal(result.status, 'failed');
      assert.deepEqual(result.error, {
        code: 'MISSING_TIMING',
        shot_id: 'S1',
        retryable: false,
      });
      assert.equal(writes.length, 7);
    },
  );
  await t.test(
    'a lost final PUT response reconciles both existing objects',
    async () => {
      seed();
      const url = await submit(11);
      cancelDuringWrite = async () => {
        if (writes.at(-1)?.endsWith('manifest.json'))
          throw Error('lost response');
      };
      await worker().tick();
      assert.equal((await get(url)).status, 'publishing');
      await db.query(
        'UPDATE render_job SET lease_until=now() WHERE job_id=$1',
        [(await get(url)).job_id],
      );
      await worker().tick();
      assert.equal((await get(url)).status, 'succeeded');
      assert.equal(writes.length, 9);
    },
  );
});
