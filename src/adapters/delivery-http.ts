import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../infrastructure/database.js';
import type { Videos } from '../modules/assets/video.js';
import type { Selections } from '../modules/orchestrator/selection.js';
import { receipt } from '../modules/delivery/contract.js';
import { Deliveries } from '../modules/delivery/service.js';
import { Problem, id, positiveInt } from '../modules/task/input.js';

const task = z.object({ task_id: id });
const version = z.object({ revision: z.coerce.number().pipe(positiveInt) });
const command = z.strictObject({
  revision: positiveInt,
  seq: positiveInt,
  audio_policy: z.literal('video_only'),
});

export function deliveryRoutes(
  app: FastifyInstance,
  path: string,
  db: Database,
  project: string,
  selections: Selections,
  videos: Videos,
) {
  const service = new Deliveries(db, project, selections, videos);
  app.post(path + '/compose', async (req) => {
    const { revision, seq } = command.parse(req.body);
    return service.publish(task.parse(req.params).task_id, revision, seq);
  });
  app.get(
    path + '/delivery',
    async (req) =>
      (
        await service.current(
          task.parse(req.params).task_id,
          version.parse(req.query).revision,
        )
      ).result,
  );
  for (const kind of ['manifest', 'video']) {
    app.get(path + '/deliveries/:delivery_id/' + kind, async (req, reply) => {
      const { task_id, delivery_id } = task
        .extend({ delivery_id: z.uuid() })
        .parse(req.params);
      const { manifest, result } = await service.current(
        task_id,
        version.parse(req.query).revision,
      );
      if (result.delivery_id !== delivery_id)
        throw new Problem(404, 'DELIVERY_NOT_FOUND');
      reply.header('Cache-Control', 'private, no-store');
      if (kind === 'manifest') return manifest;
      await videos.verifiedPath(manifest.video.sha256);
      return reply
        .type('video/mp4')
        .send(await videos.open(manifest.video.sha256));
    });
  }
  app.post(path + '/ack', async (req) =>
    service.acknowledge(
      task.parse(req.params).task_id,
      receipt.parse(req.body),
    ),
  );
}
