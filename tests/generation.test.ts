import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelGW } from '../src/adapters/modelgw.js';
import { Videos } from '../src/modules/assets/video.js';
import { Generation } from '../src/modules/orchestrator/generation.js';
import { connect } from '../src/infrastructure/database.js';
import { buildApp } from '../src/app.js';
import { generationConfig } from '../src/infrastructure/modelgw.js';

test('disabled by default and fails closed on missing credentials', () => {
  assert.equal(generationConfig({}), undefined);
  assert.throws(() => generationConfig({ RENDER_ENABLE_H3: 'true' }));
  assert.throws(() => new ModelGW('http://example.com'));
});

test('H3 HTTP gateway, persisted sequential generation, signed OBS downloads and cancellation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'h3-'));
  const fixture = await readFile('tests/blue.mp4');
  const received: any[] = [];
  const salts = new Set<string>();
  const errors: string[] = [];
  let state = 'queued',
    origin = '',
    deletes = 0,
    downloads = 0,
    mode = 'ok',
    currentId = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    const h = req.headers;
    if (url.pathname === '/test.mp4') {
      downloads++;
      if (h.nspkey || h.authorization || h.appid) errors.push('leaked auth');
      if (mode === 'expired') {
        res.writeHead(403);
        res.end();
        return;
      }
      res.end(mode === 'invalid' ? Buffer.from('bad') : fixture);
      return;
    }
    const sig = createHmac('sha256', 'secret')
      .update([url.pathname, h.salt, h.ts].join('|'))
      .digest('base64');
    if (
      h.uri !== url.pathname ||
      h.appid !== 'app' ||
      sig !== h.nspkey ||
      !h['x-request-id'] ||
      salts.has(String(h.salt))
    )
      errors.push('signature');
    salts.add(String(h.salt));
    const send = (data: object, code = 200) => {
      res.writeHead(code, {
        'content-type': 'application/json',
        'x-request-id': 'diagnostic',
      });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'POST') {
      if (url.pathname !== '/modelgw/v1/video_generation')
        errors.push('wrong route');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      received.push(JSON.parse(raw));
      currentId = 'task_' + randomUUID().replaceAll('-', '');
      if (mode === 'drop') {
        req.socket.destroy();
        return;
      }
      if (mode === '503') {
        send({}, 503);
        return;
      }
      if (mode === 'known') {
        send({ task_id: currentId }, 503);
        return;
      }
      if (mode === '400') {
        send({}, 400);
        return;
      }
      send({ task_id: currentId });
    } else if (req.method === 'DELETE') {
      deletes++;
      if (url.pathname !== '/modelgw/v1/video_generation/' + currentId)
        errors.push('wrong cancel id');
      if (mode === '409') {
        send({}, 409);
        return;
      }
      const action = mode === 'deleted' ? 'deleted' : 'cancelled';
      send({ task_id: currentId, action, status: action });
    } else {
      const task_id = url.searchParams.get('task_id');
      if (url.pathname !== '/modelgw/v1/query/video_generation' || !task_id)
        errors.push('wrong query');
      send({
        task_id: mode === 'wrong' ? 'task_' + '1'.repeat(32) : task_id,
        status: state,
        progress: state === 'succeeded' ? 1 : 0.5,
        content:
          state === 'succeeded'
            ? { url: origin + '/test.mp4?signature=private' }
            : undefined,
      });
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  origin = 'http://127.0.0.1:' + address.port;
  const token = 'test-local-generation-only';
  const config = {
    gateway: new ModelGW(origin, { appid: 'app', secret: 'secret' }),
    videos: new Videos(join(dir, 'media'), [origin]),
    token,
    maxShots: 2,
    pollMs: 0,
  };
  const open = async () => {
    const db = await connect(process.env.TEST_DATABASE_URL, join(dir, 'db'));
    const app = buildApp(db, 'M4', false, false, {
      generation: config,
      profile: 'mh3Cinema',
    });
    return { app, worker: new Generation(db, 'M4', config) };
  };
  let ctx = await open();
  t.after(async () => {
    server.close();
    await ctx.app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = '/v1/render/tasks';
  const post = (url: string, payload: object) =>
    ctx.app.inject({
      method: 'POST',
      url,
      payload,
      headers: { authorization: 'Bearer ' + token },
    });
  const get = (url: string) =>
    ctx.app.inject({ url, headers: { authorization: 'Bearer ' + token } });
  const tick = () => ctx.worker.tick();
  const auth = (id: string) => ({
    plan_ref: id + '@1',
    revision: 1,
    authorization_id: 'auth-' + id,
    max_shots: 2,
    resolution: '480P',
    generate_audio: true,
  });
  async function prepare(id: string, n = 1, duration = 4) {
    const result = await post(base, {
      project_id: 'M4',
      task_id: id,
      revision: 1,
      type: 'render.submit',
      schema_version: 1,
      shots: Array.from({ length: n }, (_, i) => ({
        id: 'A' + i,
        prompt: '湖面' + i,
        duration_seconds: duration,
      })),
      output: { fps: 24, size_px: [1920, 1080] },
    });
    assert.equal(result.statusCode, 202, result.body);
    await post(base + '/' + id + '/plan', { revision: 1 });
    return base + '/' + id;
  }
  const attempts = async (path: string) =>
    (await get(path + '/generations?revision=1')).json().shots;
  async function start(id: string, count = 1) {
    const path = await prepare(id, count);
    const result = await post(path + '/generate', auth(id));
    assert.equal(result.statusCode, 202, result.body);
    await tick();
    return path;
  }
  await t.test(
    'requires token, fixed plan, shot budget and explicit audio approval',
    async () => {
      assert.equal(
        (await ctx.app.inject({ url: base + '/x' })).statusCode,
        401,
      );
      const path = await prepare('BLOCK', 1, 3);
      assert.equal(
        (await post(path + '/generate', auth('BLOCK'))).statusCode,
        409,
      );
      const p = await prepare('BUDGET', 2);
      assert.equal(
        (await post(p + '/generate', { ...auth('BUDGET'), max_shots: 1 }))
          .statusCode,
        403,
      );
      assert.equal(
        (
          await post(p + '/generate', {
            ...auth('BUDGET'),
            generate_audio: false,
          })
        ).statusCode,
        400,
      );
      assert.equal(
        (await post(p + '/generate', auth('other'))).statusCode,
        409,
      );
      assert.equal(received.length, 0);
    },
  );
  await t.test(
    'two shots survive restart, duplicate requests, invalid responses and expired URLs',
    async () => {
      const p = await prepare('LIVE', 2);
      await Promise.all(
        [1, 2].map(async () =>
          assert.equal(
            (await post(p + '/generate', auth('LIVE'))).statusCode,
            202,
          ),
        ),
      );
      await Promise.all([tick(), tick()]);
      assert.deepEqual(received, [
        {
          model: 'mh3Cinema',
          content: [{ type: 'text', text: '湖面0' }],
          resolution: '480P',
          duration: 4,
          ratio: '16:9',
          generate_audio: true,
        },
      ]);
      await ctx.app.close();
      ctx = await open();
      mode = 'wrong';
      await tick();
      assert.equal((await attempts(p))[0].error_code, 'INVALID_QUERY');
      mode = 'ok';
      state = 'running';
      await tick();
      assert.equal((await attempts(p))[0].progress, 0.5);
      state = 'succeeded';
      for (const failure of ['expired', 'invalid']) {
        mode = failure;
        await tick();
        assert.equal((await attempts(p))[0].error_code, 'DOWNLOAD_FAILED');
      }
      mode = 'ok';
      await tick();
      assert.equal(received.length, 1);
      await tick();
      await tick();
      const entries = await attempts(p);
      assert.equal(entries.length, 2);
      assert.equal(entries[0].asset.width, 160);
      assert.equal(entries[0].asset.duration_seconds, 4);
      assert.equal(entries[1].status, 'succeeded');
      assert.ok(!JSON.stringify(entries).includes('signature='));
      assert.equal((await get(p)).json().status, 'awaiting_review');
      assert.deepEqual(
        (await get(p + '/shots/A0/video?revision=1')).rawPayload,
        fixture,
      );
      assert.equal((await readdir(join(dir, 'media'))).length, 1);
      await post(p + '/generate', auth('LIVE'));
      await tick();
      assert.equal(received.length, 2);
      assert.equal(downloads, 4);
      await post(p + '/cancel', { revision: 1 });
      await tick();
      assert.equal(deletes, 0);
    },
  );
  await t.test(
    'queued cancel stops pending shots, running and terminal records never deleted',
    async () => {
      state = 'queued';
      const p = await start('STOP', 2);
      await post(p + '/cancel', { revision: 1 });
      await tick();
      assert.deepEqual(
        (await attempts(p)).map((s: any) => s.status),
        ['cancelled', 'cancelled'],
      );
      assert.equal(deletes, 1);
      const next = await start('RUN');
      state = 'running';
      await post(next + '/cancel', { revision: 1 });
      await tick();
      state = 'succeeded';
      await tick();
      assert.equal(deletes, 1);
      assert.equal((await get(next)).json().status, 'cancelled');
      assert.equal((await attempts(next))[0].status, 'succeeded');
    },
  );
  await t.test(
    'cancel races and HTTP 200 business failures are distinguished',
    async () => {
      state = 'queued';
      mode = '409';
      const path = await start('RACE');
      await post(path + '/cancel', { revision: 1 });
      await tick();
      await tick();
      assert.equal(deletes, 2);
      mode = 'ok';
      state = 'cancelled';
      await tick();
      const failed = await start('FAIL', 2);
      state = 'failed';
      await tick();
      assert.equal((await get(failed)).json().status, 'failed');
      assert.equal((await attempts(failed))[1].status, 'cancelled');
    },
  );
  await t.test(
    'lost receipts and 503 never resubmit, clear rejection is failed',
    async () => {
      for (const failure of ['drop', '503', '400']) {
        mode = failure;
        const before = received.length;
        const path = await start('ERR' + failure);
        await post(path + '/generate', auth('ERR' + failure));
        await tick();
        assert.equal(received.length, before + 1);
        if (failure !== '400')
          assert.equal(
            (await get(path)).json().issues[0].code,
            'SUBMIT_UNKNOWN',
          );
        assert.equal(
          (await attempts(path))[0].status,
          failure === '400' ? 'failed' : 'unknown',
        );
      }
      assert.deepEqual(errors, []);
    },
  );
  await t.test(
    'uses the external ID on ambiguous receipt and caps download retries',
    async () => {
      mode = 'known';
      state = 'succeeded';
      const before = received.length;
      const path = await start('KNOWN');
      assert.equal((await attempts(path))[0].external_id, currentId);
      mode = 'invalid';
      for (let i = 0; i < 4; i++) await tick();
      assert.equal((await attempts(path))[0].download_failures, 3);
      assert.equal((await get(path)).json().status, 'failed');
      assert.equal(received.length, before + 1);
      assert.deepEqual(errors, []);
    },
  );
  await t.test(
    'authorization cannot be reused for another task, and deleted is distinct from cancelled',
    async () => {
      mode = 'ok';
      state = 'queued';
      const path = await start('QUEUED');
      const another = await prepare('ANOTHER');
      assert.equal(
        (
          await post(another + '/generate', {
            ...auth('ANOTHER'),
            authorization_id: 'auth-QUEUED',
          })
        ).statusCode,
        409,
      );
      await post(path + '/cancel', { revision: 1 });
      mode = 'deleted';
      await tick();
      assert.equal((await attempts(path))[0].status, 'deleted');
      assert.equal((await get(path)).json().status, 'cancelled');
    },
  );
  await assert.rejects(config.videos.save('https://example.invalid/test.mp4'));
  await assert.rejects(
    new Videos(join(dir, 'media'), [origin], 10).save(origin + '/test.mp4'),
  );
  await t.test(
    'automatic worker submits and archives without manual tick calls',
    async () => {
      await ctx.app.close();
      config.pollMs = 30;
      mode = 'ok';
      state = 'succeeded';
      ctx = await open();
      const before = received.length;
      const path = await prepare('AUTO');
      assert.equal(
        (await post(path + '/generate', auth('AUTO'))).statusCode,
        202,
      );
      for (let i = 0; i < 100; i++) {
        if ((await get(path)).json().status === 'awaiting_review') break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal((await get(path)).json().status, 'awaiting_review');
      assert.equal(received.length, before + 1);
      assert.deepEqual(errors, []);
    },
  );
});
