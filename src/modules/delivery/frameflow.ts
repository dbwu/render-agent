import type { FrameJob } from '../../adapters/frameflow.js';
import type { FrameConfig } from '../../infrastructure/frameflow.js';
import { sha } from '../assets/frameflow.js';
import type { RenderPlan } from '../planner/plan.js';
import { Problem } from '../task/input.js';

export async function publishPrompt(
  config: FrameConfig,
  input: FrameJob,
  input_digest: string,
  plan: RenderPlan,
  renew: () => Promise<void>,
) {
  const prompt = Buffer.from(
    plan.shots
      .map((s) => s.id + ' [' + s.duration_seconds + 's] ' + s.prompt)
      .join('\n\n') + '\n',
  );
  const manifest = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      run_id: input.run_id,
      stage: input.stage,
      version: input.version,
      attempt: input.attempt,
      input_digest: input_digest,
      files: [
        {
          role: 'prompt',
          key: 'prompt.txt',
          mime: 'text/plain',
          sha256: sha(prompt),
        },
      ],
    }),
  );
  for (const [file, data, mime] of [
    ['prompt.txt', prompt, 'text/plain'],
    ['manifest.json', manifest, 'application/json'],
  ] as const) {
    const path =
      input.output_prefix.slice(('obs://' + config.bucket + '/').length) + file;
    await renew();
    let bytes = await config.store.read(path, data.length);
    if (!bytes) {
      await renew();
      await config.store.create(path, data, mime);
      bytes = await config.store.read(path, data.length);
    }
    if (!bytes) throw Error('Upload not visible');
    if (!bytes.equals(data)) throw new Problem(409, 'OUTPUT_CONFLICT');
  }
}
