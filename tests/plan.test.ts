import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { plan } from '../src/modules/planner/plan.js';
import { submission } from '../src/modules/task/input.js';
import { piInference } from '../src/agent/planning.js';
import { connect } from '../src/infrastructure/database.js';
import { buildApp } from '../src/app.js';

const base = {
  project_id: 'TEST',
  task_id: 'M2',
  revision: 1,
  schema_version: 1,
  type: 'render.submit',
  output: { fps: 24, size_px: [1920, 1080] },
};
const sample = '清晨，曜石蓝 SUV。驶入隧道 3 秒，驶出 4 秒。';
const response = {
  context: '清晨，曜石蓝 SUV。',
  shots: [
    {
      source: '驶入隧道 3 秒，',
      duration_seconds: 3,
      refinement: '',
      checks: ['车型'],
    },
    {
      source: '驶出 4 秒。',
      duration_seconds: 4,
      refinement: '从隧道驶出',
      checks: ['方向'],
    },
  ],
  questions: [],
};
const prompt = (full_prompt: string) =>
  submission.parse({ ...base, full_prompt });

test('Pi SDK uses local OpenAI-compatible stream with isolated planning instructions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-m2-'));
  const modelsPath = join(dir, 'models.json');
  let calls = 0,
    body = '';
  const server = createServer(async (req, res) => {
    calls++;
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', content: JSON.stringify(response) }, null],
      [{}, 'stop'],
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'demo',
            object: 'chat.completion.chunk',
            created: 1234,
            model: 'demo',
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      );
    }
    res.end('data: [DONE]\n\n');
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        fixture: {
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
          apiKey: 'fixture-only',
          models: [
            { id: 'demo', name: 'demo', contextWindow: 32000, maxTokens: 4096 },
          ],
        },
      },
    }),
  );
  const result = await plan(
    prompt(sample),
    piInference({ modelsPath, provider: 'fixture', model: 'demo' }, 10000),
  );
  assert.equal(calls, 1);
  assert.match(body, /视频镜头规划师/);
  assert.equal(result.method, 'pi');
  assert.equal(result.output.frames, 168);
  assert.match(result.shots[1]!.prompt, /曜石蓝 SUV/);
  assert.match(result.shots[1]!.prompt, /从隧道驶出/);
  assert.doesNotMatch(result.shots[1]!.prompt, /驶入/);
});

test('explicit shots preserve IDs and original text without Pi', async () => {
  const shots = [
    { id: 'X', prompt: ' 湖面 ', duration_seconds: 3 },
    { id: 'Y', prompt: '小船', duration_seconds: 4 },
  ];
  const result = await plan(submission.parse({ ...base, shots }), async () =>
    assert.fail(),
  );
  assert.deepEqual(
    result.shots.map((s) => s.id),
    ['X', 'Y'],
  );
  assert.equal(result.shots[0]!.request?.prompt, ' 湖面 ');
  assert.deepEqual(result.shots[1]!.range, [72, 168]);
});
test('marked shots preserve common context, action windows and final range', async () => {
  const result = await plan(
    prompt(
      '12 秒写实汽车广告，主车为曜石蓝 SUV。第一镜 3 秒，入隧道。第二镜 4 秒，前 1 秒展示前标，随后 2 秒侧身，最后 1 秒尾灯。第三镜 5 秒，棚拍。',
    ),
  );
  assert.deepEqual(result.issues, []);
  assert.deepEqual(
    result.shots.map((s) => s.range),
    [
      [0, 72],
      [72, 168],
      [168, 288],
    ],
  );
  assert.match(result.shots[1]!.prompt, /前标/);
});
test('Pi splits unnumbered prose, keeps source order and rejects rewritten explicit cuts', async () => {
  const context = '晨雾中的红帆船。';
  const segments = ['航拍4秒。', '侧面跟拍4秒。', '升高拉远4秒。'];
  const infer = Object.assign(
    async () =>
      JSON.stringify({
        context,
        shots: segments.map((source, i) => ({
          source,
          duration_seconds: 4,
          checks: [],
          refinement: ['湖面倒影', '帆布细节', '山脊轮廓'][i],
        })),
        questions: [],
      }),
    { optimizeMarked: true },
  );
  const result = await plan(
    prompt(context + segments.join('')),
    infer,
    'mh3Cinema',
  );
  assert.equal(result.method, 'pi');
  assert.equal(result.output.frames, 288);
  assert.match(result.shots[1]!.prompt, /帆布细节/);
  assert.doesNotMatch(result.shots[1]!.prompt, /山脊轮廓/);
  segments[0] = '第一镜4秒，航拍。第二镜';
  segments[1] = '4秒，侧面跟拍。';
  segments[2] = '第三镜4秒，升高拉远。';
  await assert.rejects(plan(prompt(context + segments.join('')), infer), {
    code: 'INVALID_PI_OUTPUT',
  });
});
test('infeasible constraints hold production requests', async () => {
  for (const [text, code] of [
    ['参考图1生成4秒视频', 'UNSUPPORTED_INPUT'],
    ['风景', 'MISSING_TIMING'],
    ['5秒广告，第一镜3秒，第二镜4秒', 'TIMING_CONFLICT'],
    ['0.12秒风景', 'TIMING_CONFLICT'],
  ]) {
    const r = await plan(prompt(text));
    assert.ok(r.issues.some((i) => i.code === code));
    assert.ok(r.shots.every((s) => !s.request && s.action === 'hold'));
  }
  assert.equal(
    (await plan(prompt('3秒湖面'), undefined, 'mh3Cinema')).issues[0]?.code,
    'UNSUPPORTED_OUTPUT',
  );
});
test('repository v1 example is executable, changes in timing and required inputs are held', async () => {
  const doc = await readFile('docs/mvp-handoff.md', 'utf8');
  const example = [...doc.matchAll(/```json\s*([\s\S]*?)```/g)].find(
    (m) => m[1]?.includes('"task_id": "AD-12"') && m[1].includes('"shots"'),
  )!;
  const input = submission.parse(JSON.parse(example[1]!));
  const r = await plan(input);
  assert.deepEqual(r.issues, []);
  assert.equal(r.output.frames, 288);
  assert.equal(r.shots[1]!.request?.prompt, input.shots![1]!.prompt);
  const broken = structuredClone(input);
  broken.shots![1]!.prompt = '正面2秒，侧身2秒，尾部1秒，依次展示';
  assert.equal((await plan(broken)).issues[0]?.shot_id, 'A2');
  assert.equal(
    (await plan({ ...input, full_prompt: '全片一镜到底' })).issues[0]?.code,
    'CONFLICTING_REQUIREMENTS',
  );
  assert.equal(
    (await plan({ ...input, output: undefined })).issues[0]?.code,
    'MISSING_OUTPUT',
  );
});
test('invalid Pi output, changed source and invented timing are rejected', async () => {
  for (const result of [
    'invalid',
    JSON.stringify({ ...response, context: '' }),
    JSON.stringify({
      ...response,
      shots: response.shots.map((s) => ({ ...s, duration_seconds: 9 })),
    }),
  ]) {
    await assert.rejects(
      plan(prompt(sample), async () => result),
      /INVALID_PI_OUTPUT/,
    );
  }
});

