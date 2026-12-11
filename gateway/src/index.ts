/**
 * Gateway entry point: single-process loopback HTTP server exposing `@earendil-works/pi-durable`
 * via OpenAI-compatible endpoints (`/v1/models`, `/v1/models/{id}`, `/v1/chat/completions`).
 *
 * Acquires an exclusive `InstanceLock` on the data directory, opens SQLite storage and the
 * `Harness`, runs startup stop-reconciliation and `harness.resume()`, and routes `/v1/*`
 * requests through the Host/Origin policy to `createOpenAiProxyHandler`.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createBrain, createFakeBrain, type Brain } from './brain.js';
import { ConfigError, LOOPBACK_HOST, describeConfig, loadConfig, loadDotEnv, resolveRootDir, type Config } from './config.js';
import { createOpenAiProxyHandler, sendOpenAiError } from './openai-proxy.js';
import { connectYouComMcp, DEFAULT_YOUCOM_MCP_URL, type YouComMcpHandle } from './mcp-youcom.js';
import { InstanceLock } from './session.js';
import { StepLogger } from './step-logger.js';
import { DisabledVoiceProvider, LocalSidecarVoiceProvider, type VoiceProvider } from './voice-provider.js';

const CTX = BACKGROUND_CONTEXT;

export interface GatewayOptions {
  readonly brain?: Brain;
  readonly voiceProvider?: VoiceProvider;
  readonly log?: (line: string) => void;
  readonly warn?: (line: string) => void;
}

export interface GatewayHandle {
  readonly port: number;
  readonly close: () => Promise<void>;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseFakeScript(): readonly string[] {
  const raw = process.env.FAKE_BRAIN_SCRIPT?.trim();
  if (!raw) return ['Fake brain ready.'];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') && parsed.length > 0) {
      return parsed;
    }
  } catch {
    // Fall through to the default script.
  }
  return ['Fake brain ready.'];
}

function jsonResponse(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Require an explicit Origin header only on state-changing `/api/*` requests.
 * Unchanged policy: `/v1/*` allows absent Origin (server-side SDKs and curl) while
 * still rejecting disallowed Origin headers when present.
 */
export function originRequiredFor(req: IncomingMessage, path: string): boolean {
  if (path.startsWith('/api/') && req.method !== undefined && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    return true;
  }
  return false;
}

/**
 * Verify that `Host` is a loopback address on the bound gateway port and that any
 * `Origin` header (when present or required) belongs to `allowedOrigins`.
 */
export function isRequestAllowed(
  req: IncomingMessage,
  expectedPort: number,
  allowedOrigins: readonly string[],
  requireOrigin = false,
): boolean {
  const host = req.headers.host ?? '';
  let hostname = '';
  let effectivePort = 80;
  try {
    const parsed = new URL(`http://${host}`);
    hostname = parsed.hostname;
    effectivePort = parsed.port === '' ? 80 : Number(parsed.port);
  } catch {
    return false;
  }
  const hostOk =
    (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]') &&
    effectivePort === expectedPort;
  if (!hostOk) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return !requireOrigin;
  return allowedOrigins.includes(origin);
}

function selectVoiceProvider(config: Config, override?: VoiceProvider): VoiceProvider {
  if (override) return override;
  if (config.voice.provider === 'none') return new DisabledVoiceProvider();
  return new LocalSidecarVoiceProvider(`http://${LOOPBACK_HOST}:${config.sidecarPort}`);
}

