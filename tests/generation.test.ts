import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelGW } from '../src/adapters/modelgw.js';
import { Videos } from '../src/modules/assets/video.js';
import { Generation } from '../src/modules/orchestrator/generation.js';
import { connect } from '../src/infrastructure/database.js';
import { buildApp } from '../src/app.js';
import { generationConfig } from '../src/infrastructure/modelgw.js';
import { piInference } from '../src/agent/planning.js';
import { chatConfig } from '../src/agent/modelgw.js';

test('disabled by default and fails closed on missing credentials', () => {
  assert.equal(generationConfig({}), undefined);
  assert.throws(() => generationConfig({ RENDER_ENABLE_H3: 'true' }));
  assert.throws(() => new ModelGW('http://example.com'));
});

test('H3 HTTP gateway, persisted sequential generation, signed OBS downloads and cancellation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'h3-'));
  let fixture = await readFile('tests/blue.mp4');
  const run = promisify(execFile);
  async function color(name: string, frames: number) {
    const path = join(dir, name + frames + '.mp4');
    await run(ffmpeg.path, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=' + name + ':s=160x90:r=24',
      '-frames:v',
      String(frames),
      '-c:v',
      'libx264',
      path,
    ]);
    fixture = await readFile(path);
  }
  const received: any[] = [];
  const salts = new Set<string>();
  const errors: string[] = [];
  const common = '清晨的雪山湖畔，红帆船。';
  const segments = [
    '第一镜4秒，广角俯拍。',
    '第二镜4秒，平视跟拍。',
    '第三镜4秒，升高拉远。',
  ];
  const chatRequests: any[] = [];
  let usePi = false;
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
      if (url.pathname === '/modelgw/v1/chat/completions') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        chatRequests.push(body);
        if (chatRequests.length > 1)
          return send({ error: { message: 'unknown model' } }, 400);
        const draft = {
          context: common,
          shots: segments.map((source, i) => ({
            source,
            duration_seconds: 4,
            refinement: ['雪山倒影', '红帆迎风', '船尾波纹'][i],
            checks: [],
          })),
          questions: [],
        };
        return send({
          model: body.model,
          choices: [
            {
              message: { role: 'assistant', content: JSON.stringify(draft) },
              finish_reason: 'stop',
            },
          ],
        });
      }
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
      infer: usePi
        ? piInference({
            provider: 'modelgw',
            model: 'qwen4-35b-a3b',
            gateway: chatConfig({
              MODELGW_BASE_URL: origin,
              MODELGW_NSP_APPID: 'app',
              MODELGW_NSP_SECRET: 'secret',
            }),
          })
        : undefined,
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
      output: { fps: 24, size_px: id === 'M6' ? [320, 180] : [1920, 1080] },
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
      assert.equal((await get(p)).json().status, 'ready_to_compose');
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
  await t.test(
    'M5: auto-select three candidates, trim, reject and replace just the middle shot',
    async () => {
      mode = 'ok';
      state = 'succeeded';
      config.maxShots = 3;
      const before = received.length;
      const p = await prepare('M5', 3);
      const original = { ...auth('M5'), max_shots: 3 };
      assert.equal((await post(p + '/generate', original)).statusCode, 202);
      for (let i = 0; i < 6; i++) await tick();
      const list = async () => (await get(p + '/selections?revision=1')).json();
      const initial = await list();
      assert.equal(initial.status, 'ready_to_compose');
      const [a, b, c] = initial.shots;
      assert.deepEqual(b.selected.source_range, [0, 96]);
      assert.equal(received.length, before + 3);
      const action = (i: number, op: string) => p + '/shots/A' + i + '/' + op;
      const first = {
        revision: 1,
        seq: initial.seq,
        attempt_id: a.selected.attempt_id,
      };
      for (const range of [
        [1, 1],
        [-1, 4],
        [0, 97],
        [10, 9],
        [0.5, 3],
      ]) {
        assert.equal(
          (await post(action(0, 'select'), { ...first, source_range: range }))
            .statusCode,
          400,
        );
      }
      assert.equal((await post(action(1, 'select'), first)).statusCode, 404);
      assert.equal(
        (await post(action(0, 'select'), { ...first, source_range: [12, 84] }))
          .statusCode,
        200,
      );
      assert.equal((await post(action(0, 'select'), first)).statusCode, 409);
      const middle = {
        revision: 1,
        seq: (await list()).seq,
        attempt_id: b.selected.attempt_id,
      };
      assert.equal(
        (await post(action(1, 'reject'), { ...middle, reason: '画面模糊' }))
          .statusCode,
        200,
      );
      const gap = await list();
      assert.equal(gap.status, 'needs_selection');
      assert.equal(gap.shots[1].selected, null);
      assert.equal(
        (await get(action(1, 'video') + '?revision=1')).statusCode,
        404,
      );
      await tick();
      assert.equal(received.length, before + 3);
      assert.equal(
        (await post(action(1, 'select'), { ...middle, seq: gap.seq }))
          .statusCode,
        409,
      );
      const redo = {
        ...middle,
        seq: gap.seq,
        prompt: '湖面倒影清晰',
        authorization_id: 'redo-M5',
      };
      const results = await Promise.all([
        post(action(1, 'regenerate'), redo),
        post(action(1, 'regenerate'), redo),
      ]);
      assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 202]);
      assert.equal(results[0].json().attempt_id, results[1].json().attempt_id);
      assert.equal(
        (await post(action(1, 'regenerate'), { ...redo, prompt: '不同' }))
          .statusCode,
        409,
      );
      await tick();
      await ctx.app.close();
      ctx = await open();
      await tick();
      const after = await list();
      assert.equal(after.status, 'ready_to_compose');
      assert.equal(after.shots[0].selected.attempt_id, a.selected.attempt_id);
      assert.deepEqual(after.shots[0].selected.source_range, [12, 84]);
      assert.deepEqual(after.shots[2], c);
      assert.equal(after.shots[1].selected.attempt_no, 2);
      assert.equal(after.shots[1].selected.prompt, redo.prompt);
      assert.equal(
        after.shots[1].selected.attempt_id,
        results[0].json().attempt_id,
      );
      const history = await attempts(p);
      assert.equal(history.length, 4);
      assert.equal(history[1].rejected_reason, '画面模糊');
      assert.equal(history[2].parent_attempt_id, middle.attempt_id);
      assert.equal(received.at(-1).content[0].text, redo.prompt);
      assert.deepEqual(
        (
          await get(
            action(1, 'video') + '?revision=1&attempt_id=' + middle.attempt_id,
          )
        ).rawPayload,
        fixture,
      );
      assert.equal((await post(p + '/generate', original)).statusCode, 202);
      await tick();
      assert.equal(received.length, before + 4);
      config.maxShots = 2;
    },
  );
  await t.test(
    'M5: retain prior candidates, reselect without generation, block stale or cancelled edits',
    async () => {
      mode = 'ok';
      state = 'succeeded';
      const p = await start('SWITCH');
      await tick();
      const list = async () => (await get(p + '/selections?revision=1')).json();
      const old = await list();
      const cmd = {
        revision: 1,
        attempt_id: old.shots[0].selected.attempt_id,
        seq: old.seq,
      };
      const shot = p + '/shots/A0/';
      assert.equal(
        (
          await post(shot + 'regenerate', {
            ...cmd,
            authorization_id: 'switch2',
          })
        ).statusCode,
        202,
      );
      await tick();
      await tick();
      const next = await list();
      assert.equal(next.shots[0].selected.attempt_no, 2);
      const calls = received.length;
      assert.equal(
        (await post(shot + 'select', { ...cmd, seq: next.seq })).statusCode,
        200,
      );
      const picked = await list();
      assert.equal(picked.shots[0].selected.attempt_id, cmd.attempt_id);
      assert.equal(
        (
          await post(shot + 'reject', {
            ...cmd,
            seq: picked.seq,
            attempt_id: next.shots[0].selected.attempt_id,
            reason: '不用',
          })
        ).statusCode,
        200,
      );
      assert.deepEqual((await list()).shots, picked.shots);
      await post(p + '/cancel', { revision: 1 });
      assert.equal(
        (
          await post(shot + 'regenerate', {
            ...cmd,
            seq: (await list()).seq,
            authorization_id: 'switch3',
          })
        ).statusCode,
        409,
      );
      await tick();
      assert.equal(received.length, calls);
    },
  );
  await t.test(
    'M5: failed replacement preserves selection and next retry can succeed',
    async () => {
      mode = 'ok';
      state = 'succeeded';
      const p = await start('RETRY');
      await tick();
      const list = async () => (await get(p + '/selections?revision=1')).json();
      const first = await list();
      const retry = async (authorization_id: string) =>
        post(p + '/shots/A0/regenerate', {
          revision: 1,
          seq: (await list()).seq,
          attempt_id: first.shots[0].selected.attempt_id,
          authorization_id,
        });
      await retry('retry-2');
      state = 'failed';
      await tick();
      await tick();
      assert.deepEqual((await list()).shots, first.shots);
      state = 'succeeded';
      assert.equal((await retry('retry-3')).statusCode, 202);
      await tick();
      await tick();
      assert.equal((await list()).shots[0].selected.attempt_no, 3);
      assert.equal((await list()).status, 'ready_to_compose');
    },
  );
  await t.test(
    'M6: two cuts, integrity failure, re-export, immutable result and receipt after restart',
    async () => {
      mode = 'ok';
      state = 'succeeded';
      const p = await start('M6', 2);
      const list = async () => (await get(p + '/selections?revision=1')).json();
      const render = (seq: number) =>
        post(p + '/compose', { revision: 1, seq, audio_policy: 'video_only' });
      assert.equal((await render((await list()).seq)).statusCode, 409);
      for (let i = 0; i < 3; i++) await tick();
      const calls = received.length;
      const initial = await list();
      const cut = async (i: number, source_range: number[]) => {
        const r = await post(p + '/shots/A' + i + '/select', {
          revision: 1,
          seq: (await list()).seq,
          attempt_id: initial.shots[i].selected.attempt_id,
          source_range,
        });
        assert.equal(r.statusCode, 200, r.body);
      };
      // Change M5 after FFmpeg has finished, before M6 commits its result.
      const original = config.videos.exportFilm.bind(config.videos);
      config.videos.exportFilm = async (...args) => {
        const video = await original(...args);
        await cut(0, [12, 60]);
        return video;
      };
      try {
        assert.equal(
          (await render(initial.seq)).json().code,
          'STALE_SELECTION',
        );
        assert.equal((await get(p + '/delivery?revision=1')).statusCode, 404);
      } finally {
        config.videos.exportFilm = original;
      }
      await cut(1, [24, 96]);
      assert.equal((await render(initial.seq)).statusCode, 409);
      const { seq } = await list();
      const source = join(
        dir,
        'media',
        initial.shots[0].selected.asset.sha256 + '.mp4',
      );
      const bytes = await readFile(source);
      await writeFile(source, 'corrupt');
      assert.equal((await render(seq)).json().code, 'ASSET_INTEGRITY_FAILED');
      assert.equal((await get(p + '/delivery?revision=1')).statusCode, 404);
      await writeFile(source, bytes);
      const response = await render(seq);
      assert.equal(response.statusCode, 200, response.body);
      const result = response.json();
      assert.equal(result.type, 'render.result');
      assert.deepEqual(result.output, {
        fps: 24,
        frames: 120,
        size_px: [320, 180],
      });
      assert.deepEqual((await render(seq)).json(), result);
      assert.equal((await get(p)).json().status, 'awaiting_ack');
      const manifest = (await get(result.manifest_ref)).json();
      assert.deepEqual(
        manifest.shots.map((s: any) => [s.id, s.range, s.source.range]),
        [
          ['A0', [0, 48], [12, 60]],
          ['A1', [48, 120], [24, 96]],
        ],
      );
      assert.equal(manifest.shots[1].prompt, initial.shots[1].selected.prompt);
      assert.ok(result.full_prompt.includes(manifest.shots[1].prompt));
      const mp4 = await get(result.video_ref);
      assert.equal(
        createHash('sha256').update(mp4.rawPayload).digest('hex'),
        manifest.video.sha256,
      );
      const info = await config.videos.reprobe(manifest.video.sha256);
      assert.equal(info.nb_read_frames, 120);
      assert.equal(info.duration_seconds, 5);
      const ack = {
        type: 'render.ack',
        schema_version: 1,
        project_id: 'M4',
        task_id: 'M6',
        revision: 1,
        delivery_id: result.delivery_id,
      };
      await cut(0, [0, 96]);
      assert.equal((await get(result.video_ref)).statusCode, 404);
      const next = (await render((await list()).seq)).json();
      assert.notEqual(next.delivery_id, ack.delivery_id);
      await ctx.app.close();
      ctx = await open();
      assert.deepEqual((await get(p + '/delivery?revision=1')).json(), next);
      assert.equal((await post(p + '/ack', ack)).statusCode, 409);
      ack.delivery_id = next.delivery_id;
      for (const change of [
        { project_id: 'other' },
        { task_id: 'other' },
        { revision: 2 },
      ]) {
        assert.equal(
          (await post(p + '/ack', { ...ack, ...change })).statusCode,
          409,
        );
      }
      assert.equal((await get(p)).json().status, 'awaiting_ack');
      assert.equal((await post(p + '/ack', ack)).json().replay, false);
      const final = (await get(p)).json();
      assert.equal(final.status, 'delivered');
      assert.equal(final.delivery_id, ack.delivery_id);
      assert.equal((await post(p + '/ack', ack)).json().replay, true);
      assert.equal((await get(p)).json().seq, final.seq);
      assert.equal(
        (await post(p + '/cancel', { revision: 1 })).statusCode,
        409,
      );
      assert.equal(received.length, calls);
    },
  );
  await t.test(
    'M7: 12 second timeline, A2 replacement, cut boundaries and final receipt',
    async () => {
      state = 'succeeded';
      mode = 'ok';
      config.maxShots = 3;
      const before = received.length;
      const task_id = 'M7-AD',
        p = base + '/' + task_id;
      const r = await post(base, {
        type: 'render.submit',
        schema_version: 1,
        project_id: 'M4',
        task_id,
        revision: 1,
        full_prompt: '清晨，曜石蓝 SUV',
        shots: ['驶入隧道', '驶出隧道，首秒展示车头', '棚拍'].map(
          (prompt, i) => ({
            id: 'A' + (i + 1),
            prompt,
            duration_seconds: i === 2 ? 5 : 4,
          }),
        ),
        output: { fps: 24, size_px: [320, 180] },
      });
      assert.equal(r.statusCode, 202);
      await post(p + '/plan', { revision: 1 });
      const approval = { ...auth(task_id), max_shots: 3 };
      for (let i = 0; i < 2; i++)
        assert.equal((await post(p + '/generate', approval)).statusCode, 202);
      for (const [name, count] of [
        ['red', 96],
        ['green', 96],
        ['blue', 120],
      ] as const) {
        await color(name, count);
        await tick();
        await tick();
      }
      assert.equal(received.length, before + 3);
      const list = async () => (await get(p + '/selections?revision=1')).json();
      const original = await list();
      const edit = async (i: number, op: string, data: object) => {
        const result = await post(p + '/shots/A' + (i + 1) + '/' + op, {
          revision: 1,
          seq: (await list()).seq,
          attempt_id: original.shots[i].selected.attempt_id,
          ...data,
        });
        assert.ok(result.statusCode < 300, result.body);
      };
      const compose = async () => {
        const res = await post(p + '/compose', {
          revision: 1,
          seq: (await list()).seq,
          audio_policy: 'video_only',
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json();
      };
      await edit(0, 'select', { source_range: [0, 72] });
      const first = await compose();
      assert.equal(first.output.frames, 288);
      await edit(1, 'reject', { reason: '车头未完整入画' });
      await edit(1, 'regenerate', {
        authorization_id: 'M7-redo-only-A2',
        prompt: '曜石蓝 SUV 驶出隧道，前一秒车头完整入画',
      });
      await color('white', 96);
      await tick();
      await tick();
      const final = await compose();
      assert.notEqual(first.delivery_id, final.delivery_id);
      assert.equal(received.length, before + 4);
      const m = (await get(final.manifest_ref)).json();
      assert.equal(m.video.duration_seconds, 12);
      assert.equal(m.video.nb_read_frames, 288);
      assert.deepEqual(
        m.shots.map((s: any) => s.range),
        [
          [0, 72],
          [72, 168],
          [168, 288],
        ],
      );
      for (const i of [0, 2])
        assert.equal(
          m.shots[i].source.attempt_id,
          original.shots[i].selected.attempt_id,
        );
      assert.equal(m.shots[1].source.attempt_no, 2);
      const { stdout } = await run(
        ffmpeg.path,
        [
          '-v',
          'error',
          '-i',
          await config.videos.verifiedPath(m.video.sha256),
          '-vf',
          'scale=1:1',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        { encoding: 'buffer' },
      );
      for (let i = 0; i < 288; i++) {
        const [r, g, b] = stdout.subarray(i * 3, i * 3 + 3);
        assert.ok(
          i < 72
            ? r! > 200 && b! < 50
            : i < 168
              ? Math.min(r!, g!, b!) > 200
              : b! > 200 && r! < 50,
          'cut error at ' + i,
        );
      }
      const ack = {
        type: 'render.ack',
        schema_version: 1,
        project_id: 'M4',
        task_id,
        revision: 1,
        delivery_id: final.delivery_id,
      };
      assert.equal(
        (await post(p + '/ack', { ...ack, delivery_id: first.delivery_id }))
          .statusCode,
        409,
      );
      assert.equal((await post(p + '/ack', ack)).json().status, 'delivered');
      config.maxShots = 2;
      fixture = await readFile('tests/blue.mp4');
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
        if ((await get(path)).json().status === 'ready_to_compose') break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal((await get(path)).json().status, 'ready_to_compose');
      assert.equal(received.length, before + 1);
      assert.deepEqual(errors, []);
    },
  );
  await t.test(
    'M7 CLI over HTTP trims 107 frames to 96, verifies, resumes and never resubmits',
    async () => {
      await color('yellow', 107);
      const before = received.length;
      const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      const env = {
        ...process.env,
        PORT: new URL(address).port,
        RENDER_API_TOKEN: token,
        RENDER_PROJECT: 'M4',
        M7_TASK_ID: 'M7-CLI',
        M7_AUTHORIZATION_ID: 'M7-ONE',
        M7_PROMPT: '清晨，一辆汽车驶出隧道。',
        M7_OUTPUT_DIR: join(dir, 'result'),
      };
      for (const mode of ['--live', '--resume', '--live']) {
        const { stdout } = await run(
          process.execPath,
          ['scripts/m7.mjs', mode],
          { env, timeout: 30000 },
        );
        const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
        assert.equal(result.status, 'delivered');
        const m = JSON.parse(
          await readFile(
            join(env.M7_OUTPUT_DIR, result.delivery_id, 'manifest.json'),
            'utf8',
          ),
        );
        assert.deepEqual(m.shots[0].source.range, [0, 96]);
        assert.equal(m.video.nb_read_frames, 96);
        assert.equal(received.length, before + 1);
      }
      assert.deepEqual(errors, []);
    },
  );
  await t.test(
    'real Pi session with mock ModelGW chat, three H3 shots, verified MP4 and no fallback on 400',
    async () => {
      await ctx.app.close();
      usePi = true;
      config.maxShots = 3;
      ctx = await open();
      const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      const env = {
        ...process.env,
        PORT: new URL(address).port,
        RENDER_API_TOKEN: token,
        RENDER_PROJECT: 'M4',
        M7_TASK_ID: 'PI-THREE',
        M7_PROMPT: common + segments.join(''),
        M7_AUTHORIZATION_ID: 'PI-3',
        M7_OUTPUT_DIR: join(dir, 'pi-three'),
      };
      const before = received.length;
      for (const mode of ['--three-live', '--three-resume']) {
        const { stdout } = await run(
          process.execPath,
          ['scripts/m7.mjs', mode],
          { env, timeout: 60000 },
        );
        const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
        const m = JSON.parse(
          await readFile(
            join(env.M7_OUTPUT_DIR, result.delivery_id, 'manifest.json'),
            'utf8',
          ),
        );
        assert.equal(m.video.nb_read_frames, 288);
        assert.equal(result.status, 'delivered');
        assert.equal(received.length, before + 3);
        assert.equal(chatRequests.length, 1);
        for (const [i, word] of ['雪山倒影', '红帆迎风', '船尾波纹'].entries())
          assert.ok(received[before + i].content[0].text.includes(word));
      }
      const body = chatRequests[0];
      assert.equal(body.model, 'qwen4-35b-a3b');
      assert.equal(body.stream, false);
      assert.equal(body.reasoning_effort, 'none');
      assert.match(body.messages[0].content, /视频镜头规划师/);
      assert.ok(body.messages[1].content.includes(env.M7_PROMPT));
      await assert.rejects(
        run(process.execPath, ['scripts/m7.mjs', '--three-live'], {
          env: { ...env, M7_TASK_ID: 'PI-BAD', M7_AUTHORIZATION_ID: 'BAD-3' },
          timeout: 30000,
        }),
        /MODELGW_CHAT_HTTP_400/,
      );
      assert.equal(received.length, before + 3);
      assert.equal(chatRequests.length, 2);
      assert.deepEqual(errors, []);
    },
  );
});
