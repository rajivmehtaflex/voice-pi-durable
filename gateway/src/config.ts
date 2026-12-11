/**
 * Gateway configuration, read from the environment after the root `.env` is loaded, when present.
 *
 * Two profiles exist. `fake` needs no credentials, network, or Metal: it pairs a scripted brain with a
 * fake voice sidecar (or `none`), and is what headless tests run on. `live` requires the brain proxy
 * settings and either the pinned local Omni snapshot or `VOICE_PROVIDER=none`.
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelThinkingLevel, OpenAICompletionsCompat, OpenAIResponsesCompat } from '@earendil-works/pi-ai';

export type Profile = 'fake' | 'live';
/** The pi-ai API behind each `BRAIN_API` value. */
export type BrainApi = 'openai-completions' | 'openai-responses';
export type VoiceProvider = 'fake' | 'local-omni' | 'none';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type Env = Readonly<Record<string, string | undefined>>;

const BRAIN_APIS: Readonly<Record<string, BrainApi>> = {
  'chat-completions': 'openai-completions',
  responses: 'openai-responses',
};
const THINKING_LEVELS: readonly ModelThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
export const VOICE_PROVIDERS: readonly VoiceProvider[] = ['fake', 'local-omni', 'none'];

/** Files a complete LFM3-Omni snapshot needs besides the weights: the tokenizer and the speech codec. */
const OMNI_SNAPSHOT_FILES = ['config.json', 'tokenizer.json', 'audio_tokenizer/config.json', 'audio_tokenizer/model.safetensors'] as const;
const OMNI_SNAPSHOT_WEIGHTS = ['model.safetensors', 'model.safetensors.index.json'] as const;

/** Both services listen on loopback only; the browser host is `http://localhost:<GATEWAY_PORT>`. */
export const LOOPBACK_HOST = '127.0.0.1';
export const GATEWAY_PACKAGE_NAME = 'voice-agent-gateway';

export const DEFAULTS = {
  gatewayPort: 8310,
  sidecarPort: 8300,
  logLevel: 'info',
  storagePath: 'data/harness.sqlite',
  sourceStorePath: 'data/sources',
  sourceIndexPath: 'data/source-index.sqlite',
  proxyMaxConcurrentRequests: 8,
  proxyRequestTimeoutMs: 180_000,
  maxUploadBytes: 25 * 1024 * 1024,
  maxPageBytes: 5 * 1024 * 1024,
  maxFiles: 50,
  maxTotalBytes: 200 * 1024 * 1024,
  fetchTimeoutMs: 15_000,
  maxRedirects: 3,
} as const;

export interface BrainConfig {
  /** Proxy base URL. The SDK appends `/chat/completions` or `/responses` to it. */
  readonly baseUrl: string;
  readonly api: BrainApi;
  readonly apiKey: string;
  readonly model: string;
  readonly fallbackModel: string | undefined;
  readonly primaryTimeoutMs: number;
  readonly maxPrimaryRetries: number;
  readonly thinkingLevel: ModelThinkingLevel;
  /** Explicit request-shape overrides for a proxy that deviates from OpenAI's (`BRAIN_COMPAT`). */
  readonly compat: OpenAICompletionsCompat | OpenAIResponsesCompat | undefined;
  /** Second model for the optional background-subagent demo; unused unless extensions are enabled. */
  readonly subagentModel: string | undefined;
}

export interface VoiceConfig {
  readonly provider: VoiceProvider;
  /** A complete pinned local snapshot; required for `local-omni`. */
  readonly omniModelPath: string | undefined;
}

export interface ProxyConfig {
  /** Optional bearer key for `/v1/*`; unset means open to loopback. */
  readonly apiKey: string | undefined;
  /** Maximum concurrent in-flight `/v1/chat/completions` requests (1..256). */
  readonly maxConcurrentRequests: number;
  /** Request timeout in milliseconds (1000..3600000). */
  readonly requestTimeoutMs: number;
}

export interface SourceLimits {
  readonly maxUploadBytes: number;
  readonly maxPageBytes: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly fetchTimeoutMs: number;
  readonly maxRedirects: number;
}

