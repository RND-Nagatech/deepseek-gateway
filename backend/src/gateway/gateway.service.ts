import { Injectable } from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ClientsService } from '../clients/clients.service';
import { MINIMUM_BALANCE_MICROS_IDR } from '../clients/balance';
import { DEFAULT_PRICE_PER_MILLION_IDR } from '../common/schemas';
import { findUsageInPayload } from '../pricing/token-usage';
import { UsageService } from '../usage/usage.service';
import type { UsageFailureDetails } from '../usage/usage.service';
import { SseUsageSniffer } from './sse-usage-sniffer';

const REQUEST_HOP_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding',
  'expect', 'x-admin-token', 'origin', 'referer', 'cookie', 'proxy-authorization',
]);
const RESPONSE_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade',
]);
const MAX_PAYLOAD_SNAPSHOT_TEXT = 32 * 1024;
const MAX_PAYLOAD_SNAPSHOT_NODES = 256;
const MAX_PAYLOAD_SNAPSHOT_DEPTH = 12;
const MAX_PAYLOAD_STRING_LENGTH = 4096;

interface PayloadSnapshotState {
  remainingText: number;
  visitedNodes: number;
  truncated: boolean;
  mediaCount: number;
  mediaBytes: number;
}

function headerString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(', ') : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function retainPayloadText(value: string, state: PayloadSnapshotState): string {
  const retainedLength = Math.min(value.length, state.remainingText);
  state.remainingText -= retainedLength;
  if (retainedLength < value.length) {
    state.truncated = true;
    return `${value.slice(0, retainedLength)}…[truncated ${value.length - retainedLength} chars]`;
  }
  return value;
}

function redactUrlQueries(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>]+/gi, (rawUrl) => {
    const queryIndex = rawUrl.indexOf('?');
    if (queryIndex < 0) return rawUrl;
    const fragmentIndex = rawUrl.indexOf('#', queryIndex);
    return `${rawUrl.slice(0, queryIndex)}?[query redacted]${fragmentIndex >= 0 ? '#[redacted]' : ''}`;
  });
}

function snapshotPayloadValue(
  value: unknown,
  key: string,
  state: PayloadSnapshotState,
  depth = 0,
): unknown {
  if (state.visitedNodes >= MAX_PAYLOAD_SNAPSHOT_NODES || depth > MAX_PAYLOAD_SNAPSHOT_DEPTH) {
    state.truncated = true;
    return '[payload snapshot truncated]';
  }
  state.visitedNodes += 1;

  if (value instanceof Uint8Array) {
    const byteLength = value.byteLength;
    state.mediaCount += 1;
    state.mediaBytes += byteLength;
    state.truncated = true;
    return retainPayloadText(`[binary payload omitted; ${byteLength} bytes]`, state);
  }

  if (/(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)/i.test(key)) {
    state.truncated = true;
    return '[redacted]';
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const commaIndex = value.startsWith('data:') ? value.indexOf(',') : -1;
    if (commaIndex > 0) {
      const header = value.slice(0, Math.min(commaIndex, 256));
      const mediaType = /^data:(image|audio|video)\/([^;,]+)/i.exec(header);
      if (mediaType) {
        const isBase64 = /;base64(?:;|$)/i.test(header);
        const encodedLength = Math.max(0, value.length - commaIndex - 1);
        const padding = isBase64 ? (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0) : 0;
        const estimatedBytes = isBase64
          ? Math.max(0, Math.floor(encodedLength * 3 / 4) - padding)
          : encodedLength;
        state.mediaCount += 1;
        state.mediaBytes += estimatedBytes;
        state.truncated = true;
        return retainPayloadText(`[${mediaType[1]}/${mediaType[2]} data omitted; approximately ${estimatedBytes} bytes]`, state);
      }
    }

    if (/(?:image|audio|video|base64|binary|^data$)/i.test(key) && value.length > MAX_PAYLOAD_STRING_LENGTH) {
      const prefix = value.slice(0, 128);
      const looksBase64 = /^[A-Za-z0-9+/_=-]+$/.test(prefix);
      const estimatedBytes = looksBase64 ? Math.floor(value.length * 3 / 4) : value.length;
      state.mediaCount += 1;
      state.mediaBytes += estimatedBytes;
      state.truncated = true;
      return retainPayloadText(`[large ${key} value omitted; ${value.length} chars, approximately ${estimatedBytes} bytes]`, state);
    }

    const safeText = redactUrlQueries(value);
    const boundedText = safeText.length > MAX_PAYLOAD_STRING_LENGTH
      ? `${safeText.slice(0, MAX_PAYLOAD_STRING_LENGTH)}…[truncated ${safeText.length - MAX_PAYLOAD_STRING_LENGTH} chars]`
      : safeText;
    if (boundedText.length < safeText.length) state.truncated = true;
    return retainPayloadText(boundedText, state);
  }
  if (Array.isArray(value)) {
    const entries = value.slice(0, 64).map((entry) => snapshotPayloadValue(entry, key, state, depth + 1));
    if (entries.length < value.length) {
      state.truncated = true;
      entries.push(`[${value.length - entries.length} more entries omitted]`);
    }
    return entries;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).slice(0, 64);
    const snapshot: Record<string, unknown> = {};
    for (const [childKey, childValue] of entries) {
      snapshot[childKey.slice(0, 128)] = snapshotPayloadValue(childValue, childKey, state, depth + 1);
    }
    if (entries.length < Object.keys(value).length) {
      state.truncated = true;
      snapshot._omittedFields = Object.keys(value).length - entries.length;
    }
    return snapshot;
  }
  return `[${typeof value} omitted]`;
}