test('HTTP plan is durable and versioned, no double inference, cancellation wins', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'task-m2-'));
  let calls = 0;
  let unblock = () => {};
  let started = () => {};
  const pending = new Promise<void>((r) => (started = r));
  const wait = new Promise<void>((r) => (unblock = r));
  const start = async () =>
    buildApp(
      await connect(process.env.TEST_DATABASE_URL, dir),
      'TEST',
      false,
      false,
      {
        infer: async () => {
          calls++;
          if (calls === 2) {
            started();
            await wait;
          }
          return calls === 3 ? 'bad' : JSON.stringify(response);
        },
      },
    );
  let app = await start();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const tasks = '/v1/render/tasks',
    path = tasks + '/M2/plan';
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url, payload });
  const submit = (revision: number) =>
    post(tasks, { ...base, revision, full_prompt: sample });
  await submit(1);
  const first = await post(path, { revision: 1 });
  assert.equal(first.json().status, 'planned');
  await app.close();
  app = await start();
  assert.deepEqual((await post(path, { revision: 1 })).json(), first.json());
  assert.equal(calls, 1);
  await submit(2);
  assert.equal((await post(path, { revision: 1 })).statusCode, 409);
  assert.deepEqual(
    (await app.inject({ url: path + '?revision=1' })).json(),
    first.json(),
  );
  const late = post(path, { revision: 2 }).then((r) => r);
  await pending;
  assert.equal((await post(path, { revision: 2 })).statusCode, 202);
  await post(tasks + '/M2/cancel', { revision: 2 });
  unblock();
  assert.equal((await late).statusCode, 409);
  assert.equal((await app.inject({ url: path })).json().status, 'cancelled');
  assert.equal(calls, 2);
  await post(tasks, { ...base, task_id: 'BAD', full_prompt: sample });
  const bad = (await post(tasks + '/BAD/plan', { revision: 1 })).json();
  assert.equal(bad.status, 'failed');
  assert.equal(bad.issues[0].code, 'INVALID_PI_OUTPUT');
  assert.equal(bad.plan, null);
  await post(tasks, {
    ...base,
    task_id: 'BLOCKED',
    full_prompt: '第一镜 3 秒湖面，第二镜 4 秒小船',
    output: { ...base.output, duration_seconds: 8 },
  });
  const blocked = (await post(tasks + '/BLOCKED/plan', { revision: 1 })).json();
  assert.equal(blocked.status, 'needs_input');
  assert.equal(blocked.issues[0].code, 'TIMING_CONFLICT');
  assert.ok(blocked.plan.shots.every((s: { request?: unknown }) => !s.request));
});