export interface Config {
  readonly profile: Profile;
  /** Workspace root that relative storage paths resolve from. */
  readonly rootDir: string;
  /** Absent in the `fake` profile, which uses a scripted brain instead. */
  readonly brain: BrainConfig | undefined;
  readonly voice: VoiceConfig;
  readonly proxy: ProxyConfig;
  readonly gatewayPort: number;
  readonly sidecarPort: number;
  /** Exact browser origins allowed to attach; anything else is rejected before reaching state. */
  readonly allowedOrigins: readonly string[];
  /** One writer each: the harness database and the source index are separate files. */
  readonly storagePath: string;
  readonly sourceStorePath: string;
  readonly sourceIndexPath: string;
  readonly logLevel: LogLevel;
  readonly enableStepFeedback: boolean;
  readonly logTranscripts: boolean;
  readonly sourceLimits: SourceLimits;
  /** Optional Phase 5 extensions: approval, steering, after-run summaries, background subagent. */
  readonly extensionsEnabled: boolean;
}

/** Every configuration problem found, reported together so one pass fixes them all. */
export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export class IssueList {
  readonly list: string[] = [];

  add(message: string): void {
    this.list.push(message);
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isGatewayPackage(dir: string): boolean {
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return typeof pkg === 'object' && pkg !== null && (pkg as { name?: unknown }).name === GATEWAY_PACKAGE_NAME;
  } catch {
    return false;
  }
}

/**
 * The workspace root: `PROJECT_ROOT` when set, else the parent of this gateway package. Storage paths
 * relative to it stay inside the workspace wherever the built code is run from.
 */
export function resolveRootDir(env: Env, from: string = dirname(fileURLToPath(import.meta.url))): string {
  const override = env.PROJECT_ROOT?.trim();
  if (override) return resolve(override);
  let dir = from;
  for (;;) {
    if (isGatewayPackage(dir)) return dirname(dir);
    const parent = dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

/** Load `<root>/.env` into the process environment. Variables already set win, so the shell overrides the file. */
export function loadDotEnv(rootDir: string): string | undefined {
  const file = join(rootDir, '.env');
  if (!isFile(file)) return undefined;
  process.loadEnvFile(file);
  return file;
}

/** An exact browser origin: `scheme://host[:port]`, with no path, query, fragment, or credentials. */
function parseOrigin(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const http = url.protocol === 'http:' || url.protocol === 'https:';
  const bare = url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  return http && bare && url.origin === value ? value : undefined;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

/** An http(s) base URL without credentials, query, or fragment, and without a trailing slash. */
function parseBaseUrl(value: string): { baseUrl: string; insecure: boolean } | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const http = url.protocol === 'http:' || url.protocol === 'https:';
  const bare = url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  if (!http || !bare) return undefined;
  return { baseUrl: url.href.replace(/\/+$/, ''), insecure: url.protocol === 'http:' && !isLoopbackHost(url.hostname) };
}

function parseInteger(env: Env, issues: IssueList, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    issues.add(`${name} must be a whole number, got "${raw}".`);
    return fallback;
  }
  const value = Number(raw);
  if (value < min || value > max) {
    issues.add(`${name} must be between ${min} and ${max}, got ${value}.`);
    return fallback;
  }
  return value;
}

function parseBoolean(env: Env, issues: IssueList, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  issues.add(`${name} must be "true" or "false", got "${raw}".`);
  return fallback;
}

function parseChoice<T extends string>(env: Env, issues: IssueList, name: string, fallback: T, allowed: readonly T[]): T {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const match = allowed.find((value) => value === raw.toLowerCase());
  if (match) return match;
  issues.add(`${name} must be one of ${allowed.map((value) => `"${value}"`).join(', ')}; got "${raw}".`);
  return fallback;
}

function parsePath(env: Env, name: string, fallback: string, rootDir: string): string {
  const raw = env[name]?.trim();
  if (!raw) return join(rootDir, fallback);
  return isAbsolute(raw) ? resolve(raw) : resolve(rootDir, raw);
}

function checkOmniSnapshot(path: string): string | undefined {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    return `OMNI_MODEL_PATH does not exist: ${path}`;
  }
  if (!stat.isDirectory()) return `OMNI_MODEL_PATH must be a directory: ${path}`;
  const missing: string[] = OMNI_SNAPSHOT_FILES.filter((file) => !isFile(join(path, file)));
  if (!OMNI_SNAPSHOT_WEIGHTS.some((file) => isFile(join(path, file)))) missing.push(OMNI_SNAPSHOT_WEIGHTS.join(' or '));
  return missing.length > 0 ? `OMNI_MODEL_PATH is not a complete snapshot, missing ${missing.join(', ')}: ${path}` : undefined;
}

function parseCompat(env: Env, issues: IssueList): BrainConfig['compat'] {
  const raw = env.BRAIN_COMPAT?.trim();
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    issues.add(`BRAIN_COMPAT must be a JSON object: ${(error as Error).message}`);
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    issues.add('BRAIN_COMPAT must be a JSON object.');
    return undefined;
  }
  return parsed as OpenAICompletionsCompat | OpenAIResponsesCompat;
}