function captureRequestPayload(body: unknown, contentLength: string | undefined): Record<string, unknown> {
  const state: PayloadSnapshotState = {
    remainingText: MAX_PAYLOAD_SNAPSHOT_TEXT,
    visitedNodes: 0,
    truncated: false,
    mediaCount: 0,
    mediaBytes: 0,
  };
  const parsedContentLength = contentLength === undefined ? NaN : Number(contentLength);
  const bodyBytes = Number.isSafeInteger(parsedContentLength) && parsedContentLength >= 0
    ? parsedContentLength
    : null;
  return {
    body: body === undefined ? null : snapshotPayloadValue(body, '', state),
    bodyBytes,
    truncated: state.truncated,
    mediaCount: state.mediaCount,
    estimatedMediaBytes: state.mediaBytes,
  };
}

function sanitizeFailureMessage(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted API key]')
    .replace(/([?&](?:token|key|secret|signature)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s)]+/gi, redactUrlQueries)
    .slice(0, 1000);
}

function describeGatewayFailure(error: unknown, phase: string): UsageFailureDetails {
  const errorRecord = isRecord(error) ? error : null;
  const cause = isRecord(errorRecord?.cause) ? errorRecord.cause : null;
  const type = error instanceof Error ? error.name : 'UnknownError';
  const codeValue = cause?.code ?? errorRecord?.code;
  const code = type === 'TimeoutError'
    ? 'UPSTREAM_TIMEOUT'
    : typeof codeValue === 'string' || typeof codeValue === 'number'
      ? String(codeValue).slice(0, 100)
      : null;
  const outerMessage = error instanceof Error ? error.message : String(error);
  const causeMessage = typeof cause?.message === 'string' && cause.message !== outerMessage ? cause.message : null;
  const message = type === 'TimeoutError'
    ? 'Request to DeepSeek exceeded the gateway timeout of 180 seconds.'
    : [outerMessage, causeMessage ? `cause: ${causeMessage}` : null].filter(Boolean).join('; ');
  return { phase, type: type.slice(0, 100), code, message: sanitizeFailureMessage(message) };
}

function describeUpstreamFailure(statusCode: number, statusText: string, payload: unknown): UsageFailureDetails {
  const root = isRecord(payload) ? payload : null;
  const error = isRecord(root?.error) ? root.error : null;
  const candidates = [
    error?.message,
    error?.detail,
    typeof root?.error === 'string' ? root.error : null,
    root?.message,
    root?.detail,
  ];
  const providerMessage = candidates.find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
  const message = providerMessage ?? `DeepSeek returned HTTP ${statusCode}${statusText ? ` ${statusText}` : ''}.`;
  return {
    phase: 'deepseek_response',
    type: 'UpstreamHttpError',
    code: String(statusCode),
    message: sanitizeFailureMessage(message),
  };
}

function isUsageEndpoint(path: string): boolean {
  return /\/(chat\/completions|responses|completions)\/?(?:\?.*)?$/i.test(path);
}

