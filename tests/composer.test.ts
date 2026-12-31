import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { compose } from '../src/modules/composer/compose.js';
import { Videos } from '../src/modules/assets/video.js';

test('M6: frame-accurate reversed cuts, fixed duration and frame-rate conversion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'render-cut-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const videos = new Videos(dir, ['https://example.invalid']);
  const file = join(dir, 'colors.mp4');
  const run = promisify(execFile);
  await run(ffmpeg.path, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=64x64:r=24:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=64x64:r=24:d=1',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0',
    '-c:v',
    'libx264',
    file,
  ]);
  const sha256 = createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
  await rename(file, join(dir, sha256 + '.mp4'));
  const list: Parameters<typeof compose>[1] = {
    plan_ref: 'cut@1',
    revision: 1,
    status: 'ready_to_compose',
    seq: 5,
    shots: (
      [
        [24, 36],
        [12, 24],
      ] as [number, number][]
    ).map((source_range, i) => ({
      shot_id: String(i),
      planned_range: [12 * i, 12 * i + 12],
      selected: {
        attempt_id: String(i),
        attempt_no: 1,
        asset: { sha256 },
        source_range,
        prompt: 'colors',
        model_config: {
          model: 'mh3Cinema',
          resolution: '480P',
          ratio: '1:1',
          duration: 4,
          generate_audio: true,
        },
      },
    })),
  };
  await assert.rejects(compose(videos, list, 24, [64, 64], 2), {
    code: 'DURATION_MISMATCH',
  });
  await assert.rejects(compose(videos, list, 24, [63, 63]), {
    code: 'UNSUPPORTED_OUTPUT',
  });
  for (const fps of [24, 30]) {
    const film = await compose(videos, list, fps, [64, 64], 1);
    const { stdout } = await run(
      ffmpeg.path,
      [
        '-v',
        'error',
        '-i',
        await videos.verifiedPath(film.video.sha256),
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
    assert.equal(stdout.length, 3 * fps);
    for (let i = 0; i < fps; i++) {
      const blue = i < fps / 2;
      assert.ok(
        stdout[3 * i + (blue ? 2 : 0)]! > 200,
        'unexpected colour at frame ' + i,
      );
    }
  }
});
