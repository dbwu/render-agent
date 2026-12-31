import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import type { Videos } from '../assets/video.js';
import type { CutList } from './contract.js';
import { Problem } from '../task/input.js';

function rate(value: string) {
  const [num, den] = value.split('/').map(Number);
  return num! / den!;
}

export async function compose(
  videos: Videos,
  list: CutList,
  fps: number,
  size_px: [number, number],
  duration?: number,
) {
  const [w, h] = size_px;
  if (
    !list.shots.length ||
    list.shots.length > 16 ||
    fps > 60 ||
    w % 2 ||
    h % 2 ||
    Math.max(w, h) > 4096 ||
    w * h > 4096 * 2160
  )
    throw new Problem(409, 'UNSUPPORTED_OUTPUT');
  const inputs: string[] = [],
    filters: string[] = [];
  const shots = [];
  let frames = 0;
  for (const { shot_id: id, selected: s } of list.shots) {
    if (!s?.asset || !s.source_range)
      throw new Problem(409, 'INCOMPLETE_SELECTION');
    const asset = s.asset.sha256;
    const path = await videos.verifiedPath(asset);
    const info = await videos.reprobe(asset);
    const [start, end] = s.source_range;
    const sourceFps = rate(info.avg_frame_rate);
    const length = Math.round(((end - start) * fps) / sourceFps);
    if (
      start < 0 ||
      end > info.nb_read_frames ||
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > 60 * fps
    )
      throw new Problem(409, 'INVALID_SEGMENT');
    const i = shots.length;
    inputs.push(
      '-protocol_whitelist',
      'file',
      '-threads',
      '2',
      '-f',
      'mov',
      '-i',
      path,
    );
    // Decode from frame zero. Round each cut independently and bound the last frame.
    filters.push(
      '[' +
        i +
        ':v:0]trim=start_frame=' +
        start +
        ':end_frame=' +
        end +
        ',setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=1,fps=' +
        fps +
        ',trim=end_frame=' +
        length +
        ',scale=' +
        w +
        ':' +
        h +
        ':force_original_aspect_ratio=decrease,pad=' +
        w +
        ':' +
        h +
        ':(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v' +
        i +
        ']',
    );
    shots.push({
      id,
      range: [frames, frames + length],
      source: {
        asset,
        range: s.source_range,
        avg_frame_rate: info.avg_frame_rate,
        attempt_id: s.attempt_id,
        attempt_no: s.attempt_no,
      },
      prompt: s.prompt,
      model_config: s.model_config,
    });
    frames += length;
  }
  if (duration !== undefined && Math.abs(duration * fps - frames) > 1e-6)
    throw new Problem(409, 'DURATION_MISMATCH');
  filters.push(
    shots.map((_, i) => '[v' + i + ']').join('') +
      'concat=n=' +
      shots.length +
      ':v=1:a=0,setpts=N/(' +
      fps +
      '*TB)[out]',
  );
  const video = await videos.exportFilm(
    async (file) => {
      await promisify(execFile)(
        ffmpeg.path,
        [
          '-nostdin',
          '-v',
          'error',
          '-xerror',
          ...inputs,
          '-filter_complex_threads',
          '2',
          '-filter_complex',
          filters.join(';'),
          '-map',
          '[out]',
          '-an',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-threads',
          '2',
          '-r',
          String(fps),
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          file,
        ],
        { timeout: 180000, windowsHide: true },
      );
    },
    (info) => {
      if (
        info.codec_name !== 'h264' ||
        info.width !== w ||
        info.height !== h ||
        rate(info.avg_frame_rate) !== fps ||
        info.nb_read_frames !== frames ||
        Math.abs(info.duration_seconds - frames / fps) > 0.002
      )
        throw new Problem(422, 'OUTPUT_VALIDATION_FAILED');
    },
  );
  return {
    video,
    shots,
    output: { size_px, fps, frames },
    audio_policy: 'video_only',
    plan_ref: list.plan_ref,
    source_seq: list.seq,
  };
}
