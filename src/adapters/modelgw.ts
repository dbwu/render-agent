import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  externalId,
  observation,
  type Gateway,
  type H3Request,
} from '../modules/gateway/contract.js';

export class GatewayError extends Error {
  constructor(
    readonly code: string,
    readonly diagnostic?: string,
    readonly rejected = false,
    readonly knownId?: string,
  ) {
    super(code);
  }
}

export function originOf(raw: string) {
  const u = new URL(raw);
  if (
    u.username ||
    u.password ||
    u.pathname !== '/' ||
    u.search ||
    u.hash ||
    (u.protocol !== 'https:' &&
      !(u.protocol === 'http:' && u.hostname === '127.0.0.1'))
  )
    throw Error('Expected HTTPS ModelGW origin');
  return u.origin;
}

export function gatewayHeaders(
  uri: string,
  requestId: string,
  auth?: { appid: string; secret: string },
) {
  const headers: Record<string, string> = { 'X-Request-Id': requestId };
  if (auth) {
    const salt = randomBytes(16).toString('hex'),
      ts = String(Date.now());
    Object.assign(headers, {
      appid: auth.appid,
      salt,
      ts,
      uri,
      nspKey: createHmac('sha256', auth.secret)
        .update([uri, salt, ts].join('|'))
        .digest('base64'),
    });
  }
  return headers;
}
export class ModelGW implements Gateway {
  readonly origin: string;
  constructor(
    base: string,
    private auth?: { appid: string; secret: string },
    private timeout = 210000,
  ) {
    this.origin = originOf(base);
  }
  private async call(
    method: string,
    path: string,
    requestId: string,
    body?: H3Request,
  ) {
    const url = new URL('/modelgw/v1/' + path, this.origin);
    const headers = gatewayHeaders(url.pathname, requestId, this.auth);
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method,
      headers,
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(
        method === 'POST' ? this.timeout : Math.min(30000, this.timeout),
      ),
    });
    const diagnostic = response.headers.get('x-request-id') ?? undefined;
    const data: unknown = await response.json().catch(() => null);
    if (response.status !== 200) {
      const known = z.object({ task_id: externalId }).safeParse(data);
      throw new GatewayError(
        'HTTP_' + response.status,
        diagnostic,
        [400, 401, 403, 404, 405, 422, 429].includes(response.status),
        known.data?.task_id,
      );
    }
    return { data, diagnostic };
  }
  async submit(id: string, body: H3Request) {
    const { data, diagnostic } = await this.call(
      'POST',
      'video_generation',
      id,
      body,
    );
    const receipt = z.object({ task_id: externalId }).safeParse(data);
    if (!receipt.success) throw new GatewayError('INVALID_RECEIPT', diagnostic);
    return { ...receipt.data, diagnostic };
  }
  async query(id: string) {
    const { data } = await this.call(
      'GET',
      'query/video_generation?task_id=' + externalId.parse(id),
      randomUUID(),
    );
    const status = observation.safeParse(data);
    if (!status.success || status.data.task_id !== id)
      throw new GatewayError('INVALID_QUERY');
    return status.data;
  }
  async cancel(id: string) {
    const { data } = await this.call(
      'DELETE',
      'video_generation/' + externalId.parse(id),
      randomUUID(),
    );
    const result = z
      .object({
        task_id: externalId,
        action: z.enum(['cancelled', 'deleted']),
        status: z.string(),
      })
      .safeParse(data);
    if (
      !result.success ||
      result.data.task_id !== id ||
      result.data.action !== result.data.status
    )
      throw new GatewayError('INVALID_CANCEL');
    return result.data.action;
  }
}
