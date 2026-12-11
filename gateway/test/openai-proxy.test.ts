import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, LiveDoc, createRegistry, type ConversationId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createFakeBrain } from '../src/brain.js';
import { loadConfig, type Config, type Env } from '../src/config.js';
import { startGateway, type GatewayHandle } from '../src/index.js';
import {
  MAX_CHAT_BODY_BYTES,
  classifyUpstreamError,
  mapFinishReason,
  normalizeMessages,
  planTurn,
  toOpenAiUsage,
} from '../src/openai-proxy.js';
import { DisabledVoiceProvider, FakeVoiceProvider, VoiceProviderError } from '../src/voice-provider.js';
import { startFakeProxy, type FakeProxyHandle } from './helpers/fake-proxy.js';

const CTX = BACKGROUND_CONTEXT;
const GATEWAY_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function makeTempDir(prefix = 'vpd-proxy-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function getFreePorts(count: 2): Promise<[number, number]>;
async function getFreePorts(count: number): Promise<number[]>;
async function getFreePorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer();
      srv.once('error', rejectPort);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as { port: number };
        const p = addr.port;
        srv.close(() => resolvePort(p));
      });
    });
    ports.push(port);
  }
  return ports;
}

function makeTestConfig(
  dataDir: string,
  ports: { gatewayPort: number; sidecarPort: number },
  overrides: Env = {},
): Config {
  return loadConfig(
    {
      PROFILE: 'fake',
      VOICE_PROVIDER: 'none',
      GATEWAY_PORT: String(ports.gatewayPort),
      SIDECAR_PORT: String(ports.sidecarPort),
      STORAGE_PATH: join(dataDir, 'harness.sqlite'),
      SOURCE_STORE_PATH: join(dataDir, 'sources'),
      SOURCE_INDEX_PATH: join(dataDir, 'source-index.sqlite'),
      ...overrides,
    },
    { rootDir: dataDir },
  );
}

interface RawHttpResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

interface ParsedSse {
  readonly events: unknown[];
  readonly doneCount: number;
  readonly raw: string;
}

function parseSseBody(raw: string): ParsedSse {
  const events: unknown[] = [];
  let doneCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') {
      doneCount += 1;
    } else {
      events.push(JSON.parse(data));
    }
  }
  return { events, doneCount, raw };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe('openai-proxy pure helpers', () => {
  it('normalizes messages and rejects invalid shapes', () => {
    const normalized = normalizeMessages([
      { role: 'system', content: 'Be brief.' },
      { role: 'developer', content: [{ type: 'text', text: 'Use plain text.' }] },
      { role: 'user', content: 'Hi' },
    ]);
    assert.equal(normalized.instructions, 'Be brief.\n\nUse plain text.');
    assert.deepEqual(normalized.messages, [{ role: 'user', content: 'Hi' }]);

    assert.throws(
      () =>
        normalizeMessages([
          { role: 'user', content: 'Hi' },
          { role: 'system', content: 'Late system' },
          { role: 'user', content: 'Again' },
        ]),
      /System message must be at the beginning of the conversation/,
    );
  });

  it('plans turns according to reconciliation rules', () => {
    const c = [{ role: 'user' as const, content: 'Hello' }];
    assert.equal(planTurn([], c, false).action, 'extend');
    assert.equal(planTurn([{ role: 'user', content: 'Other' }], c, false).action, 'diverged');
    assert.equal(planTurn([{ role: 'user', content: 'Hello' }], c, true).action, 'attach');
    assert.equal(planTurn([{ role: 'user', content: 'Hello' }], c, false).action, 'continue');
    const replay = planTurn(
      [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'World' },
      ],
      c,
      false,
    );
    assert.equal(replay.action, 'replay');
  });

  it('maps finishReason and OpenAI usage', () => {
    assert.equal(mapFinishReason('stop'), 'stop');
    assert.equal(mapFinishReason('length'), 'length');
    assert.deepEqual(
      toOpenAiUsage({
        input: 10,
        output: 5,
        cacheRead: 3,
        cacheWrite: 2,
      }),
      {
        prompt_tokens: 15,
        completion_tokens: 5,
        total_tokens: 20,
        prompt_tokens_details: { cached_tokens: 3 },
      },
    );
  });
});

