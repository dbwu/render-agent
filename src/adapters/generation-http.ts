import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import { Problem, id, positiveInt } from '../modules/task/input.js';
import {
  approval,
  Generation,
  type GenerationConfig,
} from '../modules/orchestrator/generation.js';
import type { Database } from '../infrastructure/database.js';

export function generationRoutes(
  app: FastifyInstance,
  db: Database,
  project: string,
  config: GenerationConfig,
) {
  const service = new Generation(db, project, config);
  const token = Buffer.from('Bearer ' + config.token);
  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.url === '/health' || req.routeOptions.url === '/ready')
      return;
    const actual = Buffer.from(req.headers.authorization ?? '');
    if (actual.length !== token.length || !timingSafeEqual(actual, token))
      throw new Problem(401, 'UNAUTHORIZED');
  });
  const key = z.object({ task_id: id });
  const version = z.object({ revision: z.coerce.number().pipe(positiveInt) });
  const path = '/v1/render/tasks/:task_id';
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
    const { task_id, shot_id } = key.extend({ shot_id: id }).parse(req.params);
    const stream = await service.video(
      task_id,
      version.parse(req.query).revision,
      shot_id,
    );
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
