import { buildApp } from './app.js';
import { connect } from './infrastructure/database.js';
import { frameConfig } from './infrastructure/frameflow.js';
import { openSession } from './agent/runtime.js';
import { id } from './modules/task/input.js';
import { z } from 'zod';

import { piInference } from './agent/planning.js';
import { chatConfig } from './agent/modelgw.js';
import { generationConfig } from './infrastructure/modelgw.js';
const env = process.env;
const port = z.coerce
  .number()
  .int()
  .min(1)
  .max(65535)
  .parse(env.PORT ?? 8080);
const project = id.parse(env.RENDER_PROJECT ?? 'CAR');
const generation = generationConfig(env);
const frame = frameConfig(env);
const config = {
  gateway: env.PI_PROVIDER === 'modelgw' ? chatConfig(env) : undefined,
  modelsPath: env.PI_MODELS_PATH,
  provider: env.PI_PROVIDER,
  model: env.PI_MODEL,
};
const session = await openSession(config);
session.dispose();
const db = await connect(env.DATABASE_URL, env.RENDER_DATA_DIR);
const app = buildApp(db, project, true, true, {
  generation,
  frame,
  infer: config.provider && config.model ? piInference(config) : undefined,
  profile: z
    .enum(['TEXT@1', 'mh3Cinema'])
    .default(generation ? 'mh3Cinema' : 'TEXT@1')
    .parse(env.RENDER_MODEL_PROFILE),
});
try {
  await db.query(
    'SELECT render_snapshot.plan,render_job.prepared FROM render_task,render_snapshot,render_job,render_generation,render_delivery LIMIT 0',
  );
  await app.listen({ host: env.HOST ?? '127.0.0.1', port });
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.once(signal, () => void app.close());
} catch (err) {
  await app.close();
  throw err;
}
