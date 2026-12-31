import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FrameConfig } from '../../infrastructure/frameflow.js';
import type { FrameJob } from '../../adapters/frameflow.js';
import { id, positiveInt, Problem, submission, text } from '../task/input.js';

export const sha = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z.object({
  schema_version: z.literal(1),
  run_id: id,
  stage: id,
  version: id,
  attempt: positiveInt,
  input_digest: digest,
  files: z
    .array(
      z.object({
        role: id,
        key: z.string(),
        mime: z.string(),
        sha256: digest,
        order: positiveInt.optional(),
      }),
    )
    .min(1)
    .max(33),
});
const stages = [
  ['writer', 'screenwriter'],
  ['director'],
  ['script-supervisor', 'script_supervisor'],
];
const roles = ['script', 'storyboard', 'continuity'];
export function validatePaths(
  project: string,
  input: FrameJob,
  config: FrameConfig,
) {
  if (input.version !== config.version)
    throw new Problem(409, 'EXECUTOR_VERSION_MISMATCH');
  const base =
    'obs://' +
    config.bucket +
    '/projects/' +
    project +
    '/runs/' +
    input.run_id +
    '/';
  if (
    input.output_prefix !==
    base + input.stage + '/' + input.version + '/attempt-' + input.attempt + '/'
  )
    throw new Problem(403, 'INVALID_OUTPUT_PREFIX');
  if (input.upstream_manifests.length !== 3)
    throw new Problem(400, 'UPSTREAM_COUNT');
  return input.upstream_manifests.map((uri, i) => {
    const [stage, version, attempt, file, ...extra] = uri
      .slice(base.length)
      .split('/');
    if (
      !uri.startsWith(base) ||
      !stages[i]!.includes(stage!) ||
      !id.safeParse(version).success ||
      version!.toLowerCase() === 'latest' ||
      !/^attempt-[1-9]\d*$/.test(attempt ?? '') ||
      file !== 'manifest.json' ||
      extra.length
    )
      throw new Problem(403, 'INVALID_UPSTREAM_PATH');
    return {
      stage,
      version,
      attempt: Number(attempt!.slice(8)),
      key: uri.slice(('obs://' + config.bucket + '/').length),
    };
  });
}
function decode(bytes: Buffer) {
  try {
    return text.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Problem(422, 'INVALID_TEXT');
  }
}
function imageType(data: Buffer) {
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a')
    return 'image/png';
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
}
export async function prepare(
  project: string,
  task: string,
  input: FrameJob,
  config: FrameConfig,
  renew: () => Promise<void>,
) {
  const paths = validatePaths(project, input, config);
  const sources = [];
  const texts: string[] = [];
  let remaining = 64 * 1024 * 1024;
  async function read(key: string, max: number) {
    await renew();
    const bytes = await config.store.read(key, Math.min(max, remaining));
    if (!bytes) throw new Problem(422, 'OBJECT_MISSING');
    remaining -= bytes.length;
    if (bytes.length > max || remaining < 0)
      throw new Problem(422, 'OBJECT_TOO_LARGE');
    return bytes;
  }
  for (const [i, path] of paths.entries()) {
    const raw = await read(path.key, 65536);
    let m;
    try {
      m = manifest.parse(JSON.parse(decode(raw)));
    } catch {
      throw new Problem(422, 'INVALID_MANIFEST');
    }
    if (
      m.run_id !== input.run_id ||
      m.stage !== path.stage ||
      m.version !== path.version ||
      m.attempt !== path.attempt
    )
      throw new Problem(422, 'MANIFEST_MISMATCH');
    const keys = new Set<string>();
    for (const [j, file] of m.files.entries()) {
      const { role, key, mime, order } = file;
      if (
        keys.has(key) ||
        !key.split('/').every((k) => id.safeParse(k).success)
      )
        throw new Problem(422, 'INVALID_FILE_KEY');
      keys.add(key);
      if (
        j === 0
          ? role !== roles[i] ||
            key !== role + '.txt' ||
            mime !== 'text/plain' ||
            order !== undefined
          : i !== 1 ||
            role !== 'frame' ||
            order !== j ||
            !/^frames\/[\w.-]+\.(png|jpe?g|webp)$/.test(key)
      )
        throw new Problem(422, 'INVALID_FILE_ROLE_OR_ORDER');
      const data = await read(
        path.key.slice(0, -'manifest.json'.length) + key,
        j ? 8 * 1024 * 1024 : 65536,
      );
      if (sha(data) !== file.sha256)
        throw new Problem(422, 'CHECKSUM_MISMATCH');
      if (j === 0) texts.push(decode(data));
      else if (imageType(data) !== mime)
        throw new Problem(422, 'INVALID_FRAME');
    }
    sources.push({
      uri: input.upstream_manifests[i],
      sha256: sha(raw),
      files: m.files,
    });
  }
  const [script, board, continuity] = texts as [string, string, string];
  // FrameFlow demo storyboards use 00–02s. Explicit continuity cuts take precedence.
  const marker =
    /(?:第[一二三四五六七八九十百\d]+(?:个)?镜(?:头)?|镜头\s*[一二三四五六七八九十\d]+)/;
  const timed = /^\s*(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)s\s+(.+)$/i;
  const cuts =
    marker.test(continuity) ||
    continuity.split(/\r?\n/).some((line) => timed.test(line))
      ? continuity
      : board;
  const common = [input.prompt, script, cuts === board ? continuity : board];
  const lines = cuts.trim().split(/\r?\n/);
  let end = 0;
  const shots = [];
  const notes = [];
  for (const line of lines) {
    const match = line.match(timed);
    if (!match) {
      notes.push(line);
      continue;
    }
    if (Number(match[1]) !== end || Number(match[2]) <= end)
      throw new Problem(422, 'TIMING_CONFLICT');
    shots.push({ prompt: match[3]!, duration_seconds: Number(match[2]) - end });
    end = Number(match[2]);
  }
  if (shots.length) common.push(...notes);
  else common.push(cuts);
  const payload = submission.parse({
    type: 'render.submit',
    schema_version: 1,
    project_id: project,
    task_id: task,
    revision: 1,
    full_prompt: common.join('\n'),
    shots: shots.length ? shots : undefined,
    output: { fps: 24, size_px: [1920, 1080] },
  });
  const input_digest = sha(
    JSON.stringify([
      input.prompt,
      input.version,
      sources.map((s) => s.sha256),
      'TEXT@1',
      24,
      1920,
      1080,
    ]),
  );
  return { payload, sources, input_digest };
}
