import { resolve, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { registerChat, type ChatConfig } from './modelgw.js';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';

export interface PiConfig {
  gateway?: ChatConfig;
  modelsPath?: string;
  provider?: string;
  model?: string;
}

export async function openSession(
  config: PiConfig = {},
  systemPrompt = '你是渲染规划助手。只处理当前任务的输入，不执行外部操作。',
) {
  const cwd = resolve('.data/pi-isolated');
  await mkdir(cwd, { recursive: true });
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false, provider: { maxRetries: 0, timeoutMs: 60000 } },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt,
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, 'auth.json'),
    modelsStorePath: join(cwd, 'models-cache'),
    modelsPath: config.modelsPath ?? null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  if (config.provider === 'modelgw' && config.model && config.gateway)
    registerChat(modelRuntime, config.model, config.gateway);
  const model =
    config.provider && config.model
      ? modelRuntime.getModel(config.provider, config.model)
      : undefined;
  if ((config.model || config.provider) && !model)
    throw new Error('Unknown Pi model configuration');
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model,
    thinkingLevel: 'off',
    sessionManager: SessionManager.inMemory(cwd),
    tools: [],
    noTools: 'all',
  });
  if (session.getActiveToolNames().length) {
    session.dispose();
    throw new Error('Unexpected Pi tools');
  }
  return session;
}
