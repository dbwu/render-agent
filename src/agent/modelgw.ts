import { randomUUID } from 'node:crypto';
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type AssistantMessage,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { gatewayHeaders, originOf } from '../adapters/modelgw.js';
export type ChatConfig = {
  origin: string;
  auth?: { appid: string; secret: string };
};
export function chatConfig(env: NodeJS.ProcessEnv): ChatConfig {
  const secret = env.MODELGW_NSP_SECRET;
  if (!secret && env.MODELGW_AUTH !== 'none')
    throw Error('ModelGW authentication required');
  const required = z.string().trim().min(1);
  return {
    origin: originOf(required.parse(env.MODELGW_BASE_URL)),
    auth: secret
      ? { secret, appid: required.parse(env.MODELGW_NSP_APPID) }
      : undefined,
  };
}
export function registerChat(
  runtime: ModelRuntime,
  id: string,
  config: ChatConfig,
) {
  const url = new URL('/modelgw/v1/chat/completions', originOf(config.origin));
  runtime.registerProvider('modelgw', {
    api: 'modelgw-chat',
    baseUrl: url.origin,
    apiKey: 'managed-by-modelgw',
    models: [
      {
        id,
        name: id,
        contextWindow: 65536,
        maxTokens: 8192,
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: id,
        timestamp: Date.now(),
        content: [],
        stopReason: 'stop',
        usage: {
          input: 0,
          output: 0,
          totalTokens: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      void (async () => {
        const last = context.messages.at(-1);
        if (last?.role !== 'user') throw Error();
        const content =
          typeof last.content === 'string'
            ? last.content
            : last.content
                .map((p) => (p.type === 'text' ? p.text : ''))
                .join('');
        const body = {
          model: id,
          stream: false,
          max_tokens: 8192,
          messages: [
            {
              role: 'system',
              content: getCurrentSystemPrompt(context.messages),
            },
            { role: 'user', content },
          ],
          ...(id === 'qwen4-35b-a3b' ? { reasoning_effort: 'none' } : {}),
        };
        const payload = (await options?.onPayload?.(body, model)) ?? body;
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            ...gatewayHeaders(url.pathname, randomUUID(), config.auth),
            'Content-Type': 'application/json',
          },
          signal: options?.signal,
          redirect: 'error',
          body: JSON.stringify(payload),
        });
        await options?.onResponse?.(
          { status: res.status, headers: Object.fromEntries(res.headers) },
          model,
        );
        if (!res.ok) {
          await res.body?.cancel();
          throw Error('HTTP_' + res.status);
        }
        const data = z
          .object({
            choices: z
              .array(
                z.object({
                  finish_reason: z.literal('stop').nullish(),
                  message: z.object({
                    role: z.literal('assistant'),
                    content: z.string().min(1),
                  }),
                }),
              )
              .min(1),
          })
          .parse(await res.json());
        const text = data.choices[0]!.message.content;
        stream.push({ type: 'start', partial: message });
        message.content.push({ type: 'text', text: '' });
        stream.push({ type: 'text_start', contentIndex: 0, partial: message });
        message.content[0] = { type: 'text', text };
        stream.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: text,
          partial: message,
        });
        stream.push({
          type: 'text_end',
          contentIndex: 0,
          content: text,
          partial: message,
        });
        stream.push({ type: 'done', reason: 'stop', message });
      })()
        .catch((e) => {
          message.stopReason = 'error';
          message.errorMessage =
            e instanceof Error && /^HTTP_\d+$/.test(e.message)
              ? e.message
              : 'MODEL_RESPONSE_FAILED';
          stream.push({ type: 'error', reason: 'error', error: message });
        })
        .finally(() => stream.end());
      return stream;
    },
  });
}