function parseBrain(env: Env, issues: IssueList, extensionsEnabled: boolean): BrainConfig | undefined {
  const parsed = parseBaseUrl(env.BRAIN_BASE_URL?.trim() ?? '');
  if (!parsed) issues.add('BRAIN_BASE_URL must be an http(s) URL without credentials, query, or fragment.');
  else if (parsed.insecure) issues.add('BRAIN_BASE_URL uses http:// for a non-loopback host; use https:// so the API key is not sent in clear text.');

  const apiName = env.BRAIN_API?.trim().toLowerCase() ?? '';
  if (!apiName) issues.add('BRAIN_API is required in the live profile: choose "chat-completions" or "responses".');
  else if (!(apiName in BRAIN_APIS)) issues.add(`BRAIN_API must be "chat-completions" or "responses"; got "${env.BRAIN_API}".`);

  const apiKey = env.BRAIN_API_KEY?.trim() ?? '';
  if (!apiKey) issues.add('BRAIN_API_KEY is required in the live profile.');

  const model = env.BRAIN_MODEL?.trim() ?? '';
  if (!model) issues.add('BRAIN_MODEL is required in the live profile.');

  const rawFallback = env.BRAIN_FALLBACK_MODEL?.trim();
  const fallbackModel = rawFallback && rawFallback !== model ? rawFallback : undefined;
  const primaryTimeoutMs = parseInteger(env, issues, 'BRAIN_PRIMARY_TIMEOUT_MS', 8000, 500, 300_000);
  const maxPrimaryRetries = parseInteger(env, issues, 'MAX_PRIMARY_RETRIES', 1, 0, 5);

  const thinkingLevel = parseChoice(env, issues, 'BRAIN_THINKING_LEVEL', 'off', THINKING_LEVELS);
  const subagentModel = env.SUBAGENT_MODEL?.trim() || undefined;
  if (extensionsEnabled && !subagentModel) issues.add('SUBAGENT_MODEL is required when ENABLE_EXTENSIONS is true.');

  // Enough to build the model only when the essentials held; the issues above still fail the load.
  if (!parsed || !apiKey || !model || !(apiName in BRAIN_APIS)) return undefined;
  return {
    baseUrl: parsed.baseUrl,
    api: BRAIN_APIS[apiName] as BrainApi,
    apiKey,
    model,
    fallbackModel,
    primaryTimeoutMs,
    maxPrimaryRetries,
    thinkingLevel,
    compat: parseCompat(env, issues),
    subagentModel,
  };
}

/**
 * The live brain settings on their own, for checks that need only the proxy. The voice settings are
 * validated separately: a proxy can be checked before the Omni snapshot is installed.
 */
export function loadBrainConfig(env: Env, options: { extensionsEnabled?: boolean } = {}): BrainConfig {
  const issues = new IssueList();
  const brain = parseBrain(env, issues, options.extensionsEnabled ?? false);
  if (issues.list.length > 0 || !brain) {
    throw new ConfigError(issues.list.length > 0 ? issues.list : ['The brain proxy settings (BRAIN_*) are required for the live profile.']);
  }
  return brain;
}