describe('openai-proxy integration (19 cases)', () => {
  it('1-3: models, non-streaming, and streaming responses', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const brain = createFakeBrain(['Hello from fake brain!']);
    const config = makeTestConfig(dir, { gatewayPort, sidecarPort });
    const gw = await startGateway(config, { brain, voiceProvider: new FakeVoiceProvider() });

    try {
      // 1. GET /v1/models and GET /v1/models/{id}
      const modelsRes = await fetch(`http://127.0.0.1:${gw.port}/v1/models`);
      assert.equal(modelsRes.status, 200);
      const modelsBody = (await modelsRes.json()) as {
        object: string;
        data: Array<{ id: string; object: string; created: number; owned_by: string }>;
      };
      assert.equal(modelsBody.object, 'list');
      assert.equal(modelsBody.data.length, 1);
      const servedModel = modelsBody.data[0]!;
      assert.equal(servedModel.id, brain.model.modelId);
      assert.equal(servedModel.object, 'model');
      assert.equal(typeof servedModel.created, 'number');

      const getModelOk = await fetch(`http://127.0.0.1:${gw.port}/v1/models/${encodeURIComponent(servedModel.id)}`);
      assert.equal(getModelOk.status, 200);

      const getModelMissing = await fetch(`http://127.0.0.1:${gw.port}/v1/models/no-such-model`);
      assert.equal(getModelMissing.status, 404);
      const missingErr = (await getModelMissing.json()) as { error: { code: string; type: string } };
      assert.equal(missingErr.error.code, 'model_not_found');

      // 2. Non-streaming response
      const chatRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: servedModel.id,
          messages: [{ role: 'user', content: 'Hi there' }],
          stream: false,
        }),
      });
      assert.equal(chatRes.status, 200);
      assert.ok(chatRes.headers.get('x-conversation-id'));
      const chatBody = (await chatRes.json()) as {
        id: string;
        object: string;
        model: string;
        choices: Array<{ index: number; message: { role: string; content: string }; finish_reason: string }>;
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      };
      assert.equal(chatBody.object, 'chat.completion');
      assert.equal(chatBody.model, servedModel.id);
      assert.equal(chatBody.choices[0]?.message.role, 'assistant');
      assert.equal(chatBody.choices[0]?.message.content, 'Hello from fake brain!');
      assert.equal(chatBody.choices[0]?.finish_reason, 'stop');
      assert.equal(typeof chatBody.usage.total_tokens, 'number');

      // 3a. Streaming without include_usage
      brain.faux.setResponses([() => Promise.resolve({
        role: 'assistant',
        content: [{ type: 'text', text: 'Streamed reply one.' }],
        api: 'faux-api',
        provider: brain.model.provider,
        model: brain.model.modelId,
        usage: {
          input: 5,
          output: 4,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 9,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      })]);

      const streamRes1 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: servedModel.id,
          messages: [{ role: 'user', content: 'Stream 1' }],
          stream: true,
        }),
      });
      assert.equal(streamRes1.status, 200);
      const sse1 = parseSseBody(await streamRes1.text());
      assert.equal(sse1.doneCount, 1);
      const chunks1 = sse1.events as Array<{
        choices: Array<{ delta: { role?: string; content?: string }; finish_reason: string | null }>;
        usage?: unknown;
      }>;
      assert.equal(chunks1[0]?.choices[0]?.delta.role, 'assistant');
      const fullText1 = chunks1.map((c) => c.choices[0]?.delta.content ?? '').join('');
      assert.equal(fullText1, 'Streamed reply one.');
      const finishChunks1 = chunks1.filter((c) => c.choices[0]?.finish_reason !== null);
      assert.equal(finishChunks1.length, 1);
      assert.equal(finishChunks1[0]?.choices[0]?.finish_reason, 'stop');
      assert.equal(chunks1.some((c) => c.usage !== undefined), false);

      // 3b. Streaming with include_usage: true
      brain.faux.setResponses([() => Promise.resolve({
        role: 'assistant',
        content: [{ type: 'text', text: 'Streamed reply two.' }],
        api: 'faux-api',
        provider: brain.model.provider,
        model: brain.model.modelId,
        usage: {
          input: 7,
          output: 6,
          cacheRead: 2,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      })]);

      const streamRes2 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: servedModel.id,
          messages: [{ role: 'user', content: 'Stream 2' }],
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
      assert.equal(streamRes2.status, 200);
      const sse2 = parseSseBody(await streamRes2.text());
      assert.equal(sse2.doneCount, 1);
      const chunks2 = sse2.events as Array<{
        choices: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      }>;
      const fullText2 = chunks2.map((c) => c.choices[0]?.delta?.content ?? '').join('');
      assert.equal(fullText2, 'Streamed reply two.');
      const usageChunk = chunks2.at(-1);
      assert.deepEqual(usageChunk?.choices, []);
      assert.ok((usageChunk?.usage?.prompt_tokens ?? 0) > 0);
      assert.ok((usageChunk?.usage?.completion_tokens ?? 0) > 0);
      assert.equal(
        usageChunk?.usage?.total_tokens,
        (usageChunk?.usage?.prompt_tokens ?? 0) + (usageChunk?.usage?.completion_tokens ?? 0),
      );
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4: errors carry the OpenAI envelope', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const brain = createFakeBrain(['unused']);
    const config = makeTestConfig(dir, { gatewayPort, sidecarPort });
    const gw = await startGateway(config, { brain, voiceProvider: new FakeVoiceProvider() });
    const modelId = brain.model.modelId;

    try {
      const cases: Array<{
        name: string;
        method?: string;
        body: string;
        expectedStatus: number;
        expectedCode?: string;
        expectedMsgSubstr?: string;
      }> = [
        { name: 'malformed JSON', body: '{bad json', expectedStatus: 400 },
        { name: 'missing messages', body: JSON.stringify({ model: modelId }), expectedStatus: 400 },
        {
          name: 'last message not user',
          body: JSON.stringify({ model: modelId, messages: [{ role: 'assistant', content: 'hi' }] }),
          expectedStatus: 400,
        },
        {
          name: 'tools rejected',
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [{ type: 'function', function: { name: 'foo' } }],
          }),
          expectedStatus: 400,
          expectedCode: 'unsupported_parameter',
        },
        {
          name: 'mid-history system',
          body: JSON.stringify({
            model: modelId,
            messages: [
              { role: 'user', content: 'hi' },
              { role: 'system', content: 'mid' },
              { role: 'user', content: 'next' },
            ],
          }),
          expectedStatus: 400,
          expectedMsgSubstr: 'System message must be at the beginning of the conversation',
        },
        {
          name: 'image part rejected',
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] }],
          }),
          expectedStatus: 400,
        },
        {
          name: 'oversize body',
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: 'x'.repeat(MAX_CHAT_BODY_BYTES + 100) }],
          }),
          expectedStatus: 413,
          expectedCode: 'request_too_large',
        },
        {
          name: 'wrong method',
          method: 'GET',
          body: '',
          expectedStatus: 405,
          expectedCode: 'method_not_allowed',
        },
      ];

      for (const c of cases) {
        const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
          method: c.method ?? 'POST',
          headers: { 'content-type': 'application/json' },
          ...(c.method === 'GET' ? {} : { body: c.body }),
        });
        assert.equal(res.status, c.expectedStatus, `${c.name}: status`);
        const json = (await res.json()) as {
          error?: { message: string; type: string; param: string | null; code: string | null };
        };
        assert.ok(json.error, `${c.name}: error envelope missing`);
        assert.equal(typeof json.error.message, 'string', `${c.name}: message`);
        assert.equal(typeof json.error.type, 'string', `${c.name}: type`);
        if (c.expectedCode) assert.equal(json.error.code, c.expectedCode, `${c.name}: code`);
        if (c.expectedMsgSubstr) {
          assert.ok(json.error.message.includes(c.expectedMsgSubstr), `${c.name}: message substring`);
        }
      }
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5-6: Host/Origin policy and PROXY_API_KEY auth', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const brain = createFakeBrain(['ok']);
    const config = makeTestConfig(dir, { gatewayPort, sidecarPort }, { PROXY_API_KEY: 'secret-proxy-key' });
    const gw = await startGateway(config, { brain, voiceProvider: new FakeVoiceProvider() });

    try {
      // 5. Host/Origin policy
      const badHost = await rawHttpRequest({
        port: gw.port,
        method: 'GET',
        path: '/v1/models',
        headers: { Host: `evil.example.com:${gw.port}` },
      });
      assert.equal(badHost.status, 403);
      assert.equal((JSON.parse(badHost.body) as { error: { code: string } }).error.code, 'forbidden');

      const wrongPortHost = await rawHttpRequest({
        port: gw.port,
        method: 'GET',
        path: '/v1/models',
        headers: { Host: `127.0.0.1:${gw.port + 1}` },
      });
      assert.equal(wrongPortHost.status, 403);

      const badOrigin = await rawHttpRequest({
        port: gw.port,
        method: 'GET',
        path: '/v1/models',
        headers: { Host: `127.0.0.1:${gw.port}`, Origin: 'https://evil.example.com' },
      });
      assert.equal(badOrigin.status, 403);

      // 6. Auth with PROXY_API_KEY
      const noAuth = await fetch(`http://127.0.0.1:${gw.port}/v1/models`);
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');
      assert.equal(((await noAuth.json()) as { error: { code: string } }).error.code, 'invalid_api_key');

      const wrongAuth = await fetch(`http://127.0.0.1:${gw.port}/v1/models`, {
        headers: { authorization: 'Bearer wrong-key' },
      });
      assert.equal(wrongAuth.status, 401);

      const rightAuth = await fetch(`http://127.0.0.1:${gw.port}/v1/models`, {
        headers: { authorization: 'Bearer secret-proxy-key' },
      });
      assert.equal(rightAuth.status, 200);
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('7-11: conversation keys, replay, divergence, anonymous isolation, and system instructions', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const fakeProxy = await startFakeProxy();
    const modelId = 'test/model-a';
    const config = makeTestConfig(
      dir,
      { gatewayPort, sidecarPort },
      {
        PROFILE: 'live',
        VOICE_PROVIDER: 'none',
        BRAIN_BASE_URL: fakeProxy.baseUrl,
        BRAIN_API: 'chat-completions',
        BRAIN_API_KEY: 'upstream-key',
        BRAIN_MODEL: modelId,
      },
    );
    const gw = await startGateway(config);

    try {
      fakeProxy.enqueue(
        { kind: 'stream', chunks: ['Answer 1'] },
        { kind: 'stream', chunks: ['Answer 2'] },
        { kind: 'stream', chunks: ['Answer edited'] },
        { kind: 'stream', chunks: ['Answer new chat'] },
        { kind: 'stream', chunks: ['Anon 1'] },
        { kind: 'stream', chunks: ['Anon 2'] },
      );

      // 11 & 7: Turn 1 with leading system message under key "conv-alpha"
      const t1 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-alpha' },
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: 'system', content: 'You are a pirate.' },
            { role: 'user', content: 'Hello' },
          ],
        }),
      });
      assert.equal(t1.status, 200);
      const conv1 = t1.headers.get('x-conversation-id');
      assert.ok(conv1);
      const body1 = (await t1.json()) as { id: string; choices: Array<{ message: { content: string } }> };
      assert.equal(body1.choices[0]?.message.content, 'Answer 1');
      assert.equal(fakeProxy.requests.length, 1);

      // Verify system instruction reached upstream
      const upstreamMsgs1 = fakeProxy.requests[0]?.body.messages as Array<{ role: string; content: string }>;
      assert.equal(upstreamMsgs1[0]?.role, 'system');
      assert.ok(upstreamMsgs1[0]?.content.includes('You are a pirate.'));

      // 8. Exact repeat replays without a new model request
      const repeat = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-alpha' },
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: 'system', content: 'You are a pirate.' },
            { role: 'user', content: 'Hello' },
          ],
        }),
      });
      assert.equal(repeat.status, 200);
      assert.equal(repeat.headers.get('x-conversation-id'), conv1);
      const repeatBody = (await repeat.json()) as { id: string; choices: Array<{ message: { content: string } }> };
      assert.equal(repeatBody.id, body1.id);
      assert.equal(repeatBody.choices[0]?.message.content, 'Answer 1');
      assert.equal(fakeProxy.requests.length, 1);

      // 7. Turn 2 extends the same conversation ID with 1 new model request
      const t2 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-alpha' },
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: 'system', content: 'You are a pirate.' },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Answer 1' },
            { role: 'user', content: 'How are you?' },
          ],
        }),
      });
      assert.equal(t2.status, 200);
      assert.equal(t2.headers.get('x-conversation-id'), conv1);
      const body2 = (await t2.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(body2.choices[0]?.message.content, 'Answer 2');
      assert.equal(fakeProxy.requests.length, 2);

      // 9a. Edited history produces a new conversation ID
      const edited = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-alpha' },
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: 'system', content: 'You are a pirate.' },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Different prior answer' },
            { role: 'user', content: 'How are you?' },
          ],
        }),
      });
      assert.equal(edited.status, 200);
      const convEdited = edited.headers.get('x-conversation-id');
      assert.ok(convEdited);
      assert.notEqual(convEdited, conv1);

      // 9b. New chat under the same key produces a new conversation ID
      const newChat = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-alpha' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Fresh topic' }],
        }),
      });
      assert.equal(newChat.status, 200);
      const convNew = newChat.headers.get('x-conversation-id');
      assert.ok(convNew);
      assert.notEqual(convNew, convEdited);

      // 10. Without a key, two requests with the same first message get separate conversations
      const anon1 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Same first' }] }),
      });
      const anon2 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Same first' }] }),
      });
      assert.equal(anon1.status, 200);
      assert.equal(anon2.status, 200);
      assert.notEqual(anon1.headers.get('x-conversation-id'), anon2.headers.get('x-conversation-id'));
    } finally {
      await gw.close();
      await fakeProxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('12: concurrency cap returns 429 with Retry-After', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const brain = createFakeBrain(['Slow reply', 'Second'], { delayMs: 400 });
    const config = makeTestConfig(
      dir,
      { gatewayPort, sidecarPort },
      { PROXY_MAX_CONCURRENT_REQUESTS: '1' },
    );
    const gw = await startGateway(config, { brain, voiceProvider: new FakeVoiceProvider() });

    try {
      const p1 = fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: brain.model.modelId, messages: [{ role: 'user', content: 'Req 1' }] }),
      });

      await new Promise((r) => setTimeout(r, 50));

      const p2 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: brain.model.modelId, messages: [{ role: 'user', content: 'Req 2' }] }),
      });
      assert.equal(p2.status, 429);
      assert.ok(p2.headers.get('retry-after'));
      const err = (await p2.json()) as { error: { code: string; type: string } };
      assert.equal(err.error.code, 'rate_limit_exceeded');
      assert.equal(err.error.type, 'rate_limit_error');

      const r1 = await p1;
      assert.equal(r1.status, 200);
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('13-14: disconnect mid-stream aborts run; disconnect after completion replays', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const fakeProxy = await startFakeProxy();
    const modelId = 'test/disconnect';
    const config = makeTestConfig(
      dir,
      { gatewayPort, sidecarPort },
      {
        PROFILE: 'live',
        VOICE_PROVIDER: 'none',
        BRAIN_BASE_URL: fakeProxy.baseUrl,
        BRAIN_API: 'chat-completions',
        BRAIN_API_KEY: 'upstream-key',
        BRAIN_MODEL: modelId,
      },
    );
    const gw = await startGateway(config);

    let abortedConvId = '';
    try {
      fakeProxy.enqueue(
        { kind: 'stream', chunks: ['Part 1 ', 'Part 2'], chunkDelayMs: 600 },
        { kind: 'stream', chunks: ['Recovered ok'] },
        { kind: 'stream', chunks: ['Done fast'] },
      );

      // 13. Disconnect mid-stream
      abortedConvId = await new Promise<string>((resolveConv, rejectConv) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: gw.port,
            method: 'POST',
            path: '/v1/chat/completions',
            headers: {
              'content-type': 'application/json',
              'x-conversation-id': 'conv-abort',
            },
          },
          (res) => {
            const convId = String(res.headers['x-conversation-id'] ?? '');
            res.once('data', () => {
              // Wait until upstream actually received the request, then destroy client socket.
              void waitFor(() => fakeProxy.requests.length >= 1).then(() => {
                req.destroy();
                resolveConv(convId);
              });
            });
          },
        );
        req.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') rejectConv(err);
        });
        req.write(
          JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: 'Abort me' }],
            stream: true,
          }),
        );
        req.end();
      });

      // Give gateway a moment to abort and settle idle
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(fakeProxy.requests.length, 1);

      // Next request succeeds
      const nextRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-abort' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Fresh turn after abort' }],
        }),
      });
      assert.equal(nextRes.status, 200);
      assert.equal(fakeProxy.requests.length, 2);

      // 14. Disconnect after completion does not abort; answer replays
      const doneRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-done' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Finish normally' }],
        }),
      });
      assert.equal(doneRes.status, 200);
      const doneBody = (await doneRes.json()) as { id: string; choices: Array<{ message: { content: string } }> };
      assert.equal(doneBody.choices[0]?.message.content, 'Done fast');
      assert.equal(fakeProxy.requests.length, 3);

      const replayRes = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-done' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Finish normally' }],
        }),
      });
      assert.equal(replayRes.status, 200);
      const replayBody = (await replayRes.json()) as { id: string; choices: Array<{ message: { content: string } }> };
      assert.equal(replayBody.id, doneBody.id);
      assert.equal(fakeProxy.requests.length, 3);
    } finally {
      await gw.close();
      await fakeProxy.close();
    }

    // Verify in persisted SQLite harness that the aborted conversation recorded runFailure.reason === 'aborted'
    const storage = await openNodeSqliteStorage(join(dir, 'harness.sqlite'));
    const harness = await Harness.open(
      storage,
      { models: createFakeBrain([]).models, registry: createRegistry() },
      CTX,
    );
    try {
      const conv = await harness.conversation(Number(abortedConvId) as ConversationId, CTX);
      assert.ok(conv, 'Expected aborted conversation to exist');
      const live = await harness.snapshot(LiveDoc, conv.id, CTX);
      assert.equal(live?.runFailure?.reason, 'aborted');
    } finally {
      await harness.close(CTX);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('15: request timeout returns 504 and aborts the run', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const brain = createFakeBrain(['Too slow'], { delayMs: 2500 });
    const config = makeTestConfig(
      dir,
      { gatewayPort, sidecarPort },
      { PROXY_REQUEST_TIMEOUT_MS: '1000' },
    );
    const gw = await startGateway(config, { brain, voiceProvider: new FakeVoiceProvider() });

    try {
      const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: brain.model.modelId, messages: [{ role: 'user', content: 'Timeout' }] }),
      });
      assert.equal(res.status, 504);
      const err = (await res.json()) as { error: { code: string; type: string } };
      assert.equal(err.error.code, 'timeout');
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('16: kill gateway mid-run and restart on same data directory recovers cleanly', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const fakeProxy = await startFakeProxy();
    const modelId = 'test/recovery';

    // First upstream call stays open long enough to SIGKILL the gateway; second finishes cleanly
    fakeProxy.enqueue(
      { kind: 'stream', chunks: ['Partial', 'Rest'], chunkDelayMs: 1500 },
      { kind: 'stream', chunks: ['Recovered answer'] },
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PROFILE: 'live',
      VOICE_PROVIDER: 'none',
      BRAIN_BASE_URL: fakeProxy.baseUrl,
      BRAIN_API: 'chat-completions',
      BRAIN_API_KEY: 'upstream-key',
      BRAIN_MODEL: modelId,
      PROXY_API_KEY: '',
      GATEWAY_PORT: String(gatewayPort),
      SIDECAR_PORT: String(sidecarPort),
      STORAGE_PATH: join(dir, 'harness.sqlite'),
      SOURCE_STORE_PATH: join(dir, 'sources'),
      SOURCE_INDEX_PATH: join(dir, 'source-index.sqlite'),
    };

    const child = spawn(process.execPath, [join(GATEWAY_ROOT, 'dist', 'index.js')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      await waitFor(() => stdout.includes('gateway listening on'), 8000);

      // Start an in-flight request that will be interrupted by SIGKILL
      const reqPromise = fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-recover' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Survive crash' }],
          stream: false,
        }),
      }).catch(() => undefined);

      await waitFor(() => fakeProxy.requests.length >= 1, 5000);
      child.kill('SIGKILL');
      await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      await reqPromise;

      // Restart gateway on the same data directory
      const config = makeTestConfig(dir, { gatewayPort, sidecarPort }, {
        PROFILE: 'live',
        VOICE_PROVIDER: 'none',
        BRAIN_BASE_URL: fakeProxy.baseUrl,
        BRAIN_API: 'chat-completions',
        BRAIN_API_KEY: 'upstream-key',
        BRAIN_MODEL: modelId,
      });
      const gw2 = await startGateway(config);
      try {
        const retryRes = await fetch(`http://127.0.0.1:${gw2.port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-recover' },
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: 'Survive crash' }],
            stream: false,
          }),
        });
        assert.equal(retryRes.status, 200);
        const body = (await retryRes.json()) as { choices: Array<{ message: { content: string } }> };
        assert.equal(body.choices[0]?.message.content, 'Recovered answer');
        assert.equal(fakeProxy.requests.length, 2);
      } finally {
        await gw2.close();
      }
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await fakeProxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('17: retried attempt ends stream with SSE error and no [DONE]', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const fakeProxy = await startFakeProxy();
    const modelId = 'test/retry-sse';
    const config = makeTestConfig(
      dir,
      { gatewayPort, sidecarPort },
      {
        PROFILE: 'live',
        VOICE_PROVIDER: 'none',
        BRAIN_BASE_URL: fakeProxy.baseUrl,
        BRAIN_API: 'chat-completions',
        BRAIN_API_KEY: 'upstream-key',
        BRAIN_MODEL: modelId,
      },
    );
    const gw = await startGateway(config);

    try {
      fakeProxy.enqueue(
        { kind: 'drop_mid_stream', partialText: 'First attempt partial', delayBeforeDropMs: 120 },
        { kind: 'stream', chunks: ['Second attempt complete'] },
      );

      const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conversation-id': 'conv-retry' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Trigger retry' }],
          stream: true,
        }),
      });
      assert.equal(res.status, 200);
      const sse = parseSseBody(await res.text());
      assert.equal(sse.doneCount, 0);
      const errEvent = sse.events.find(
        (ev): ev is { error: { code: string; message: string } } =>
          typeof ev === 'object' && ev !== null && 'error' in ev,
      );
      assert.ok(errEvent, 'Expected an SSE error event on attempt change');
      assert.equal(errEvent.error.code, 'upstream_error');
    } finally {
      await gw.close();
      await fakeProxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('18: PROFILE=live with VOICE_PROVIDER=none boots with brain settings only and DisabledVoiceProvider rejects', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const fakeProxy = await startFakeProxy();
    const modelId = 'test/voice-none';
    const config = makeTestConfig(
      dir,
      { gatewayPort, sidecarPort },
      {
        PROFILE: 'live',
        VOICE_PROVIDER: 'none',
        BRAIN_BASE_URL: fakeProxy.baseUrl,
        BRAIN_API: 'chat-completions',
        BRAIN_API_KEY: 'upstream-key',
        BRAIN_MODEL: modelId,
      },
    );
    const gw = await startGateway(config);

    try {
      const modelsRes = await fetch(`http://127.0.0.1:${gw.port}/v1/models`);
      assert.equal(modelsRes.status, 200);

      const disabled = new DisabledVoiceProvider();
      await assert.rejects(
        () => disabled.transcribe(new Uint8Array([1, 2, 3]), new AbortController().signal),
        (err: unknown) => err instanceof VoiceProviderError && err.code === 'voice_disabled',
      );
      await assert.rejects(
        () => disabled.speak('hello', new AbortController().signal),
        (err: unknown) => err instanceof VoiceProviderError && err.code === 'voice_disabled',
      );
    } finally {
      await gw.close();
      await fakeProxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('19: request logs contain no message content and no key', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const brain = createFakeBrain(['SECRET_ASSISTANT_REPLY']);
    const logs: string[] = [];
    const warnings: string[] = [];
    const proxyKey = 'SUPER_SECRET_PROXY_KEY_123';
    const config = makeTestConfig(
      dir,
      { gatewayPort, sidecarPort },
      { PROXY_API_KEY: proxyKey },
    );
    const gw = await startGateway(config, {
      brain,
      voiceProvider: new FakeVoiceProvider(),
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
    });

    try {
      const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proxyKey}`,
          'x-conversation-id': 'conv-secret-id-xyz',
        },
        body: JSON.stringify({
          model: brain.model.modelId,
          messages: [{ role: 'user', content: 'SECRET_USER_PROMPT_XYZ' }],
        }),
      });
      assert.equal(res.status, 200);
      assert.ok(logs.length >= 1);
      const joined = [...logs, ...warnings].join('\n');
      assert.equal(joined.includes('SECRET_USER_PROMPT_XYZ'), false);
      assert.equal(joined.includes('SECRET_ASSISTANT_REPLY'), false);
      assert.equal(joined.includes(proxyKey), false);
      assert.equal(joined.includes('conv-secret-id-xyz'), false);
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('20: classifies upstream errors (fail_fast vs immediate_fallback vs retry_primary)', () => {
    assert.equal(classifyUpstreamError('model_error', 'HTTP 401 Unauthorized'), 'fail_fast');
    assert.equal(classifyUpstreamError('model_error', '403 Forbidden'), 'fail_fast');
    assert.equal(classifyUpstreamError('no_model', ''), 'fail_fast');
    assert.equal(classifyUpstreamError('model_error', '429 Too Many Requests'), 'immediate_fallback');
    assert.equal(classifyUpstreamError('model_error', '502 Bad Gateway'), 'retry_primary');
  });

  it('21: retries transparently before first token (sentLength === 0) without aborting stream', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const fakeProxy = await startFakeProxy();
    const modelId = 'test/retry-zero';

    // First attempt returns 502 before emitting text; pi-durable retries and second attempt succeeds.
    fakeProxy.enqueue(
      { kind: 'http_error', status: 502, message: 'Bad Gateway' },
      { kind: 'stream', chunks: ['Recovered ', 'seamlessly!'] },
    );

    const config = makeTestConfig(dir, { gatewayPort, sidecarPort }, {
      PROFILE: 'live',
      VOICE_PROVIDER: 'none',
      BRAIN_BASE_URL: fakeProxy.baseUrl,
      BRAIN_API: 'chat-completions',
      BRAIN_API_KEY: 'upstream-key',
      BRAIN_MODEL: modelId,
    });
    const gw = await startGateway(config);
    try {
      const res = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-turn-id': 'turn-retry-ok' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Say hi' }],
          stream: true,
        }),
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.equal(raw.includes('"error"'), false);
      assert.equal(raw.includes('Recovered '), true);
      assert.equal(raw.includes('seamlessly!'), true);
      assert.equal(raw.includes('data: [DONE]'), true);
      assert.equal(fakeProxy.requests.length, 2);
    } finally {
      await gw.close();
      await fakeProxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('22-23: non-sticky fallback on 429 restores primary model on next turn; dual failure ends cleanly', async () => {
    const dir = makeTempDir();
    const [gatewayPort, sidecarPort] = await getFreePorts(2);
    const fakeProxy = await startFakeProxy();
    const primaryModel = 'test/primary-free';
    const fallbackModel = 'test/fallback-pro';
    const logs: string[] = [];

    // Turn 1: primary fails with 429 -> falls back to fallbackModel -> succeeds.
    // Turn 2: verifies next turn starts on primaryModel again and succeeds!
    // Turn 3: both primary and fallback fail -> clean SSE error frame, no [DONE].
    fakeProxy.enqueue(
      { kind: 'http_error', status: 429, message: '429 Rate Limit' },
      { kind: 'stream', chunks: ['Fallback ', 'answer'] },
      { kind: 'stream', chunks: ['Primary ', 'restored'] },
      { kind: 'http_error', status: 429, message: '429 Rate Limit' },
    );
    fakeProxy.setHandler(() => ({ kind: 'http_error', status: 400, message: 'Fallback also down' }));

    const config = makeTestConfig(dir, { gatewayPort, sidecarPort }, {
      PROFILE: 'live',
      VOICE_PROVIDER: 'none',
      BRAIN_BASE_URL: fakeProxy.baseUrl,
      BRAIN_API: 'chat-completions',
      BRAIN_API_KEY: 'upstream-key',
      BRAIN_MODEL: primaryModel,
      BRAIN_FALLBACK_MODEL: fallbackModel,
      BRAIN_PRIMARY_TIMEOUT_MS: '5000',
    });
    const gw = await startGateway(config, { log: (line) => logs.push(line) });
    try {
      // Turn 1
      const res1 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-conversation-id': 'conv-fb',
          'x-turn-id': 'turn-fb-1',
        },
        body: JSON.stringify({
          model: primaryModel,
          messages: [{ role: 'user', content: 'Turn 1' }],
          stream: true,
        }),
      });
      assert.equal(res1.status, 200);
      const raw1 = await res1.text();
      assert.equal(raw1.includes('Fallback '), true);
      assert.equal(raw1.includes('answer'), true);
      assert.equal(raw1.includes('data: [DONE]'), true);
      assert.equal((fakeProxy.requests[1]?.body as { model?: string })?.model, fallbackModel);

      // Turn 2: non-sticky -> must use primaryModel again
      const res2 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-conversation-id': 'conv-fb',
          'x-turn-id': 'turn-fb-2',
        },
        body: JSON.stringify({
          model: primaryModel,
          messages: [
            { role: 'user', content: 'Turn 1' },
            { role: 'assistant', content: 'Fallback answer' },
            { role: 'user', content: 'Turn 2' },
          ],
          stream: true,
        }),
      });
      assert.equal(res2.status, 200);
      const raw2 = await res2.text();
      assert.equal(raw2.includes('Primary '), true);
      assert.equal(raw2.includes('restored'), true);
      assert.equal((fakeProxy.requests[2]?.body as { model?: string })?.model, primaryModel);

      // Verify X-Turn-Id correlation and Step 7/10 skipped in step logs
      const logText = logs.join('\n');
      assert.equal(logText.includes('[turn-fb-2]'), true);
      assert.equal(logText.includes('[Step 7/10] [turn-fb-2] You.com MCP Tools (skipped)'), true);

      // Turn 3: dual failure ends cleanly with SSE error and no [DONE]
      const res3 = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-conversation-id': 'conv-fb-dual',
          'x-turn-id': 'turn-fb-3',
        },
        body: JSON.stringify({
          model: primaryModel,
          messages: [{ role: 'user', content: 'Turn 3' }],
          stream: true,
        }),
      });
      assert.equal(res3.status, 200);
      const raw3 = await res3.text();
      assert.equal(raw3.includes('"error"'), true);
      assert.equal(raw3.includes('data: [DONE]'), false);
    } finally {
      await gw.close();
      await fakeProxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
