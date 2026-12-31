import { createRequire } from 'node:module';
import { z } from 'zod';
import { id, Problem } from '../modules/task/input.js';

export interface ObjectStore {
  read(key: string, limit: number): Promise<Buffer | null>;
  create(key: string, bytes: Buffer, mime: string): Promise<void>;
}
export interface FrameConfig {
  token: string;
  bucket: string;
  version: string;
  store: ObjectStore;
  pollMs?: number;
}

export function frameConfig(env: NodeJS.ProcessEnv): FrameConfig | undefined {
  if (env.FRAMEFLOW_ENABLED !== 'true') return;
  const bucket = z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/)
    .parse(env.FRAMEFLOW_BUCKET);
  const version = id
    .refine((v) => v.toLowerCase() !== 'latest')
    .parse(env.FRAMEFLOW_VERSION);
  const token = z.string().trim().min(24).parse(env.FRAMEFLOW_TOKEN);
  const endpoint = z
    .string()
    .regex(/^https:\/\/[a-zA-Z0-9.-]+(:\d+)?$/)
    .parse(env.FRAMEFLOW_OBS_ENDPOINT);
  const required = z.string().trim().min(1);
  // The OBS SDK provides a CommonJS signer without TypeScript declarations.
  const Client = createRequire(import.meta.url)('esdk-obs-nodejs');
  const signer = new Client({
    server: endpoint,
    signature: 'obs',
    is_signature_negotiation: false,
    access_key_id: required.parse(env.FRAMEFLOW_OBS_AK),
    secret_access_key: required.parse(env.FRAMEFLOW_OBS_SK),
    security_token: env.FRAMEFLOW_OBS_SECURITY_TOKEN,
  });
  async function request(key: string, body?: Buffer, mime?: string) {
    const method = body ? 'PUT' : 'GET';
    const headers: Record<string, string> = {};
    if (body) {
      headers['Content-Type'] = mime!;
      headers['x-obs-forbid-overwrite'] = 'true';
    }
    const { SignedUrl } = signer.createSignedUrlSync({
      Method: method,
      Bucket: bucket,
      Key: key,
      Expires: 90,
      Headers: { ...headers },
    });
    return fetch(SignedUrl, {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  }
  return {
    bucket,
    version,
    token,
    store: {
      async read(key, limit) {
        const r = await request(key);
        if (r.status !== 200 || !r.body) {
          await r.body?.cancel();
          if (r.status === 404) return null;
          throw Error('OBS read failed');
        }
        const parts: Buffer[] = [];
        let size = 0;
        for await (const chunk of r.body) {
          size += chunk.length;
          if (size > limit) throw new Problem(422, 'OBJECT_TOO_LARGE');
          parts.push(Buffer.from(chunk));
        }
        return Buffer.concat(parts);
      },
      async create(key, bytes, mime) {
        const r = await request(key, bytes, mime);
        await r.body?.cancel();
        if (!r.ok && r.status !== 409 && r.status !== 412)
          throw Error('OBS write failed');
      },
    },
  };
}
