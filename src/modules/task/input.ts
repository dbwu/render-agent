import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/);
export const text = z
  .string()
  .refine((s) => s.trim().length > 0 && !s.includes('\0'));
export const positiveInt = z.int().positive().max(2147483647);
const shot = z.strictObject({
  id: id.optional(),
  prompt: text,
  duration_seconds: z.number().positive().optional(),
});
export const submission = z
  .strictObject({
    type: z.literal('render.submit'),
    schema_version: z.literal(1),
    project_id: id,
    task_id: id,
    revision: positiveInt,
    full_prompt: text.optional(),
    shots: z.array(shot).min(1).optional(),
    output: z
      .strictObject({
        duration_seconds: z.number().positive().optional(),
        fps: positiveInt.optional(),
        size_px: z.tuple([positiveInt, positiveInt]).optional(),
      })
      .optional(),
  })
  .transform((input, ctx) => {
    if (!input.full_prompt && !input.shots)
      ctx.addIssue({ code: 'custom', message: 'Missing prompt' });
    const ids = new Set<string>();
    for (const [i, s] of (input.shots ?? []).entries()) {
      if ((!s.id && input.revision > 1) || (s.id && ids.has(s.id)))
        ctx.addIssue({
          code: 'custom',
          path: ['shots', i, 'id'],
          message: 'Stable unique shot ID required',
        });
      if (s.id) ids.add(s.id);
    }
    let next = 1;
    return {
      ...input,
      shots: input.shots?.map((s) => {
        if (s.id) return s;
        while (ids.has('S' + next)) next++;
        return { ...s, id: 'S' + next++ };
      }),
    };
  });
export type Submission = z.output<typeof submission>;

export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly current_revision?: number,
  ) {
    super(code);
  }
}
