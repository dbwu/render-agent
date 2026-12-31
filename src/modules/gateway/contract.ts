import { z } from 'zod';
import { Problem } from '../task/input.js';
import type { RenderPlan } from '../planner/plan.js';

export const resolution = z.enum(['480P', '768P', '1080P', '2K']);
export const externalId = z.string().regex(/^task_[0-9a-f]{32}$/);
export const observation = z.object({
  task_id: externalId,
  status: z.enum(['queued', 'running', 'failed', 'cancelled', 'succeeded']),
  progress: z.number().min(0).max(1).nullish(),
  queue_position: z.int().nullish(),
  content: z.object({ url: z.string() }).nullish(),
  duration: z.number().nullish(),
  ratio: z.string().nullish(),
});

export function h3(
  shot: RenderPlan['shots'][number],
  quality: z.output<typeof resolution>,
) {
  const req = shot.action === 'generate' ? shot.request : undefined;
  if (
    shot.action !== 'generate' ||
    !req ||
    req.model_profile !== 'mh3Cinema' ||
    !req.prompt.trim() ||
    !req.size_px ||
    !req.duration_seconds ||
    !Number.isInteger(req.duration_seconds) ||
    req.duration_seconds < 4 ||
    req.duration_seconds > 15
  )
    throw new Problem(409, 'INVALID_H3_PLAN');
  const [width, height] = req.size_px;
  const ratio =
    ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].find((r) => {
      const [x, y] = r.split(':').map(Number);
      return width * Number(y) === height * Number(x);
    }) ??
    (width === 864 && height === 480
      ? '16:9'
      : height === 864 && width === 480
        ? '9:16'
        : null);
  if (!ratio) throw new Problem(409, 'UNSUPPORTED_RATIO');
  return {
    model: 'mh3Cinema',
    content: [{ type: 'text', text: req.prompt }],
    resolution: quality,
    duration: req.duration_seconds,
    ratio,
    generate_audio: true,
  };
}
export type H3Request = ReturnType<typeof h3>;
export type Observation = z.output<typeof observation>;
export interface Gateway {
  origin: string;
  submit(
    requestId: string,
    body: H3Request,
  ): Promise<{ task_id: string; diagnostic?: string }>;
  query(taskId: string): Promise<Observation>;
  cancel(taskId: string): Promise<'cancelled' | 'deleted'>;
}
