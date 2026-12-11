/**
 * OpenAI-compatible HTTP proxy adapter for `@earendil-works/pi-durable`.
 *
 * Exposes `GET /v1/models`, `GET /v1/models/{id}`, and `POST /v1/chat/completions`
 * (streaming SSE and non-streaming) backed by a shared `Harness` and `Brain`.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mcpTurnStorage, type McpTurnTrace } from './mcp-youcom.js';
import type { StepLogger } from './step-logger.js';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  withCancel,
  type Context,
} from '@earendil-works/chord/context';
import type { Api, AssistantMessage, Message, Model, Models, ModelThinkingLevel, StopReason, Usage, UserMessage } from '@earendil-works/pi-ai';
import {
  AgentDoc,
  ConversationBusy,
  LiveDoc,
  SessionFailed,
  defineDoc,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type ConversationWatch,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
  type LiveState,
  type ModelRef,
  type Submission,
  type SubmissionId,
} from '@earendil-works/pi-durable';

export const MAX_CHAT_BODY_BYTES = 1024 * 1024;
export const PROXY_KEY_MAX_LENGTH = 128;
export const PROXY_MAX_KEYS = 1000;
export const PROXY_HEARTBEAT_MS = 10_000;
export const PROXY_SLOW_CLIENT_MS = 30_000;
export const ABORT_WAIT_IDLE_MS = 10_000;

const PROXY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SEED_ENTRY_KIND = 'proxy.seed';

export interface OpenAiErrorBody {
  readonly message: string;
  readonly type: string;
  readonly param: string | null;
  readonly code: string | null;
}

export interface OpenAiProxyBrain {
  readonly models: Models;
  readonly model: ModelRef;
  readonly fallbackModel?: ModelRef;
  readonly primaryTimeoutMs?: number;
  readonly maxPrimaryRetries?: number;
  readonly thinkingLevel: ModelThinkingLevel;
}

export interface OpenAiProxySettings {
  readonly apiKey: string | undefined;
  readonly maxConcurrentRequests: number;
  readonly requestTimeoutMs: number;
}

export interface OpenAiProxyDeps {
  readonly harness: Harness;
  readonly brain: OpenAiProxyBrain;
  readonly proxy: OpenAiProxySettings;
  readonly stepLogger?: StepLogger;
  readonly log?: (line: string) => void;
  readonly warn?: (line: string) => void;
}

export interface NormalizedChatMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface NormalizedMessages {
  readonly instructions: string | undefined;
  readonly messages: readonly NormalizedChatMessage[];
}

export interface StoredTurnMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly entryId?: EntryId;
  readonly message?: AssistantMessage;
}

export type TurnPlan =
  | { readonly action: 'attach' }
  | { readonly action: 'continue' }
  | { readonly action: 'replay'; readonly answer: StoredTurnMessage }
  | {
      readonly action: 'extend';
      readonly missingSeed: readonly NormalizedChatMessage[];
      readonly query: NormalizedChatMessage;
    }
  | {
      readonly action: 'diverged';
      readonly seed: readonly NormalizedChatMessage[];
      readonly query: NormalizedChatMessage;
    };

export interface OpenAiUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
  readonly prompt_tokens_details: {
    readonly cached_tokens: number;
  };
}

export class ProxyHttpError extends Error {
  readonly status: number;
  readonly type: string;
  readonly param: string | null;
  readonly code: string | null;
  readonly headers: Readonly<Record<string, string>> | undefined;

  constructor(
    status: number,
    options: {
      readonly message: string;
      readonly type: string;
      readonly param?: string | null;
      readonly code?: string | null;
      readonly headers?: Readonly<Record<string, string>>;
    },
  ) {
    super(options.message);
    this.name = 'ProxyHttpError';
    this.status = status;
    this.type = options.type;
    this.param = options.param ?? null;
    this.code = options.code ?? null;
    this.headers = options.headers;
  }
}

type ProxyKeyMapping = {
  key: string;
  conversationId: ConversationId;
};

type ProxyKeysState = {
  entries: ProxyKeyMapping[];
};

const ProxyKeysDoc = defineDoc<ProxyKeysState>({
  kind: 'proxy.keys',
  version: 1,
  scope: 'session',
  initial: () => ({ entries: [] }),
  checkpointWhen: () => false,
});

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const UNSUPPORTED_PARAMETERS = [
  'tools',
  'functions',
  'tool_choice',
  'response_format',
  'text',
  'logprobs',
  'top_logprobs',
  'logit_bias',
  'audio',
  'modalities',
  'prediction',
] as const;

export function clipDetail(text: string | undefined, maxChars = 200): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
}

export function openAiErrorEnvelope(error: OpenAiErrorBody): { readonly error: OpenAiErrorBody } {
  return {
    error: {
      message: error.message,
      type: error.type,
      param: error.param,
      code: error.code,
    },
  };
}

export function sendOpenAiError(
  res: ServerResponse,
  status: number,
  error: {
    readonly message: string;
    readonly type: string;
    readonly param?: string | null;
    readonly code?: string | null;
  },
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(
    openAiErrorEnvelope({
      message: error.message,
      type: error.type,
      param: error.param ?? null,
      code: error.code ?? null,
    }),
  );
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function extractMessageText(content: unknown, index: number): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) {
        throw new ProxyHttpError(400, {
          message: `messages[${index}].content parts must be objects.`,
          type: 'invalid_request_error',
          param: 'messages',
          code: 'invalid_messages',
        });
      }
      const record = part as Record<string, unknown>;
      if (record.type !== 'text') {
        throw new ProxyHttpError(400, {
          message: `Content part type '${String(record.type)}' is not supported.`,
          type: 'invalid_request_error',
          param: 'messages',
          code: 'unsupported_parameter',
        });
      }
      if (typeof record.text !== 'string') {
        throw new ProxyHttpError(400, {
          message: `messages[${index}].content text part must have a string text field.`,
          type: 'invalid_request_error',
          param: 'messages',
          code: 'invalid_messages',
        });
      }
      parts.push(record.text);
    }
    return parts.join('');
  }
  throw new ProxyHttpError(400, {
    message: `messages[${index}].content must be a string or an array of text parts.`,
    type: 'invalid_request_error',
    param: 'messages',
    code: 'invalid_messages',
  });
}

export function normalizeMessages(rawMessages: unknown): NormalizedMessages {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new ProxyHttpError(400, {
      message: 'messages must be a non-empty array.',
      type: 'invalid_request_error',
      param: 'messages',
      code: 'invalid_messages',
    });
  }

  const systemParts: string[] = [];
  const messages: NormalizedChatMessage[] = [];
  let seenConversationTurn = false;

  for (let i = 0; i < rawMessages.length; i++) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ProxyHttpError(400, {
        message: `messages[${i}] must be an object.`,
        type: 'invalid_request_error',
        param: 'messages',
        code: 'invalid_messages',
      });
    }
    const msg = raw as Record<string, unknown>;
    const role = msg.role;

    if (role === 'tool' || role === 'function') {
      throw new ProxyHttpError(400, {
        message: `Message role '${role}' is not supported.`,
        type: 'invalid_request_error',
        param: 'messages',
        code: 'unsupported_parameter',
      });
    }

    if (msg.tool_calls !== undefined || msg.function_call !== undefined) {
      throw new ProxyHttpError(400, {
        message: 'tool_calls is not supported.',
        type: 'invalid_request_error',
        param: 'messages',
        code: 'unsupported_parameter',
      });
    }

    if (role === 'system' || role === 'developer') {
      if (seenConversationTurn) {
        throw new ProxyHttpError(400, {
          message: 'System message must be at the beginning of the conversation',
          type: 'invalid_request_error',
          param: 'messages',
          code: 'invalid_messages',
        });
      }
      systemParts.push(extractMessageText(msg.content, i));
      continue;
    }

    if (role === 'user' || role === 'assistant') {
      seenConversationTurn = true;
      messages.push({
        role,
        content: extractMessageText(msg.content, i),
      });
      continue;
    }

    throw new ProxyHttpError(400, {
      message: `Unsupported message role '${String(role)}'.`,
      type: 'invalid_request_error',
      param: 'messages',
      code: 'invalid_messages',
    });
  }

  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || last.content.trim().length === 0) {
    throw new ProxyHttpError(400, {
      message: 'The last message must be a user message with non-empty text.',
      type: 'invalid_request_error',
      param: 'messages',
      code: 'invalid_messages',
    });
  }

  return {
    instructions: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    messages,
  };
}

function messagesEqual(
  a: readonly { readonly role: string; readonly content: string }[],
  b: readonly { readonly role: string; readonly content: string }[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.role !== b[i]!.role || a[i]!.content !== b[i]!.content) return false;
  }
  return true;
}

function isPrefixOf(
  prefix: readonly { readonly role: string; readonly content: string }[],
  full: readonly { readonly role: string; readonly content: string }[],
): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i]!.role !== full[i]!.role || prefix[i]!.content !== full[i]!.content) return false;
  }
  return true;
}

export function planTurn(
  stored: readonly StoredTurnMessage[],
  incoming: readonly NormalizedChatMessage[],
  isLive: boolean,
): TurnPlan {
  if (incoming.length === 0) {
    throw new Error('incoming messages must be non-empty');
  }
  const query = incoming[incoming.length - 1]!;
  const prefix = incoming.slice(0, -1);

  if (messagesEqual(stored, incoming)) {
    return isLive ? { action: 'attach' } : { action: 'continue' };
  }

  if (
    stored.length === incoming.length + 1 &&
    isPrefixOf(incoming, stored) &&
    stored[incoming.length]?.role === 'assistant'
  ) {
    return { action: 'replay', answer: stored[incoming.length]! };
  }

  if (!isLive && isPrefixOf(stored, prefix)) {
    return {
      action: 'extend',
      missingSeed: prefix.slice(stored.length),
      query,
    };
  }

  return {
    action: 'diverged',
    seed: prefix,
    query,
  };
}

export function mapFinishReason(
  stopReason: StopReason | string | undefined,
): 'stop' | 'length' | 'tool_calls' {
  if (stopReason === 'length') return 'length';
  if (stopReason === 'toolUse') return 'tool_calls';
  return 'stop';
}

export function toOpenAiUsage(
  usage: Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>,
): OpenAiUsage {
  const prompt_tokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const completion_tokens = usage.output;
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens: prompt_tokens + completion_tokens,
    prompt_tokens_details: {
      cached_tokens: usage.cacheRead,
    },
  };
}

function sha256Hex(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function constantTimeBearerMatch(authHeader: string | undefined, expectedKey: string): boolean {
  if (!authHeader || !authHeader.slice(0, 7).toLowerCase().startsWith('bearer ')) {
    return false;
  }
  const token = authHeader.slice(7);
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(expectedKey, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new ProxyHttpError(413, {
        message: `Request body exceeds ${maxBytes} bytes.`,
        type: 'invalid_request_error',
        code: 'request_too_large',
      });
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new ProxyHttpError(413, {
        message: `Request body exceeds ${maxBytes} bytes.`,
        type: 'invalid_request_error',
        code: 'request_too_large',
      });
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProxyHttpError(400, {
      message: 'Malformed JSON request body.',
      type: 'invalid_request_error',
      code: 'invalid_json',
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProxyHttpError(400, {
      message: 'Request body must be a JSON object.',
      type: 'invalid_request_error',
      code: 'invalid_json',
    });
  }
  return parsed as Record<string, unknown>;
}

interface ParsedChatRequest {
  readonly model: string;
  readonly normalized: NormalizedMessages;
  readonly stream: boolean;
  readonly includeUsage: boolean;
  readonly conversationKey: string | undefined;
}

function parseChatRequest(
  req: IncomingMessage,
  body: Record<string, unknown>,
  servedModelId: string,
): ParsedChatRequest {
  for (const param of UNSUPPORTED_PARAMETERS) {
    if (body[param] !== undefined) {
      throw new ProxyHttpError(400, {
        message: `Parameter '${param}' is not supported.`,
        type: 'invalid_request_error',
        param,
        code: 'unsupported_parameter',
      });
    }
  }

  if (body.n !== undefined && body.n !== 1) {
    throw new ProxyHttpError(400, {
      message: "Parameter 'n' values other than 1 are not supported.",
      type: 'invalid_request_error',
      param: 'n',
      code: 'unsupported_parameter',
    });
  }

  if (typeof body.model !== 'string' || body.model.length === 0) {
    throw new ProxyHttpError(400, {
      message: 'model is required and must be a non-empty string.',
      type: 'invalid_request_error',
      param: 'model',
      code: 'invalid_request_error',
    });
  }

  if (body.model !== servedModelId) {
    throw new ProxyHttpError(404, {
      message: `Model '${body.model}' not found.`,
      type: 'invalid_request_error',
      param: 'model',
      code: 'model_not_found',
    });
  }

  const normalized = normalizeMessages(body.messages);

  let stream = false;
  if (body.stream !== undefined) {
    if (typeof body.stream !== 'boolean') {
      throw new ProxyHttpError(400, {
        message: 'stream must be a boolean.',
        type: 'invalid_request_error',
        param: 'stream',
        code: 'invalid_request_error',
      });
    }
    stream = body.stream;
  }

  let includeUsage = false;
  if (body.stream_options !== undefined) {
    if (!body.stream_options || typeof body.stream_options !== 'object' || Array.isArray(body.stream_options)) {
      throw new ProxyHttpError(400, {
        message: 'stream_options must be an object.',
        type: 'invalid_request_error',
        param: 'stream_options',
        code: 'invalid_request_error',
      });
    }
    const opts = body.stream_options as Record<string, unknown>;
    if (opts.include_usage !== undefined) {
      if (typeof opts.include_usage !== 'boolean') {
        throw new ProxyHttpError(400, {
          message: 'stream_options.include_usage must be a boolean.',
          type: 'invalid_request_error',
          param: 'stream_options',
          code: 'invalid_request_error',
        });
      }
      includeUsage = opts.include_usage;
    }
  }

  const rawHeaderKey = req.headers['x-conversation-id'];
  if (Array.isArray(rawHeaderKey)) {
    throw new ProxyHttpError(400, {
      message: 'x-conversation-id header must be a single value.',
      type: 'invalid_request_error',
      param: 'x-conversation-id',
      code: 'invalid_conversation_key',
    });
  }
  if (rawHeaderKey !== undefined && !PROXY_KEY_PATTERN.test(rawHeaderKey)) {
    throw new ProxyHttpError(400, {
      message: 'x-conversation-id must match ^[A-Za-z0-9._:-]{1,128}$.',
      type: 'invalid_request_error',
      param: 'x-conversation-id',
      code: 'invalid_conversation_key',
    });
  }

  let bodyUser: string | undefined;
  if (body.user !== undefined) {
    if (typeof body.user !== 'string' || !PROXY_KEY_PATTERN.test(body.user)) {
      throw new ProxyHttpError(400, {
        message: 'user must be a string matching ^[A-Za-z0-9._:-]{1,128}$.',
        type: 'invalid_request_error',
        param: 'user',
        code: 'invalid_conversation_key',
      });
    }
    bodyUser = body.user;
  }

  return {
    model: servedModelId,
    normalized,
    stream,
    includeUsage,
    conversationKey: rawHeaderKey ?? bodyUser,
  };
}

function extractTextFromPiMessage(msg: Message): string {
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return '';
  let text = '';
  for (const part of msg.content) {
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      text += part.text;
    }
  }
  return text;
}

async function loadStoredTurnMessages(
  conversation: Conversation,
  ctx: Context,
): Promise<{ readonly messages: StoredTurnMessage[]; readonly latestEntryId: EntryId | undefined }> {
  const collected: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  let reachedReset = false;

  while (!reachedReset) {
    const page = await conversation.entries({ order: 'descending' }, 100, cursor, ctx);
    for (const entry of page.items) {
      if (entry.kind === 'pi.reset') {
        reachedReset = true;
        break;
      }
      collected.push(entry);
    }
    if (!page.next || reachedReset) break;
    cursor = page.next;
  }

  collected.reverse();
  const latestEntryId = collected[collected.length - 1]?.id;
  const messages: StoredTurnMessage[] = [];

  for (const entry of collected) {
    if (entry.kind !== 'pi.user' && entry.kind !== 'pi.assistant' && entry.kind !== SEED_ENTRY_KIND) {
      continue;
    }
    for (const msg of entry.model ?? []) {
      if (msg.role === 'user') {
        messages.push({
          role: 'user',
          content: extractTextFromPiMessage(msg),
          entryId: entry.id,
        });
      } else if (msg.role === 'assistant') {
        if (msg.stopReason !== 'stop' && msg.stopReason !== 'length') {
          continue;
        }
        messages.push({
          role: 'assistant',
          content: extractTextFromPiMessage(msg),
          entryId: entry.id,
          message: msg,
        });
      }
    }
  }

  return { messages, latestEntryId };
}

function buildSeedModelMessages(
  seed: readonly NormalizedChatMessage[],
  brain: OpenAiProxyBrain,
): Message[] {
  const resolved = brain.models.getModel(brain.model.provider, brain.model.modelId);
  const api: Api = resolved?.api ?? 'openai-completions';
  const now = Date.now();
  return seed.map((item): Message => {
    if (item.role === 'user') {
      const userMsg: UserMessage = {
        role: 'user',
        content: item.content,
        timestamp: now,
      };
      return userMsg;
    }
    const assistantMsg: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: item.content }],
      api,
      provider: brain.model.provider,
      model: brain.model.modelId,
      usage: ZERO_USAGE,
      stopReason: 'stop',
      timestamp: now,
    };
    return assistantMsg;
  });
}

export type UpstreamErrorClass = 'fail_fast' | 'retry_primary' | 'immediate_fallback';

export function classifyUpstreamError(reason: string, detail?: string): UpstreamErrorClass {
  const lower = (detail ?? '').toLowerCase();
  if (
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('400') ||
    lower.includes('invalid_api_key') ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('bad request')
  ) {
    return 'fail_fast';
  }
  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('provider unavailable') ||
    lower.includes('overloaded')
  ) {
    return 'immediate_fallback';
  }
  if (reason === 'no_model') return 'fail_fast';
  return 'retry_primary';
}

function makeCompletionId(conversationId: ConversationId, answerEntryId: EntryId | undefined): string {
  const suffix = sha256Hex([conversationId, answerEntryId ?? '']).slice(0, 24);
  return `chatcmpl-${suffix}`;
}

function makeCompletionObject(options: {
  readonly id: string;
  readonly created: number;
  readonly model: string;
  readonly content: string;
  readonly stopReason: StopReason | string | undefined;
  readonly usage: Usage | undefined;
}) {
  return {
    id: options.id,
    object: 'chat.completion',
    created: options.created,
    model: options.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: options.content,
        },
        finish_reason: mapFinishReason(options.stopReason),
      },
    ],
    usage: toOpenAiUsage(options.usage ?? ZERO_USAGE),
  };
}

function makeStreamChunk(options: {
  readonly id: string;
  readonly created: number;
  readonly model: string;
  readonly choices: readonly unknown[];
  readonly usage?: OpenAiUsage;
}): string {
  const payload: Record<string, unknown> = {
    id: options.id,
    object: 'chat.completion.chunk',
    created: options.created,
    model: options.model,
    choices: options.choices,
  };
  if (options.usage !== undefined) {
    payload.usage = options.usage;
  }
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function writeSseChunk(
  res: ServerResponse,
  chunk: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || res.writableEnded || res.destroyed) return false;
  const ok = res.write(chunk);
  if (ok) return true;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(slowTimer);
      res.off('drain', onDrain);
      res.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const slowTimer = setTimeout(() => finish(false), PROXY_SLOW_CLIENT_MS);
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const onAbort = () => finish(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function mapRunFailureToError(
  reason: string,
  detail: unknown,
): { readonly status: number; readonly error: OpenAiErrorBody } {
  const detailText = typeof detail === 'string' ? clipDetail(detail) : undefined;
  if (reason === 'model_error') {
    return {
      status: 502,
      error: {
        message: detailText ?? 'Upstream model request failed.',
        type: 'server_error',
        param: null,
        code: 'upstream_error',
      },
    };
  }
  return {
    status: 503,
    error: {
      message: detailText ?? `Run failed: ${reason}`,
      type: 'server_error',
      param: null,
      code: reason,
    },
  };
}

async function abortActiveTurn(
  harness: Harness,
  conversation: Conversation,
  submissionId: SubmissionId | undefined,
): Promise<void> {
  const ctx = BACKGROUND_CONTEXT;
  try {
    const live = await harness.snapshot(LiveDoc, conversation.id, ctx);
    const run = live?.run;
    if (run && submissionId && run.inputs.includes(submissionId)) {
      await harness.abortTask(run.taskId, ctx);
    } else if (submissionId) {
      const result = await harness.abortSubmission(submissionId, ctx, conversation.id);
      if (result === 'already_placed') {
        const latestLive = await harness.snapshot(LiveDoc, conversation.id, ctx);
        if (latestLive?.run) {
          await harness.abortTask(latestLive.run.taskId, ctx);
        }
      }
    } else if (run) {
      await harness.abortTask(run.taskId, ctx);
    }
  } catch {
    // Best-effort abort during disconnect/timeout cleanup
  }

  const idleCancel = withCancel(ctx);
  const timer = setTimeout(() => idleCancel.cancel(), ABORT_WAIT_IDLE_MS);
  try {
    await conversation.waitForIdle(idleCancel.context);
  } catch {
    // Bounded wait
  } finally {
    clearTimeout(timer);
  }
}

async function findAnswerEntry(
  conversation: Conversation,
  answerId: EntryId,
  view: ConversationView | undefined,
  ctx: Context,
): Promise<EntryRecord | undefined> {
  if (view) {
    const inView = view.entries.find((e) => e.id === answerId);
    if (inView) return inView;
  }
  let cursor: Cursor | undefined;
  for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
    const page = await conversation.entries({ order: 'descending' }, 50, cursor, ctx);
    const match = page.items.find((e) => e.id === answerId);
    if (match) return match;
    if (!page.next) break;
    cursor = page.next;
  }
  return undefined;
}

export function createOpenAiProxyHandler(deps: OpenAiProxyDeps): (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void> {
  const { harness, brain, proxy, stepLogger } = deps;
  const log = deps.log ?? ((line: string) => console.info(line));
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const createdTimestamp = Math.floor(Date.now() / 1000);
  const perKeyChains = new Map<string, Promise<void>>();
  let inFlightRequests = 0;

  if (!proxy.apiKey) {
    warn('/v1 is open to every local process');
  }

  async function withKeyLock<T>(key: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (!key) return fn();
    const prev = perKeyChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    perKeyChains.set(key, chained);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (perKeyChains.get(key) === chained) {
        perKeyChains.delete(key);
      }
    }
  }

  async function createProxyConversation(instructions: string | undefined, ctx: Context): Promise<Conversation> {
    return harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: brain.model,
          thinkingLevel: brain.thinkingLevel,
          ...(instructions !== undefined ? { instructions } : {}),
        },
      },
      ctx,
    );
  }

  async function saveKeyMapping(key: string, conversationId: ConversationId, ctx: Context): Promise<void> {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ProxyKeysDoc);
      const filtered = doc.entries.filter((entry) => entry.key !== key);
      filtered.push({ key, conversationId });
      if (filtered.length > PROXY_MAX_KEYS) {
        doc.entries = filtered.slice(filtered.length - PROXY_MAX_KEYS);
      } else {
        doc.entries = filtered;
      }
    }, ctx);
  }

  async function lookupConversationByKey(key: string, ctx: Context): Promise<Conversation | undefined> {
    const keysDoc = await harness.snapshot(ProxyKeysDoc, ctx);
    const mapping = keysDoc?.entries.find((entry) => entry.key === key);
    if (!mapping) return undefined;
    return harness.conversation(mapping.conversationId, ctx);
  }

  async function ensureInstructions(
    conversation: Conversation,
    instructions: string | undefined,
    ctx: Context,
  ): Promise<void> {
    const agent = await harness.snapshot(AgentDoc, conversation.id, ctx);
    const current = agent?.instructions;
    if (instructions === undefined && current !== undefined) {
      await conversation.configure({ instructions: null }, ctx);
    } else if (instructions !== undefined && current !== instructions) {
      await conversation.configure({ instructions }, ctx);
    }
  }

  async function reconcileAndAdmit(
    parsed: ParsedChatRequest,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<{
    readonly conversation: Conversation;
    readonly plan: TurnPlan;
    readonly submission: Submission | undefined;
  }> {
    const { conversationKey, normalized } = parsed;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) {
        throw new Error('aborted_before_admission');
      }

      let conversation = conversationKey
        ? await lookupConversationByKey(conversationKey, ctx)
        : undefined;

      if (!conversation) {
        const createdConv = await createProxyConversation(normalized.instructions, ctx);
        if (conversationKey) {
          await saveKeyMapping(conversationKey, createdConv.id, ctx);
        }
        const plan: TurnPlan = {
          action: 'diverged',
          seed: normalized.messages.slice(0, -1),
          query: normalized.messages[normalized.messages.length - 1]!,
        };

        try {
          const submission = await executeTurnPlan(createdConv, plan, normalized, ctx);
          return { conversation: createdConv, plan, submission };
        } catch (err) {
          if (err instanceof ConversationBusy && attempt === 0) continue;
          throw err;
        }
      }

      const live = await harness.snapshot(LiveDoc, conversation.id, ctx);
      const isLive = live?.run !== undefined;
      const { messages: stored, latestEntryId } = await loadStoredTurnMessages(conversation, ctx);
      const plan = planTurn(stored, normalized.messages, isLive);

      if (plan.action === 'replay') {
        return { conversation, plan, submission: undefined };
      }

      if (plan.action === 'attach') {
        const inputId = live?.run?.inputs[0];
        const submission = inputId ? await harness.submission(inputId, ctx) : undefined;
        return { conversation, plan, submission };
      }

      if (plan.action === 'diverged') {
        const newConv = await createProxyConversation(normalized.instructions, ctx);
        if (conversationKey) {
          await saveKeyMapping(conversationKey, newConv.id, ctx);
        }
        try {
          const submission = await executeTurnPlan(newConv, plan, normalized, ctx);
          return { conversation: newConv, plan, submission };
        } catch (err) {
          if (err instanceof ConversationBusy && attempt === 0) continue;
          throw err;
        }
      }

      // plan.action === 'continue' | 'extend'
      await ensureInstructions(conversation, normalized.instructions, ctx);

      try {
        const submission = await executeTurnPlan(conversation, plan, normalized, ctx, latestEntryId, live);
        return { conversation, plan, submission };
      } catch (err) {
        if (err instanceof ConversationBusy && attempt === 0) continue;
        throw err;
      }
    }

    throw new ProxyHttpError(503, {
      message: 'Conversation is busy.',
      type: 'server_error',
      code: 'conversation_busy',
    });
  }

  async function executeTurnPlan(
    conversation: Conversation,
    plan: TurnPlan,
    normalized: NormalizedMessages,
    ctx: Context,
    latestEntryId?: EntryId,
    live?: Readonly<LiveState>,
  ): Promise<Submission | undefined> {
    if (plan.action === 'replay' || plan.action === 'attach') {
      return undefined;
    }

    const authCheck = await brain.models.checkAuth(brain.model.provider, {
      signal: ctx.abortSignal,
    });
    if (!authCheck) {
      throw new ProxyHttpError(503, {
        message: `Model provider '${brain.model.provider}' is not configured.`,
        type: 'server_error',
        code: 'model_not_configured',
      });
    }

    if (plan.action === 'continue') {
      const requestId = `proxy-continue-${sha256Hex([
        conversation.id,
        latestEntryId ?? '',
        live?.runFailure?.taskId ?? '',
        normalized.instructions ?? '',
        normalized.messages,
      ]).slice(0, 24)}`;
      return conversation.submit({ type: 'continue', requestId }, ctx);
    }

    const seedMessages = plan.action === 'extend' ? plan.missingSeed : plan.seed;
    if (seedMessages.length > 0) {
      const seedRequestId = `proxy-seed-${sha256Hex([
        conversation.id,
        normalized.instructions ?? '',
        seedMessages,
        normalized.messages,
      ]).slice(0, 24)}`;
      const seedSub = await conversation.submit(
        {
          type: 'write',
          requestId: seedRequestId,
          entry: {
            kind: SEED_ENTRY_KIND,
            model: buildSeedModelMessages(seedMessages, brain),
          },
        },
        ctx,
      );
      await seedSub.wait(ctx);
    }

    const turnRequestId = `proxy-turn-${sha256Hex([
      conversation.id,
      normalized.instructions ?? '',
      normalized.messages,
    ]).slice(0, 24)}`;

    return conversation.submit(
      {
        type: 'input',
        content: plan.query.content,
        whenBusy: 'reject',
        requestId: turnRequestId,
      },
      ctx,
    );
  }

  async function handleModels(req: IncomingMessage, res: ServerResponse, path: string): Promise<{ status: number }> {
    if (req.method !== 'GET') {
      sendOpenAiError(res, 405, {
        message: `Method ${req.method ?? 'UNKNOWN'} not allowed.`,
        type: 'invalid_request_error',
        code: 'method_not_allowed',
      });
      return { status: 405 };
    }

    const modelObj = {
      id: brain.model.modelId,
      object: 'model',
      created: createdTimestamp,
      owned_by: brain.model.provider,
    };

    if (path === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: [modelObj] });
      return { status: 200 };
    }

    const rawId = path.slice('/v1/models/'.length);
    let decodedId: string;
    try {
      decodedId = decodeURIComponent(rawId);
    } catch {
      sendOpenAiError(res, 404, {
        message: `Model '${rawId}' not found.`,
        type: 'invalid_request_error',
        param: 'model',
        code: 'model_not_found',
      });
      return { status: 404 };
    }

    if (decodedId !== brain.model.modelId) {
      sendOpenAiError(res, 404, {
        message: `Model '${decodedId}' not found.`,
        type: 'invalid_request_error',
        param: 'model',
        code: 'model_not_found',
      });
      return { status: 404 };
    }

    sendJson(res, 200, modelObj);
    return { status: 200 };
  }

  async function handleChatCompletions(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{
    status: number;
    model?: string;
    stream?: boolean;
    keyHash?: string;
    finishReason?: string;
    usage?: OpenAiUsage;
  }> {
    if (req.method !== 'POST') {
      sendOpenAiError(res, 405, {
        message: `Method ${req.method ?? 'UNKNOWN'} not allowed.`,
        type: 'invalid_request_error',
        code: 'method_not_allowed',
      });
      return { status: 405 };
    }

    const rawBody = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
    const parsed = parseChatRequest(req, rawBody, brain.model.modelId);
    const keyHash = parsed.conversationKey ? sha256Hex([parsed.conversationKey]).slice(0, 12) : 'none';
    const rawTurnHeader = req.headers['x-turn-id'];
    const turnId =
      typeof rawTurnHeader === 'string' && rawTurnHeader.trim().length > 0
        ? rawTurnHeader.trim().slice(0, 128)
        : `turn-${randomUUID().slice(0, 8)}`;
    const mcpTrace: McpTurnTrace = { turnId, toolInvoked: false };

    if (inFlightRequests >= proxy.maxConcurrentRequests) {
      sendOpenAiError(
        res,
        429,
        {
          message: 'Too many concurrent requests.',
          type: 'rate_limit_error',
          code: 'rate_limit_exceeded',
        },
        { 'Retry-After': '1' },
      );
      return { status: 429, model: parsed.model, stream: parsed.stream, keyHash, finishReason: 'rate_limit_exceeded' };
    }

    inFlightRequests += 1;
    const abortController = new AbortController();
    let finished = false;
    let timedOut = false;
    let clientDisconnected = false;
    let streamOpened = false;

    const onDisconnect = () => {
      if (finished || res.writableEnded) return;
      clientDisconnected = true;
      abortController.abort();
    };

    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);

    const timeoutTimer = setTimeout(() => {
      if (!finished) {
        timedOut = true;
        abortController.abort();
      }
    }, proxy.requestTimeoutMs);

    let activeConversation: Conversation | undefined;
    let activeSubmission: Submission | undefined;
    let watch: ConversationWatch | undefined;

    try {
      return await mcpTurnStorage.run(mcpTrace, async () => {
      const reqCtx = withAbortSignal(abortController.signal, BACKGROUND_CONTEXT);

      const admitted = await withKeyLock(parsed.conversationKey, () =>
        reconcileAndAdmit(parsed, abortController.signal, reqCtx),
      );

      activeConversation = admitted.conversation;
      activeSubmission = admitted.submission;
      stepLogger?.step(turnId, 5, 10, 'Gateway Auth & Pi Durable Admission', {
        conversationId: String(activeConversation.id),
        action: admitted.plan.action,
      });

      // Fast path: replay stored answer without a model call
      if (admitted.plan.action === 'replay') {
        const answer = admitted.plan.answer;
        const completionId = makeCompletionId(activeConversation.id, answer.entryId);
        const stopReason = answer.message?.stopReason;
        const finishReason = mapFinishReason(stopReason);
        const usage = answer.message?.usage;
        const openAiUsage = toOpenAiUsage(usage ?? ZERO_USAGE);

        if (!parsed.stream) {
          finished = true;
          sendJson(
            res,
            200,
            makeCompletionObject({
              id: completionId,
              created: createdTimestamp,
              model: parsed.model,
              content: answer.content,
              stopReason,
              usage,
            }),
            { 'x-conversation-id': String(activeConversation.id) },
          );
          return {
            status: 200,
            model: parsed.model,
            stream: false,
            keyHash,
            finishReason,
            usage: openAiUsage,
          };
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Accel-Buffering': 'no',
          'x-conversation-id': String(activeConversation.id),
        });
        streamOpened = true;

        await writeSseChunk(
          res,
          makeStreamChunk({
            id: completionId,
            created: createdTimestamp,
            model: parsed.model,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          }),
          abortController.signal,
        );
        if (answer.content.length > 0) {
          await writeSseChunk(
            res,
            makeStreamChunk({
              id: completionId,
              created: createdTimestamp,
              model: parsed.model,
              choices: [{ index: 0, delta: { content: answer.content }, finish_reason: null }],
            }),
            abortController.signal,
          );
        }
        await writeSseChunk(
          res,
          makeStreamChunk({
            id: completionId,
            created: createdTimestamp,
            model: parsed.model,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          }),
          abortController.signal,
        );
        if (parsed.includeUsage) {
          await writeSseChunk(
            res,
            makeStreamChunk({
              id: completionId,
              created: createdTimestamp,
              model: parsed.model,
              choices: [],
              usage: openAiUsage,
            }),
            abortController.signal,
          );
        }
        await writeSseChunk(res, 'data: [DONE]\n\n', abortController.signal);
        finished = true;
        res.end();
        return {
          status: 200,
          model: parsed.model,
          stream: true,
          keyHash,
          finishReason,
          usage: openAiUsage,
        };
      }

      // Live turn path: watch conversation & wait for settlement
      const watchCancel = withCancel(BACKGROUND_CONTEXT);
      watch = await activeConversation.watch(watchCancel.context);

      const streamId = `chatcmpl-${sha256Hex([activeConversation.id, activeSubmission?.id ?? '']).slice(0, 24)}`;
      let currentAttempt: number | undefined;
      let sentLength = 0;
      let toolCallsCommitted = 0;
      let firstDeltaLogged = false;
      let primaryTimedOut = false;
      let fallbackActive = false;
      let streamAbortedOnRetry = false;
      let writeChain: Promise<void> = Promise.resolve();
      let heartbeatTimer: NodeJS.Timeout | undefined;
      let primaryTtftTimer: NodeJS.Timeout | undefined;

      const clearPrimaryTtftTimer = () => {
        if (primaryTtftTimer) {
          clearTimeout(primaryTtftTimer);
          primaryTtftTimer = undefined;
        }
      };

      const resetHeartbeat = () => {
        if (!parsed.stream || !streamOpened || finished) return;
        if (heartbeatTimer) clearTimeout(heartbeatTimer);
        heartbeatTimer = setTimeout(() => {
          writeChain = writeChain.then(async () => {
            if (!finished && streamOpened && !abortController.signal.aborted) {
              const ok = await writeSseChunk(res, ': keepalive\n\n', abortController.signal);
              if (!ok) {
                clientDisconnected = true;
                abortController.abort();
              } else {
                resetHeartbeat();
              }
            }
          });
        }, PROXY_HEARTBEAT_MS);
      };

      const enqueueChunk = (chunk: string) => {
        writeChain = writeChain.then(async () => {
          if (finished || abortController.signal.aborted) return;
          const ok = await writeSseChunk(res, chunk, abortController.signal);
          if (!ok) {
            clientDisconnected = true;
            abortController.abort();
          } else {
            resetHeartbeat();
          }
        });
      };

      const processLiveState = (live: LiveState | undefined) => {
        if (live?.tools && live.tools.length > 0) {
          toolCallsCommitted = Math.max(toolCallsCommitted, live.tools.length);
          clearPrimaryTtftTimer();
        }
        if (!parsed.stream || !streamOpened || streamAbortedOnRetry || !live?.generation) return;
        const gen = live.generation;

        if (currentAttempt === undefined) {
          currentAttempt = gen.attempt;
        } else if (gen.attempt !== currentAttempt) {
          if (sentLength === 0 && toolCallsCommitted === 0 && !fallbackActive) {
            currentAttempt = gen.attempt;
            stepLogger?.step(turnId, 6, 10, `Primary Retry (attempt ${gen.attempt})`, {
              model: brain.model.modelId,
            });
          } else if (!fallbackActive) {
            streamAbortedOnRetry = true;
            abortController.abort();
            return;
          } else {
            currentAttempt = gen.attempt;
          }
        }

        if (gen.retry) {
          if (sentLength > 0 || toolCallsCommitted > 0) {
            streamAbortedOnRetry = true;
            abortController.abort();
            return;
          }
          const errClass = classifyUpstreamError('model_error', gen.retry.error);
          if (errClass === 'immediate_fallback' && brain.fallbackModel && !fallbackActive && activeConversation) {
            clearPrimaryTtftTimer();
            primaryTimedOut = true;
            void abortActiveTurn(harness, activeConversation, activeSubmission?.id);
            return;
          }
        }

        if (gen.message) {
          const text = extractTextFromPiMessage(gen.message as unknown as Message);
          if (text.length > sentLength) {
            clearPrimaryTtftTimer();
            const delta = text.slice(sentLength);
            sentLength = text.length;
            if (!firstDeltaLogged) {
              firstDeltaLogged = true;
              if (!mcpTrace.toolInvoked && toolCallsCommitted === 0) {
                stepLogger?.step(turnId, 7, 10, 'You.com MCP Tools (skipped)');
              }
              stepLogger?.step(turnId, 8, 10, 'First SSE Delta Streamed', {
                model: fallbackActive ? brain.fallbackModel?.modelId : brain.model.modelId,
              });
            }
            enqueueChunk(
              makeStreamChunk({
                id: streamId,
                created: createdTimestamp,
                model: parsed.model,
                choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
              }),
            );
          }
        }
      };

      if (parsed.stream) {
        if (abortController.signal.aborted) {
          throw new Error('aborted_before_stream');
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Accel-Buffering': 'no',
          'x-conversation-id': String(activeConversation.id),
        });
        streamOpened = true;
        enqueueChunk(
          makeStreamChunk({
            id: streamId,
            created: createdTimestamp,
            model: parsed.model,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          }),
        );

        const initialLive = watch.value.docs['pi.live'] as LiveState | undefined;
        processLiveState(initialLive);

        watch.start(async (call) => {
          if (call.kind === 'value') {
            processLiveState(call.value.docs['pi.live'] as LiveState | undefined);
          }
        });
      }

      stepLogger?.step(turnId, 6, 10, 'Primary Model Call', { model: brain.model.modelId });
      if (brain.fallbackModel && !clientDisconnected && !timedOut) {
        const ttftBudget = brain.primaryTimeoutMs ?? 8000;
        const convForTimer = activeConversation;
        const subIdForTimer = activeSubmission?.id;
        primaryTtftTimer = setTimeout(() => {
          if (!finished && sentLength === 0 && toolCallsCommitted === 0 && !fallbackActive) {
            primaryTimedOut = true;
            void abortActiveTurn(harness, convForTimer, subIdForTimer);
          }
        }, ttftBudget);
      }

      let settled: Awaited<ReturnType<Submission['wait']>>;
      if (activeSubmission) {
        settled = await activeSubmission.wait(reqCtx);
      } else {
        // Fallback if attach found no input submission: wait for idle
        await activeConversation.waitForIdle(reqCtx);
        throw new ProxyHttpError(503, {
          message: 'Attached run ended without a submission record.',
          type: 'server_error',
          code: 'interrupted',
        });
      }

      clearPrimaryTtftTimer();

      if (
        settled.status === 'unanswered' &&
        brain.fallbackModel &&
        sentLength === 0 &&
        toolCallsCommitted === 0 &&
        !clientDisconnected &&
        !timedOut &&
        !streamAbortedOnRetry
      ) {
        const errClass = primaryTimedOut
          ? 'immediate_fallback'
          : classifyUpstreamError(
              settled.reason,
              typeof settled.detail === 'string'
                ? settled.detail
                : settled.detail !== undefined
                  ? JSON.stringify(settled.detail)
                  : undefined,
            );
        if (errClass !== 'fail_fast') {
          fallbackActive = true;
          currentAttempt = undefined;
          stepLogger?.step(turnId, 6, 10, `Fallback Model (${brain.fallbackModel.modelId})`, {
            primaryReason: primaryTimedOut ? 'primary_ttft_timeout' : settled.reason,
          });
          try {
            await activeConversation.configure({ model: brain.fallbackModel }, reqCtx);
            const fbSubmission = await activeConversation.submit(
              {
                type: 'continue',
                requestId: `proxy-fb-${sha256Hex([activeConversation.id, turnId, brain.fallbackModel.modelId]).slice(0, 24)}`,
              },
              reqCtx,
            );
            activeSubmission = fbSubmission;
            settled = await fbSubmission.wait(reqCtx);
          } finally {
            await activeConversation.configure({ model: brain.model }, BACKGROUND_CONTEXT).catch(() => undefined);
          }
        }
      }

      if (heartbeatTimer) clearTimeout(heartbeatTimer);

      if (settled.status === 'unanswered') {
        await writeChain;
        const mapped = mapRunFailureToError(settled.reason, settled.detail);
        if (streamOpened) {
          await writeSseChunk(
            res,
            `data: ${JSON.stringify(openAiErrorEnvelope(mapped.error))}\n\n`,
            BACKGROUND_CONTEXT.abortSignal ?? new AbortController().signal,
          );
          finished = true;
          res.end();
        } else {
          finished = true;
          sendOpenAiError(res, mapped.status, mapped.error, {
            'x-conversation-id': String(activeConversation.id),
          });
        }
        return {
          status: mapped.status,
          model: parsed.model,
          stream: parsed.stream,
          keyHash,
          finishReason: settled.reason,
        };
      }

      // settled.status === 'done'
      if (settled.type === 'write') {
        throw new ProxyHttpError(500, {
          message: 'Unexpected write settlement for chat turn.',
          type: 'server_error',
          code: 'internal_error',
        });
      }
      const answerEntry = await findAnswerEntry(
        activeConversation,
        settled.answer,
        watch.value,
        reqCtx,
      );
      const assistantMsg = answerEntry?.model?.find((m): m is AssistantMessage => m.role === 'assistant');
      const fullText = assistantMsg ? extractTextFromPiMessage(assistantMsg) : '';
      const stopReason = assistantMsg?.stopReason;
      const finishReason = mapFinishReason(stopReason);
      const usage = assistantMsg?.usage ?? ZERO_USAGE;
      const openAiUsage = toOpenAiUsage(usage);
      const finalId = makeCompletionId(activeConversation.id, settled.answer);
      if (!mcpTrace.toolInvoked && toolCallsCommitted === 0 && !firstDeltaLogged) {
        stepLogger?.step(turnId, 7, 10, 'You.com MCP Tools (skipped)');
      }
      if (!parsed.stream) {
        stepLogger?.step(turnId, 8, 10, 'Completion Ready', {
          model: fallbackActive ? brain.fallbackModel?.modelId : brain.model.modelId,
        });
      } else if (!firstDeltaLogged) {
        stepLogger?.step(turnId, 8, 10, 'First SSE Delta Streamed', {
          model: fallbackActive ? brain.fallbackModel?.modelId : brain.model.modelId,
        });
      }
      stepLogger?.finishTurn(turnId);

      if (!parsed.stream) {
        finished = true;
        sendJson(
          res,
          200,
          makeCompletionObject({
            id: finalId,
            created: createdTimestamp,
            model: parsed.model,
            content: fullText,
            stopReason,
            usage,
          }),
          { 'x-conversation-id': String(activeConversation.id) },
        );
        return {
          status: 200,
          model: parsed.model,
          stream: false,
          keyHash,
          finishReason,
          usage: openAiUsage,
        };
      }

      if (fullText.length > sentLength) {
        enqueueChunk(
          makeStreamChunk({
            id: streamId,
            created: createdTimestamp,
            model: parsed.model,
            choices: [{ index: 0, delta: { content: fullText.slice(sentLength) }, finish_reason: null }],
          }),
        );
        sentLength = fullText.length;
      }

      enqueueChunk(
        makeStreamChunk({
          id: streamId,
          created: createdTimestamp,
          model: parsed.model,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        }),
      );

      if (parsed.includeUsage) {
        enqueueChunk(
          makeStreamChunk({
            id: streamId,
            created: createdTimestamp,
            model: parsed.model,
            choices: [],
            usage: openAiUsage,
          }),
        );
      }

      await writeChain;
      if (!abortController.signal.aborted && !res.writableEnded) {
        await writeSseChunk(res, 'data: [DONE]\n\n', abortController.signal);
        finished = true;
        res.end();
      }
      return {
        status: 200,
        model: parsed.model,
        stream: true,
        keyHash,
        finishReason,
        usage: openAiUsage,
      };
      });
    } catch (err) {
      if (streamOpened && !finished) {
        // Check if retry or timeout or disconnect triggered abort
        if (err instanceof ProxyHttpError) {
          res.write(`data: ${JSON.stringify(openAiErrorEnvelope({ message: err.message, type: err.type, param: err.param, code: err.code }))}\n\n`);
          finished = true;
          res.end();
          return { status: err.status, model: parsed.model, stream: parsed.stream, keyHash, finishReason: err.code ?? 'error' };
        }
        if (timedOut) {
          stepLogger?.cancelled(turnId, 'Request timed out');
          if (activeConversation) {
            await abortActiveTurn(harness, activeConversation, activeSubmission?.id);
          }
          const errObj: OpenAiErrorBody = {
            message: 'Request timed out.',
            type: 'server_error',
            param: null,
            code: 'timeout',
          };
          if (!res.writableEnded && !res.destroyed) {
            res.write(`data: ${JSON.stringify(openAiErrorEnvelope(errObj))}\n\n`);
            finished = true;
            res.end();
          }
          return { status: 504, model: parsed.model, stream: parsed.stream, keyHash, finishReason: 'timeout' };
        }
        if (clientDisconnected) {
          stepLogger?.cancelled(turnId, 'Client disconnected / barge-in');
          if (activeConversation) {
            await abortActiveTurn(harness, activeConversation, activeSubmission?.id);
          }
          finished = true;
          if (!res.writableEnded && !res.destroyed) res.end();
          return { status: 499, model: parsed.model, stream: parsed.stream, keyHash, finishReason: 'client_disconnected' };
        }
        // Attempt retry aborted stream
        const retryErr: OpenAiErrorBody = {
          message: 'Upstream generation attempt failed and is retrying.',
          type: 'server_error',
          param: null,
          code: 'upstream_error',
        };
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(openAiErrorEnvelope(retryErr))}\n\n`);
          finished = true;
          res.end();
        }
        return { status: 502, model: parsed.model, stream: parsed.stream, keyHash, finishReason: 'retry_aborted_stream' };
      }

      if (timedOut) {
        if (activeConversation) {
          await abortActiveTurn(harness, activeConversation, activeSubmission?.id);
        }
        finished = true;
        sendOpenAiError(res, 504, {
          message: 'Request timed out.',
          type: 'server_error',
          code: 'timeout',
        });
        return { status: 504, model: parsed.model, stream: parsed.stream, keyHash, finishReason: 'timeout' };
      }

      if (clientDisconnected) {
        if (activeConversation) {
          await abortActiveTurn(harness, activeConversation, activeSubmission?.id);
        }
        finished = true;
        return { status: 499, model: parsed.model, stream: parsed.stream, keyHash, finishReason: 'client_disconnected' };
      }

      throw err;
    } finally {
      clearTimeout(timeoutTimer);
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      if (watch) {
        await watch.stop().catch(() => {});
      }
    }
  }

  return async function handleOpenAiProxy(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> {
    const startMs = Date.now();
    const method = req.method ?? 'GET';
    let status = 500;
    let model: string | undefined;
    let stream: boolean | undefined;
    let keyHash: string | undefined;
    let finishReason: string | undefined;
    let usage: OpenAiUsage | undefined;

    try {
      if (proxy.apiKey && !constantTimeBearerMatch(req.headers.authorization, proxy.apiKey)) {
        status = 401;
        finishReason = 'invalid_api_key';
        sendOpenAiError(
          res,
          401,
          {
            message: 'Invalid or missing API key.',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
          { 'WWW-Authenticate': 'Bearer' },
        );
        return;
      }

      if (path === '/v1/models' || path.startsWith('/v1/models/')) {
        const result = await handleModels(req, res, path);
        status = result.status;
        return;
      }

      if (path === '/v1/chat/completions') {
        const result = await handleChatCompletions(req, res);
        status = result.status;
        model = result.model;
        stream = result.stream;
        keyHash = result.keyHash;
        finishReason = result.finishReason;
        usage = result.usage;
        return;
      }

      status = 404;
      finishReason = 'not_found';
      sendOpenAiError(res, 404, {
        message: `Unknown endpoint '${path}'.`,
        type: 'invalid_request_error',
        code: 'not_found',
      });
    } catch (err) {
      if (err instanceof ProxyHttpError) {
        status = err.status;
        finishReason = err.code ?? 'invalid_request_error';
        sendOpenAiError(
          res,
          err.status,
          {
            message: err.message,
            type: err.type,
            param: err.param,
            code: err.code,
          },
          err.headers,
        );
      } else if (err instanceof SessionFailed) {
        status = 500;
        finishReason = 'storage_failed';
        sendOpenAiError(res, 500, {
          message: 'Storage session failed.',
          type: 'server_error',
          code: 'storage_failed',
        });
      } else {
        status = 500;
        finishReason = 'internal_error';
        sendOpenAiError(res, 500, {
          message: 'Internal server error.',
          type: 'server_error',
          code: 'internal_error',
        });
      }
    } finally {
      const durationMs = Date.now() - startMs;
      const summary = {
        event: 'openai_proxy_request',
        method,
        path,
        status,
        model: model ?? null,
        stream: stream ?? null,
        keyHash: keyHash ?? 'none',
        durationMs,
        finishReason: finishReason ?? null,
        usage: usage ?? null,
      };
      log(JSON.stringify(summary));
    }
  };
}
