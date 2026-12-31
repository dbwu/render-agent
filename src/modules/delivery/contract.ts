import { z } from 'zod';
import { id, positiveInt } from '../task/input.js';
import type { compose } from '../composer/compose.js';
export const receipt = z.strictObject({
  type: z.literal('render.ack'),
  schema_version: z.literal(1),
  project_id: id,
  task_id: id,
  revision: positiveInt,
  delivery_id: z.uuid(),
});
export type Receipt = z.output<typeof receipt>;
export type Film = Awaited<ReturnType<typeof compose>>;
export type Identity = Omit<Receipt, 'type'>;
export type Result = Identity & {
  type: 'render.result';
  full_prompt: string;
  output: Film['output'];
  video_ref: string;
  manifest_ref: string;
};
export type Stored = {
  source_seq: number;
  result: Result;
  manifest: Film & Identity & { full_prompt: string };
};