export async function startGateway(config: Config, options: GatewayOptions = {}): Promise<GatewayHandle> {
  const dataDir = dirname(config.storagePath);
  const lock = new InstanceLock(dataDir);
  lock.acquire();

  const stepLogger = new StepLogger({
    enabled: config.enableStepFeedback,
    logTranscripts: config.logTranscripts,
    logFilePath: join(dataDir, 'gateway.log'),
    secrets: [config.brain?.apiKey, config.proxy.apiKey, process.env.YOU_API_KEY],
    ...(options.log ? { stdout: options.log } : {}),
  });
  stepLogger.step('startup', 1, 3, 'Lock & SQLite initialized', { storagePath: config.storagePath });

  let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
  let harness: Harness | undefined;
  let mcpHandle: YouComMcpHandle | undefined;

  try {
    const brain: Brain =
      options.brain ??
      (config.profile === 'live' && config.brain
        ? createBrain(config)
        : createFakeBrain(parseFakeScript(), { delayMs: envInt('FAKE_BRAIN_DELAY_MS', 0) || undefined }));

    // Retained for parity with voice-enabled builds; `VOICE_PROVIDER=none` selects DisabledVoiceProvider.
    const _voice = selectVoiceProvider(config, options.voiceProvider);
    void _voice;

    const registry = createRegistry();
    const mcpUrlEnv = process.env.YOUCOM_MCP_URL?.trim();
    const isLocalLoopbackBrain =
      config.brain?.baseUrl.startsWith('http://127.0.0.1') ||
      config.brain?.baseUrl.startsWith('http://localhost');
    const mcpEnabled =
      mcpUrlEnv !== 'none' &&
      mcpUrlEnv !== 'off' &&
      (Boolean(mcpUrlEnv) || (config.profile === 'live' && !isLocalLoopbackBrain));
    if (mcpEnabled) {
      const mcpUrl = mcpUrlEnv || DEFAULT_YOUCOM_MCP_URL;
      try {
        mcpHandle = await connectYouComMcp(registry, { url: mcpUrl, stepLogger });
        stepLogger.step('startup', 2, 3, 'You.com MCP connected', {
          url: mcpHandle.url,
          tools: mcpHandle.toolNames,
        });
      } catch (error) {
        const warnFn = options.warn ?? ((line: string) => console.warn(line));
        warnFn(`You.com MCP unavailable (${mcpUrl}): ${(error as Error).message}`);
        stepLogger.step('startup', 2, 3, 'You.com MCP unavailable (continuing without search)');
      }
    } else {
      stepLogger.step('startup', 2, 3, 'You.com MCP skipped');
    }

    storage = await openNodeSqliteStorage(config.storagePath);
    harness = await Harness.open(storage, { models: brain.models, registry }, CTX);

    // Stop reconciliation before resume(): proxy turns abort directly on disconnect/timeout,
    // and in-flight turns remain resumable for restart recovery via harness.resume().
    harness.resume();

    const proxyHandler = createOpenAiProxyHandler({
      harness,
      brain,
      proxy: config.proxy,
      stepLogger,
      ...(options.log ? { log: options.log } : {}),
      ...(options.warn ? { warn: options.warn } : {}),
    });

    let boundPort = config.gatewayPort;
    const requestAllowed = (req: IncomingMessage, requireOrigin = false): boolean =>
      isRequestAllowed(req, boundPort, config.allowedOrigins, requireOrigin);

    const routeHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      if (!requestAllowed(req, originRequiredFor(req, path))) {
        if (path.startsWith('/v1/')) {
          sendOpenAiError(res, 403, {
            message: 'Host or Origin is not allowed.',
            type: 'permission_error',
            param: null,
            code: 'forbidden',
          });
        } else {
          jsonResponse(res, 403, { code: 'forbidden', message: 'Host or Origin is not allowed.' });
        }
        return;
      }

      if (path === '/v1/models' || path.startsWith('/v1/models/') || path === '/v1/chat/completions') {
        await proxyHandler(req, res, path);
        return;
      }

      if (path.startsWith('/v1/')) {
        sendOpenAiError(res, 404, {
          message: `Unknown OpenAI proxy path: ${path}`,
          type: 'invalid_request_error',
          param: null,
          code: 'not_found',
        });
        return;
      }

      jsonResponse(res, 404, { code: 'invalid_message', message: 'Unknown path.' });
    };

    const server = createServer((req, res) => {
      void routeHttp(req, res).catch((error: unknown) => {
        const code = (error as { code?: string })?.code ?? 'invalid_message';
        const status =
          code === 'forbidden' ? 403 : code === 'not_found' ? 404 : 400;
        if (!res.headersSent) {
          jsonResponse(res, status, { code, message: (error as Error).message ?? 'Request failed.' });
        }
      });
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(config.gatewayPort, LOOPBACK_HOST, () => {
        server.off('error', rejectPromise);
        resolvePromise();
      });
    });

    boundPort = (server.address() as { port: number }).port;
    stepLogger.step('startup', 3, 3, 'HTTP Server Ready', { url: `http://${LOOPBACK_HOST}:${boundPort}` });

    let closed = false;
    return {
      port: boundPort,
      close: async () => {
        if (closed) return;
        closed = true;
        await new Promise<void>((resolvePromise) => {
          server.close(() => resolvePromise());
          server.closeAllConnections();
        });
        await mcpHandle?.close().catch(() => undefined);
        await harness?.close(CTX).catch(() => undefined);
        lock.release();
      },
    };
  } catch (error) {
    await mcpHandle?.close().catch(() => undefined);
    await harness?.close(CTX).catch(() => undefined);
    lock.release();
    throw error;
  }
}

export async function main(): Promise<void> {
  const rootDir = resolveRootDir(process.env);
  loadDotEnv(rootDir);
  let config: Config;
  try {
    config = loadConfig(process.env, { rootDir });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      console.error('Every setting is documented in .env.example at the workspace root.');
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  if (!config.proxy.apiKey) {
    console.warn('Warning: PROXY_API_KEY is unset; /v1/* endpoints are open to loopback processes.');
  }

  const handle = await startGateway(config).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 2;
    return undefined;
  });
  if (!handle) return;

  console.log(
    `gateway listening on http://${LOOPBACK_HOST}:${handle.port} (${JSON.stringify(describeConfig(config))})`,
  );

  const shutdown = (): void => {
    void handle.close().finally(() => {
      process.exitCode = 0;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
