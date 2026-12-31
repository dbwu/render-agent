// Local acceptance receiver. --resume never creates a task or authorizes generation.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import probe from '@ffprobe-installer/ffprobe';

const env = process.env;
const key = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function check(condition, code) {
  if (!condition) throw Error(code);
}
async function main() {
  const mode = process.argv[2];
  const total = mode === '--three-live' || mode === '--three-resume' ? 3 : 1;
  if (
    !['--live', '--resume', '--three-live', '--three-resume'].includes(mode)
  ) {
    console.log(
      'Use --live for one 4s shot or --three-live for THREE 4s shots at 480P. Resume with --resume or --three-resume. Final MP4 is silent.',
    );
    for (const name of [
      'RENDER_API_TOKEN',
      'M7_TASK_ID',
      'M7_PROMPT',
      'M7_AUTHORIZATION_ID',
      'MODELGW_BASE_URL',
      'MODELGW_OBS_ORIGINS',
      'MODELGW_NSP_APPID',
      'MODELGW_NSP_SECRET',
      'PI_PROVIDER',
      'PI_MODEL',
      'FRAMEFLOW_TOKEN',
      'FRAMEFLOW_OBS_AK',
      'FRAMEFLOW_OBS_SK',
    ])
      console.log(name, env[name] ? 'set' : 'unset');
    return;
  }
  const port = z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .parse(env.PORT ?? 8080);
  const origin = 'http://127.0.0.1:' + port;
  const token = z.string().min(24).parse(env.RENDER_API_TOKEN);
  const project_id = key.parse(env.RENDER_PROJECT ?? 'CAR'),
    task_id = key.parse(env.M7_TASK_ID);
  const root = '/v1/render/tasks',
    path = root + '/' + task_id,
    revision = 1;
  async function request(endpoint, payload) {
    check(endpoint.startsWith(root), 'INVALID_PATH');
    const r = await fetch(origin + endpoint, {
      method: payload ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      body: payload && JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(300000),
    });
    if (!r.ok)
      throw Error(
        'HTTP ' +
          r.status +
          ' ' +
          ((await r.json().catch(() => null))?.code ?? 'FAILED'),
      );
    return r;
  }
  const json = async (endpoint, payload) =>
    (await request(endpoint, payload)).json();
  if (mode === '--live' || mode === '--three-live') {
    const authorization_id = key.parse(env.M7_AUTHORIZATION_ID);
    const full_prompt = z.string().min(1).max(32000).parse(env.M7_PROMPT);
    await json(root, {
      type: 'render.submit',
      schema_version: 1,
      project_id,
      task_id,
      revision,
      full_prompt,
      output: { duration_seconds: 4 * total, fps: 24, size_px: [864, 480] },
    });
    const { plan, issues } = await json(path + '/plan', { revision });
    if (issues?.length) throw Error(issues.map((i) => i.code).join(','));
    check(
      plan?.model_profile === 'mh3Cinema' &&
        !plan.issues.length &&
        plan.shots.length === total &&
        plan.shots.every((s) => s.duration_seconds === 4),
      'EXPECTED_' + total + '_4S_H3_SHOTS',
    );
    await json(path + '/generate', {
      revision,
      plan_ref: plan.plan_ref,
      authorization_id,
      max_shots: total,
      resolution: '480P',
      generate_audio: true,
    });
  }
  const deadline = Date.now() + 30 * 60 * 1000;
  const original = await json(path);
  const spec = original.input?.output;
  check(
    original.project_id === project_id &&
      original.revision === 1 &&
      spec?.duration_seconds === 4 * total &&
      spec.fps === 24 &&
      spec.size_px?.join('x') === '864x480',
    'UNEXPECTED_M7_TASK',
  );
  const started = await json(path + '/generations?revision=1');
  check(
    started.shots.length === total &&
      started.shots.every(
        (s) => s.request.duration === 4 && s.request.resolution === '480P',
      ),
    'UNEXPECTED_M7_SHOTS',
  );
  let last;
  polling: while (true) {
    const task = await json(path);
    check(
      task.revision === revision && task.project_id === project_id,
      'TASK_CHANGED',
    );
    if (task.status !== last) console.log(task_id, (last = task.status));
    if (['delivered', 'awaiting_ack'].includes(task.status)) break;
    if (task.status === 'ready_to_compose') {
      const list = await json(path + '/selections?revision=1');
      check(
        list.seq === task.seq && list.shots.length === total,
        'SELECTION_CHANGED',
      );
      for (const { shot_id, selected } of list.shots) {
        const [num, den] = selected.asset.avg_frame_rate.split('/').map(Number);
        const count = Math.round((4 * num) / den);
        const [start, end] = selected.source_range;
        check(
          Number.isSafeInteger(count) &&
            count > 0 &&
            Math.round((count * 24 * den) / num) === 96,
          'UNSUPPORTED_SOURCE_RATE',
        );
        if (end - start !== count) {
          check(
            start === 0 && end === selected.asset.nb_read_frames && end > count,
            'SOURCE_TOO_SHORT_OR_EDITED',
          );
          await json(path + '/shots/' + key.parse(shot_id) + '/select', {
            revision,
            seq: list.seq,
            attempt_id: selected.attempt_id,
            source_range: [0, count],
          });
          continue polling;
        }
      }
      await json(path + '/compose', {
        revision,
        seq: list.seq,
        audio_policy: 'video_only',
      });
      break;
    }
    check(
      task.status === 'generating' && Date.now() < deadline,
      'CHECK_TASK_BEFORE_RETRY',
    );
    const { shots } = await json(path + '/generations?revision=1');
    check(
      shots.length === total &&
        shots.every(
          (s) => !['unknown', 'failed', 'cancelled'].includes(s.status),
        ),
      'CHECK_EXISTING_GENERATION',
    );
    await wait(3000);
  }
  const result = await json(path + '/delivery?revision=1');
  const delivery_id = z.uuid().parse(result.delivery_id);
  const prefix = path + '/deliveries/' + delivery_id;
  check(
    result.project_id === project_id &&
      result.task_id === task_id &&
      result.revision === revision &&
      result.video_ref === prefix + '/video?revision=1' &&
      result.manifest_ref === prefix + '/manifest?revision=1',
    'RESULT_MISMATCH',
  );
  const manifest = await json(result.manifest_ref);
  const { shots } = await json(path + '/generations?revision=1');
  check(
    manifest.delivery_id === delivery_id &&
      manifest.task_id === task_id &&
      manifest.project_id === project_id &&
      manifest.revision === revision &&
      manifest.shots.length === total &&
      manifest.audio_policy === 'video_only' &&
      shots.length === total &&
      shots.every(
        (attempt, i) =>
          attempt.status === 'succeeded' &&
          manifest.shots[i].range.join(',') ===
            [96 * i, 96 * (i + 1)].join(',') &&
          manifest.shots[i].source.attempt_id === attempt.attempt_id &&
          manifest.shots[i].source.asset === attempt.asset.sha256 &&
          manifest.shots[i].prompt === attempt.request.content[0].text,
      ),
    'MANIFEST_MISMATCH',
  );
  const dir = join(env.M7_OUTPUT_DIR ?? '.data/m7-results', delivery_id);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'film.mp4');
  const bytes = Buffer.from(
    await (await request(result.video_ref)).arrayBuffer(),
  );
  check(
    bytes.length === manifest.video.bytes &&
      sha(bytes) === manifest.video.sha256,
    'DOWNLOAD_MISMATCH',
  );
  await writeFile(file, bytes);
  check(sha(await readFile(file)) === manifest.video.sha256, 'FILE_MISMATCH');
  const { stdout, stderr } = await promisify(execFile)(
    probe.path,
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
      '-count_frames',
      '-show_entries',
      'stream=codec_type,codec_name,width,height,avg_frame_rate,nb_read_frames:format=duration',
      '-of',
      'json',
      file,
    ],
    { timeout: 30000, windowsHide: true },
  );
  const info = JSON.parse(stdout);
  const [video] = info.streams;
  check(
    !stderr &&
      info.streams.length === 1 &&
      video.codec_name === 'h264' &&
      video.width === 864 &&
      video.height === 480 &&
      video.avg_frame_rate === '24/1' &&
      Number(video.nb_read_frames) === 96 * total &&
      Math.abs(Number(info.format.duration) - 4 * total) < 0.002,
    'FILM_MISMATCH',
  );
  const save = (name, value) =>
    writeFile(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n');
  await save('manifest', manifest);
  await save('result', result);
  await save('verification', {
    ...(total === 1
      ? { external_id: shots[0].external_id, attempt_id: shots[0].attempt_id }
      : {}),
    attempts: shots.map(({ external_id, attempt_id }) => ({
      external_id,
      attempt_id,
    })),
    sha256: manifest.video.sha256,
    info,
  });
  const receipt = {
    type: 'render.ack',
    schema_version: 1,
    project_id,
    task_id,
    revision,
    delivery_id,
  };
  const ack = await json(path + '/ack', receipt);
  const final = await json(path);
  check(
    ack.delivery_id === delivery_id &&
      final.delivery_id === delivery_id &&
      final.status === 'delivered',
    'ACK_MISMATCH',
  );
  await save('receipt', { receipt, ack });
  console.log(
    JSON.stringify({
      task_id,
      delivery_id,
      status: final.status,
      file,
      sha256: manifest.video.sha256,
    }),
  );
}
main().catch((e) => {
  console.error(
    e instanceof z.ZodError
      ? 'Invalid M7 configuration or delivery ID'
      : e.message,
  );
  process.exitCode = 1;
});
