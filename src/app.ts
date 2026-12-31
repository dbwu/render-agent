import Fastify from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { FrameWorker } from './modules/orchestrator/frameflow.js';
import type { FrameConfig } from './infrastructure/frameflow.js';
import { z } from 'zod';
import type { Database } from './infrastructure/database.js';
import { Tasks } from './modules/orchestrator/tasks.js';
import { id, positiveInt, Problem, submission } from './modules/task/input.js';
import { job, queue, lookup } from './adapters/frameflow.js';

import type { Infer } from './agent/planning.js';
import type { GenerationConfig } from './modules/orchestrator/generation.js';
import { generationRoutes } from './adapters/generation-http.js';
export function buildApp(
  db: Database,
  project: string,
  piReady: boolean,
  logger = false,
  options: {
    infer?: Infer;
    profile?: string;
    generation?: GenerationConfig;
    frame?: FrameConfig;
  } = {},
) {
  id.parse(project);
  const app = Fastify({
    logger,
    bodyLimit: 1024 * 1024,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
  });
  const tasks = new Tasks(db);
  const frame = options.frame;
  const reserved = /^ff-[a-f0-9-]{36}$/;
  app.addHook('onRequest', async (req) => {
    const route = req.routeOptions.url;
    if (route === '/health' || route === '/ready') return;
    const token =
      route?.startsWith('/v1/jobs') && frame
        ? frame.token
        : (options.generation?.token ?? frame?.token);
    if (token) {
      const expected = Buffer.from('Bearer ' + token);
      const actual = Buffer.from(req.headers.authorization ?? '');
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw new Problem(401, 'UNAUTHORIZED');
    }
    const task = (req.params as { task_id?: string })?.task_id;
    if (task && reserved.test(task) && !frame)
      throw new Problem(404, 'NOT_FOUND');
    if (req.method === 'POST' && task && reserved.test(task))
      throw new Problem(409, 'FRAMEFLOW_MANAGED');
  });
  const taskKey = z.object({ task_id: id });
  const jobKey = z.object({ job_id: z.uuid() });
  function status(row: Awaited<ReturnType<Tasks['get']>>) {
    const { project_id, task_id, revision } = row.payload;
    return {
      type: 'render.status',
      schema_version: 1,
      project_id,
      task_id,
      revision,
      seq: row.seq,
      status: row.status,
      delivery_id: row.delivery_id ?? undefined,
      issues: row.issues ?? undefined,
      plan_ref: row.plan?.plan_ref,
    };
  }
  app.addHook('onResponse', async (req, res) => {
    req.log.info(
      {
        route: req.routeOptions.url,
        status: res.statusCode,
        elapsed: res.elapsedTime,
      },
      'request completed',
    );
  });
  app.addHook('onClose', async () => db.close());
  if (frame && frame.pollMs !== 0) {
    const worker = new FrameWorker(db, project, frame, options.infer);
    let timer: NodeJS.Timeout;
    app.addHook('onReady', async () => {
      timer = setInterval(
        () =>
          void worker
            .tick()
            .catch(() => app.log.error('FrameFlow worker error')),
        frame.pollMs ?? 1000,
      );
      timer.unref();
    });
    app.addHook('onClose', async () => {
      clearInterval(timer);
      await worker.drain();
    });
  }
  if (options.generation)
    generationRoutes(app, db, project, options.generation);
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof Problem)
      return reply
        .code(err.status)
        .send({ code: err.code, current_revision: err.current_revision });
    if (err instanceof z.ZodError)
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        paths: err.issues.map((i) => i.path),
      });
    const code = (err as { statusCode?: number }).statusCode;
    if (code && code >= 400 && code < 500)
      return reply.code(code).send({ code: 'INVALID_REQUEST' });
    req.log.error({ requestId: req.id }, 'Request failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  });
  app.get('/health', async () => ({ status: 'ok', pi_session: piReady }));
  app.get('/ready', async () => {
    await db.query(
      'SELECT render_snapshot.plan,render_job.prepared FROM render_task,render_snapshot,render_job,render_generation,render_delivery LIMIT 0',
    );
    return { status: 'ready' };
  });
  app.post('/v1/render/tasks', async (req, reply) => {
    const input = submission.parse(req.body);
    if (reserved.test(input.task_id))
      throw new Problem(409, 'FRAMEFLOW_MANAGED');
    if (input.project_id !== project)
      throw new Problem(403, 'PROJECT_MISMATCH');
    const { row, replay } = await tasks.submit(input);
    return reply.code(replay ? 200 : 202).send(status(row));
  });
  app.get('/v1/render/tasks/:task_id', async (req) => {
    const { task_id } = taskKey.parse(req.params);
    const { revision } = z
      .object({ revision: z.coerce.number().pipe(positiveInt).optional() })
      .parse(req.query);
    const row = await tasks.get(project, task_id, revision);
    return { ...status(row), input: row.payload };
  });
  app.post('/v1/render/tasks/:task_id/plan', async (req, reply) => {
    const { task_id } = taskKey.parse(req.params);
    const { revision } = z
      .strictObject({ revision: positiveInt })
      .parse(req.body);
    const row = await tasks.preview(project, task_id, revision, options);
    return reply
      .code(row.status === 'planning' ? 202 : 200)
      .send({ ...status(row), plan: row.plan });
  });
  app.get('/v1/render/tasks/:task_id/plan', async (req) => {
    const { task_id } = taskKey.parse(req.params);
    const { revision } = z
      .object({ revision: z.coerce.number().pipe(positiveInt).optional() })
      .parse(req.query);
    const row = await tasks.get(project, task_id, revision);
    return { ...status(row), plan: row.plan };
  });
  app.post('/v1/render/tasks/:task_id/cancel', async (req) => {
    const { task_id } = taskKey.parse(req.params);
    const { revision } = z
      .strictObject({ revision: positiveInt })
      .parse(req.body);
    return status(await tasks.cancel(project, task_id, revision));
  });
  app.post('/v1/jobs', async (req, reply) => {
    const { value, replay } = await queue(
      db,
      project,
      job.parse(req.body),
      frame,
    );
    return reply.code(replay ? 200 : 202).send(value);
  });
  app.get('/v1/jobs/:job_id', async (req) =>
    lookup(db, project, jobKey.parse(req.params).job_id, false, frame),
  );
  app.post('/v1/jobs/:job_id/cancel', async (req) =>
    lookup(db, project, jobKey.parse(req.params).job_id, true, frame),
  );
  return app;
}