function extractModel(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const model = (body as Record<string, unknown>).model;
  return typeof model === 'string' ? model : null;
}

function responseIdentifier(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const response = record.response && typeof record.response === 'object'
    ? record.response as Record<string, unknown>
    : undefined;
  const id = record.id ?? response?.id;
  return typeof id === 'string' ? id : null;
}

@Injectable()
export class GatewayService {
  constructor(
    private readonly clients: ClientsService,
    private readonly usage: UsageService,
  ) {}

  async handle(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const bearer = headerString(request.headers.authorization);
    const alternateKey = headerString(request.headers['x-api-key']);
    const rawKey = bearer?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? alternateKey?.trim();
    if (!rawKey) {
      reply.code(401).send({ error: { message: 'A registered DeepSeek API key is required.' } });
      return;
    }

    let registered;
    try {
      registered = await this.clients.findActiveKey(rawKey);
    } catch {
      reply.code(503).send({ error: { message: 'The monitoring database is unavailable.' } });
      return;
    }
    if (!registered) {
      reply.code(401).send({ error: { message: 'This DeepSeek API key is not registered or is inactive.' } });
      return;
    }

    const startedAt = new Date();
    const requestId = randomUUID();
    const originalUrl = request.raw.url ?? request.url;
    const pathAndQuery = originalUrl.replace(/^\/api\/proxy(?=\/|\?|$)/, '') || '/';
    const path = pathAndQuery.split('?')[0] || '/';
    const requestBody = request.body;
    const model = extractModel(requestBody);
    const startEvent = {
      requestId,
      clientId: registered.client._id,
      keyId: registered.key._id,
      path,
      method: request.method,
      model,
      startedAt,
      requestPayload: captureRequestPayload(requestBody, headerString(request.headers['content-length'])),
    };

    const balanceMicrosIdr = BigInt(registered.key.balanceMicrosIdr?.toString() ?? '0');
    if (balanceMicrosIdr < MINIMUM_BALANCE_MICROS_IDR) {
      try {
        await this.usage.rejectInsufficientBalance(startEvent);
      } catch {
        reply.code(503).send({ error: { message: 'The request could not be recorded; DeepSeek was not called.' } });
        return;
      }
      reply.code(402).send({
        error: {
          message: 'API key balance is below Rp10. Top up this key to at least Rp10 before retrying.',
          type: 'insufficient_balance',
          code: 'INSUFFICIENT_PREPAID_BALANCE',
        },
      });
      return;
    }

    const configuredPrice = Number(registered.client.pricePerMillionIdr);
    const currentPrice = Number.isSafeInteger(configuredPrice) && configuredPrice >= 0
      ? configuredPrice
      : DEFAULT_PRICE_PER_MILLION_IDR;

    try {
      await this.usage.start(startEvent);
      await this.clients.touchKey(registered.key._id);
    } catch {
      reply.code(503).send({ error: { message: 'The request could not be recorded; DeepSeek was not called.' } });
      return;
    }

    let failurePhase = 'prepare_upstream_request';
    try {
      const upstreamUrl = this.makeUpstreamUrl(pathAndQuery);
      const headers = this.forwardRequestHeaders(request.headers, rawKey);
      const body = this.serializeBody(requestBody, request.method);
      failurePhase = 'wait_for_deepseek_response';
      const upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers,
        body,
        signal: AbortSignal.timeout(180_000),
      });

      const isStream = upstream.headers.get('content-type')?.includes('text/event-stream') ?? false;
      if (isStream && upstream.body) {
        await this.forwardStream(
          upstream,
          reply,
          requestId,
          registered.key._id.toString(),
          startedAt,
          currentPrice,
          isUsageEndpoint(path),
          upstream.status >= 400
            ? describeUpstreamFailure(upstream.status, upstream.statusText, null)
            : null,
        );
        return;
      }

