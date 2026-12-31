import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import probe from '@ffprobe-installer/ffprobe';
import { z } from 'zod';
import { Problem } from '../task/input.js';
import { originOf } from '../../adapters/modelgw.js';

const metadata = z.object({
  format: z.object({
    format_name: z.string().regex(/mp4/),
    duration: z.coerce.number().positive(),
  }),
  streams: z
    .array(
      z.object({
        width: z.int().positive(),
        height: z.int().positive(),
        avg_frame_rate: z.string(),
        codec_name: z.string(),
        nb_read_packets: z.coerce.number().positive(),
        nb_read_frames: z.coerce.number().int().positive(),
      }),
    )
    .min(1),
});
export class Videos {
  private origins: Set<string>;
  constructor(
    private dir: string,
    allowed: string[],
    private limit = 256 * 1024 * 1024,
  ) {
    this.origins = new Set(allowed.map(originOf));
    if (!this.origins.size) throw Error('Configure OBS origins');
  }
  private path(hash: string) {
    return join(
      this.dir,
      z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(hash) + '.mp4',
    );
  }
  async save(raw: string) {
    const url = new URL(raw);
    if (
      !this.origins.has(url.origin) ||
      url.username ||
      url.password ||
      !['https:', 'http:'].includes(url.protocol)
    )
      throw new Error('Invalid download origin');
    await mkdir(this.dir, { recursive: true });
    const temp = join(this.dir, randomUUID() + '.part');
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(120000),
      });
      if (
        response.status !== 200 ||
        !response.body ||
        Number(response.headers.get('content-length')) > this.limit
      ) {
        await response.body?.cancel();
        throw Error('Download rejected');
      }
      const limit = this.limit;
      await pipeline(
        response.body,
        async function* (source) {
          for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > limit) throw Error('Download too large');
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(temp, { flags: 'wx' }),
      );
      const info = await this.inspect(temp);
      const sha256 = hash.digest('hex');
      await rename(temp, this.path(sha256));
      return {
        sha256,
        bytes,
        ...info,
      };
    } finally {
      await rm(temp, { force: true });
    }
  }
  private async digest(file: string) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  }
  async verifiedPath(hash: string) {
    const file = this.path(hash);
    if ((await this.digest(file).catch(() => null)) !== hash)
      throw new Problem(409, 'ASSET_INTEGRITY_FAILED');
    return file;
  }
  async exportFilm(
    render: (file: string) => Promise<void>,
    validate: (info: Awaited<ReturnType<Videos['reprobe']>>) => void,
  ) {
    const file = join(this.dir, randomUUID() + '.part');
    try {
      await render(file);
      const info = await this.inspect(file);
      validate(info);
      const sha256 = await this.digest(file);
      const { size: bytes } = await stat(file);
      await rename(file, this.path(sha256));
      return { sha256, bytes, ...info };
    } finally {
      await rm(file, { force: true });
    }
  }
  async reprobe(hash: string) {
    return this.inspect(this.path(hash));
  }
  private async inspect(temp: string) {
    const { stdout, stderr } = await promisify(execFile)(
      probe.path,
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-f',
        'mov',
        '-select_streams',
        'v:0',
        '-count_packets',
        '-count_frames',
        '-show_entries',
        'format=format_name,duration:stream=width,height,codec_name,avg_frame_rate,nb_read_packets,nb_read_frames',
        '-of',
        'json',
        temp,
      ],
      { timeout: 30000, windowsHide: true },
    );
    if (stderr.trim()) throw Error('Video decode error');
    const info = metadata.parse(JSON.parse(stdout));
    return {
      duration_seconds: info.format.duration,
      ...info.streams[0]!,
    };
  }
  async open(hash: string) {
    const file = this.path(hash);
    if (!(await stat(file).catch(() => null))?.isFile())
      throw new Problem(404, 'ASSET_MISSING');
    return createReadStream(file);
  }
}
