import { deliveryRoutes } from './delivery-http.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Problem, id, positiveInt } from '../modules/task/input.js';
import {
  approval,
  Generation,
  type GenerationConfig,
} from '../modules/orchestrator/generation.js';
import type { Database } from '../infrastructure/database.js';
import {
  Selections,
  choose,
  reject,
  regenerate,
} from '../modules/orchestrator/selection.js';

export function generationRoutes(
  app: FastifyInstance,
  db: Database,
  project: string,
  config: GenerationConfig,
) {
  const service = new Generation(db, project, config);
  const key = z.object({ task_id: id });
  const version = z.object({ revision: z.coerce.number().pipe(positiveInt) });
  const path = '/v1/render/tasks/:task_id';
  const selections = new Selections(db, project, config);
  deliveryRoutes(app, path, db, project, selections, config.videos);
  const shotKey = key.extend({ shot_id: id });
  app.get(path + '/selections', async (req) =>
    selections.list(
      key.parse(req.params).task_id,
      version.parse(req.query).revision,
    ),
  );
  for (const op of ['select', 'reject', 'regenerate'] as const) {
    app.post(path + '/shots/:shot_id/' + op, async (req, reply) => {
      const { task_id, shot_id } = shotKey.parse(req.params);
      const result = await selections.change(
        task_id,
        shot_id,
        op === 'select'
          ? { op, data: choose.parse(req.body) }
          : op === 'reject'
            ? { op, data: reject.parse(req.body) }
            : { op, data: regenerate.parse(req.body) },
      );
      return reply
        .code(op === 'regenerate' && !result.replay ? 202 : 200)
        .send(result);
    });
  }
  app.post(path + '/generate', async (req, reply) => {
    const { task_id } = key.parse(req.params);
    const shots = await service.start(task_id, approval.parse(req.body));
    return reply.code(202).send({ shots });
  });
  app.get(path + '/generations', async (req) => {
    const { task_id } = key.parse(req.params);
    const shots = await service.list(
      task_id,
      version.parse(req.query).revision,
    );
    if (!shots.length) throw new Problem(404, 'NOT_FOUND');
    return { shots };
  });
  app.get(path + '/shots/:shot_id/video', async (req, reply) => {
    const { task_id, shot_id } = shotKey.parse(req.params);
    const { revision, attempt_id } = version
      .extend({ attempt_id: z.uuid().optional() })
      .parse(req.query);
    const stream = await service.video(task_id, revision, shot_id, attempt_id);
    return reply
      .header('Cache-Control', 'private, no-store')
      .type('video/mp4')
      .send(stream);
  });
  let timer: NodeJS.Timeout;
  if (config.pollMs !== 0)
    app.addHook('onReady', async () => {
      timer = setInterval(() => {
        void service
          .tick()
          .catch(() => app.log.error('Generation worker error'));
      }, config.pollMs ?? 5000);
      timer.unref();
    });
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await service.drain();
  });
}