      failurePhase = 'read_deepseek_response';
      const bytes = upstream.body ? Buffer.from(await upstream.arrayBuffer()) : Buffer.alloc(0);
      const payload = this.parseJson(bytes, upstream.headers.get('content-type'));
      const usage = findUsageInPayload(payload);
      const upstreamFailure = upstream.status >= 400
        ? describeUpstreamFailure(upstream.status, upstream.statusText, payload)
        : null;
      failurePhase = 'persist_usage';
      const chargeMicrosIdr = await this.usage.finish(
        requestId,
        upstream.status,
        startedAt,
        usage,
        currentPrice,
        responseIdentifier(payload),
        isUsageEndpoint(path),
        upstreamFailure,
      );
      if (chargeMicrosIdr !== null) {
        failurePhase = 'deduct_balance';
        await this.clients.deductBalance(registered.key._id, chargeMicrosIdr);
      }
      failurePhase = 'forward_response';
      this.writeUpstreamResponse(upstream, reply, bytes);
    } catch (error) {
      await this.usage.fail(requestId, startedAt, 502, describeGatewayFailure(error, failurePhase)).catch(() => undefined);
      if (!reply.sent) {
        reply.code(502).send({ error: { message: 'Unable to reach DeepSeek. The request has been recorded.' } });
      }
    }
  }

  private makeUpstreamUrl(pathAndQuery: string): string {
    const base = new URL(process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com');
    const basePath = base.pathname.replace(/\/$/, '');
    const path = pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`;
    base.pathname = `${basePath}${path.split('?')[0]}`;
    base.search = path.includes('?') ? path.slice(path.indexOf('?')) : '';
    return base.toString();
  }

  private forwardRequestHeaders(
    incoming: FastifyRequest['headers'],
    rawKey: string,
  ): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming)) {
      const normalized = name.toLowerCase();
      if (REQUEST_HOP_HEADERS.has(normalized) || normalized === 'authorization' || normalized === 'x-api-key') continue;
      const text = headerString(value);
      if (text !== undefined) headers.set(normalized, text);
    }
    headers.set('authorization', `Bearer ${rawKey}`);
    return headers;
  }

  private serializeBody(body: unknown, method: string): BodyInit | undefined {
    if (method === 'GET' || method === 'HEAD' || body === undefined) return undefined;
    if (typeof body === 'string') return body;
    if (body instanceof Uint8Array) {
      const copy = Uint8Array.from(body);
      return new Blob([copy.buffer as ArrayBuffer]);
    }
    return JSON.stringify(body);
  }

  private parseJson(bytes: Buffer, contentType: string | null): unknown {
    if (!contentType?.includes('application/json') || bytes.length === 0) return null;
    try {
      return JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
      return null;
    }
  }

  private copyResponseHeaders(upstream: Response, reply: FastifyReply) {
    upstream.headers.forEach((value, name) => {
      if (!RESPONSE_HOP_HEADERS.has(name.toLowerCase())) reply.header(name, value);
    });
  }

  private writeUpstreamResponse(upstream: Response, reply: FastifyReply, bytes: Buffer) {
    this.copyResponseHeaders(upstream, reply);
    reply.hijack();
    reply.raw.writeHead(upstream.status);
    reply.raw.end(bytes);
  }

  private async forwardStream(
    upstream: Response,
    reply: FastifyReply,
    requestId: string,
    keyId: string,
    startedAt: Date,
    pricePerMillionIdr: number,
    meteredEndpoint: boolean,
    upstreamFailure: UsageFailureDetails | null,
  ) {
    const sniffer = new SseUsageSniffer();
    this.copyResponseHeaders(upstream, reply);
    reply.hijack();
    reply.raw.writeHead(upstream.status);

    try {
      for await (const chunk of upstream.body!) {
        const bytes = Buffer.from(chunk);
        sniffer.push(bytes);
        if (!reply.raw.write(bytes)) await once(reply.raw, 'drain');
      }
      const result = sniffer.finish();
      const chargeMicrosIdr = await this.usage.finish(
        requestId,
        upstream.status,
        startedAt,
        result.usage,
        pricePerMillionIdr,
        result.id,
        meteredEndpoint,
        upstreamFailure,
      );
      if (chargeMicrosIdr !== null) await this.clients.deductBalance(keyId, chargeMicrosIdr);
      reply.raw.end();
    } catch (error) {
      await this.usage.fail(
        requestId,
        startedAt,
        upstream.status >= 400 ? upstream.status : 502,
        describeGatewayFailure(error, 'forward_deepseek_stream'),
      ).catch(() => undefined);
      reply.raw.destroy(error instanceof Error ? error : undefined);
    }
  }
}
