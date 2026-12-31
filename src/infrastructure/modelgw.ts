import { z } from 'zod';
import { ModelGW } from '../adapters/modelgw.js';
import { Videos } from '../modules/assets/video.js';
import type { GenerationConfig } from '../modules/orchestrator/generation.js';

export function generationConfig(
  env: NodeJS.ProcessEnv,
): GenerationConfig | undefined {
  if (env.RENDER_ENABLE_H3 !== 'true') return;
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw Error('Missing ' + key);
    return value;
  };
  const secret = env.MODELGW_NSP_SECRET;
  if (!secret && env.MODELGW_AUTH !== 'none')
    throw Error('NSP secret required');
  return {
    gateway: new ModelGW(
      required('MODELGW_BASE_URL'),
      secret ? { appid: required('MODELGW_NSP_APPID'), secret } : undefined,
    ),
    token: z.string().min(24).parse(required('RENDER_API_TOKEN')),
    maxShots: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .parse(required('RENDER_MAX_SHOTS')),
    videos: new Videos(
      env.RENDER_VIDEO_DIR || '.data/videos',
      required('MODELGW_OBS_ORIGINS')
        .split(',')
        .map((s) => s.trim()),
    ),
  };
}