export function parseVoice(env: Env, issues: IssueList, profile: Profile, rootDir: string): VoiceConfig {
  const requested = env.VOICE_PROVIDER?.trim();
  if (requested === 'none') {
    return { provider: 'none', omniModelPath: undefined };
  }

  const expected: VoiceProvider = profile === 'live' ? 'local-omni' : 'fake';
  const provider = expected;
  if (requested === 'realtime') {
    issues.add('VOICE_PROVIDER "realtime" is not supported in v1 (future work); use "local-omni" or "none".');
  } else if (requested && requested !== expected) {
    if (VOICE_PROVIDERS.includes(requested as VoiceProvider)) {
      issues.add(`VOICE_PROVIDER "${requested}" does not belong to the ${profile} profile; unset it.`);
    } else {
      issues.add(`VOICE_PROVIDER must be one of ${VOICE_PROVIDERS.map((value) => `"${value}"`).join(', ')}; got "${requested}".`);
    }
  }

  let omniModelPath: string | undefined;
  if (provider === 'local-omni') {
    const raw = env.OMNI_MODEL_PATH?.trim();
    if (!raw) issues.add('OMNI_MODEL_PATH is required for VOICE_PROVIDER "local-omni".');
    else {
      omniModelPath = isAbsolute(raw) ? resolve(raw) : resolve(rootDir, raw);
      const problem = checkOmniSnapshot(omniModelPath);
      if (problem) issues.add(problem);
    }
  }
  return { provider, omniModelPath };
}

function parseProxy(env: Env, issues: IssueList): ProxyConfig {
  const apiKey = env.PROXY_API_KEY?.trim() || undefined;
  const maxConcurrentRequests = parseInteger(
    env,
    issues,
    'PROXY_MAX_CONCURRENT_REQUESTS',
    DEFAULTS.proxyMaxConcurrentRequests,
    1,
    256,
  );
  const requestTimeoutMs = parseInteger(
    env,
    issues,
    'PROXY_REQUEST_TIMEOUT_MS',
    DEFAULTS.proxyRequestTimeoutMs,
    1000,
    3_600_000,
  );
  return { apiKey, maxConcurrentRequests, requestTimeoutMs };
}

export function loadConfig(env: Env = process.env, options: { rootDir?: string } = {}): Config {
  const issues = new IssueList();
  const rootDir = options.rootDir ?? resolveRootDir(env);
  const profile = parseChoice(env, issues, 'PROFILE', 'fake', ['fake', 'live'] as const);
  const extensionsEnabled = parseBoolean(env, issues, 'ENABLE_EXTENSIONS', false);

  const gatewayPort = parseInteger(env, issues, 'GATEWAY_PORT', DEFAULTS.gatewayPort, 1, 65_535);
  const sidecarPort = parseInteger(env, issues, 'SIDECAR_PORT', DEFAULTS.sidecarPort, 1, 65_535);
  if (gatewayPort === sidecarPort) issues.add('GATEWAY_PORT and SIDECAR_PORT must differ.');

  const allowedOrigins: string[] = [];
  const configuredOrigins = env.ALLOWED_ORIGINS?.trim();
  if (!configuredOrigins) {
    allowedOrigins.push(`http://localhost:${gatewayPort}`);
  } else {
    for (const raw of configuredOrigins.split(',')) {
      const value = raw.trim();
      const origin = value ? parseOrigin(value) : undefined;
      if (origin) allowedOrigins.push(origin);
      else issues.add(`ALLOWED_ORIGINS entries must be exact origins such as http://localhost:8310; got "${value}".`);
    }
  }

  const storagePath = parsePath(env, 'STORAGE_PATH', DEFAULTS.storagePath, rootDir);
  const sourceStorePath = parsePath(env, 'SOURCE_STORE_PATH', DEFAULTS.sourceStorePath, rootDir);
  const sourceIndexPath = parsePath(env, 'SOURCE_INDEX_PATH', DEFAULTS.sourceIndexPath, rootDir);
  if (storagePath === sourceIndexPath || sourceStorePath === sourceIndexPath) {
    issues.add('STORAGE_PATH, SOURCE_STORE_PATH, and SOURCE_INDEX_PATH must be separate: each store has one writer.');
  }

  const sourceLimits: SourceLimits = {
    maxUploadBytes: parseInteger(env, issues, 'SOURCE_MAX_UPLOAD_BYTES', DEFAULTS.maxUploadBytes, 1, Number.MAX_SAFE_INTEGER),
    maxPageBytes: parseInteger(env, issues, 'SOURCE_MAX_PAGE_BYTES', DEFAULTS.maxPageBytes, 1, Number.MAX_SAFE_INTEGER),
    maxFiles: parseInteger(env, issues, 'SOURCE_MAX_FILES', DEFAULTS.maxFiles, 1, Number.MAX_SAFE_INTEGER),
    maxTotalBytes: parseInteger(env, issues, 'SOURCE_MAX_TOTAL_BYTES', DEFAULTS.maxTotalBytes, 1, Number.MAX_SAFE_INTEGER),
    fetchTimeoutMs: parseInteger(env, issues, 'SOURCE_FETCH_TIMEOUT_MS', DEFAULTS.fetchTimeoutMs, 1, Number.MAX_SAFE_INTEGER),
    maxRedirects: parseInteger(env, issues, 'SOURCE_MAX_REDIRECTS', DEFAULTS.maxRedirects, 0, Number.MAX_SAFE_INTEGER),
  };
  const logLevel = parseChoice(env, issues, 'LOG_LEVEL', DEFAULTS.logLevel, LOG_LEVELS);
  const enableStepFeedback = parseBoolean(env, issues, 'ENABLE_STEP_FEEDBACK', true);
  const logTranscripts = parseBoolean(env, issues, 'LOG_TRANSCRIPTS', false);

  const brain = profile === 'live' ? parseBrain(env, issues, extensionsEnabled) : undefined;
  const voice = parseVoice(env, issues, profile, rootDir);
  const proxy = parseProxy(env, issues);
  if (brain?.apiKey && proxy.apiKey && proxy.apiKey === brain.apiKey) {
    issues.add('PROXY_API_KEY must never be the same value as BRAIN_API_KEY.');
  }

  if (issues.list.length > 0) throw new ConfigError(issues.list);

  return {
    profile,
    rootDir,
    brain,
    voice,
    proxy,
    gatewayPort,
    sidecarPort,
    allowedOrigins,
    storagePath,
    sourceStorePath,
    sourceIndexPath,
    logLevel,
    enableStepFeedback,
    logTranscripts,
    sourceLimits,
    extensionsEnabled,
  };
}

/** The configuration as it may be logged: endpoints and identities, never API keys. */
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    profile: config.profile,
    brain: config.brain && {
      baseUrl: config.brain.baseUrl,
      api: config.brain.api,
      model: config.brain.model,
      fallbackModel: config.brain.fallbackModel ?? null,
      primaryTimeoutMs: config.brain.primaryTimeoutMs,
      maxPrimaryRetries: config.brain.maxPrimaryRetries,
      thinkingLevel: config.brain.thinkingLevel,
      compat: config.brain.compat ?? null,
      apiKey: config.brain.apiKey ? 'set' : 'missing',
    },
    voice: config.voice,
    proxy: {
      apiKey: config.proxy.apiKey ? 'set' : 'missing',
      maxConcurrentRequests: config.proxy.maxConcurrentRequests,
      requestTimeoutMs: config.proxy.requestTimeoutMs,
    },
    gateway: `http://${LOOPBACK_HOST}:${config.gatewayPort}`,
    sidecar: `http://${LOOPBACK_HOST}:${config.sidecarPort}`,
    allowedOrigins: config.allowedOrigins,
    storagePath: config.storagePath,
    sourceStorePath: config.sourceStorePath,
    sourceIndexPath: config.sourceIndexPath,
    logLevel: config.logLevel,
    sourceLimits: config.sourceLimits,
    extensionsEnabled: config.extensionsEnabled,
  };
}
