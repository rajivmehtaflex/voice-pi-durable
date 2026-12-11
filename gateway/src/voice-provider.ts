/**
 * Voice provider boundary between the gateway pipeline and the local sidecar.
 *
 * Includes `LocalSidecarVoiceProvider` (HTTP sidecar client), `FakeVoiceProvider` (deterministic
 * in-process fake for unit tests), and `DisabledVoiceProvider` (for `VOICE_PROVIDER=none`, which
 * rejects transcribe/speak with `VoiceProviderError('voice_disabled', ...)`).
 */
import { createHash } from 'node:crypto';

/** Shared WAV contract caps (mirroring the sidecar's published constants). */
export const MAX_SAMPLES = 480_000;
export const MAX_PCM_BYTES = MAX_SAMPLES * 2;
export const WAV_OVERHEAD_CAP = 4096;
export const MAX_WAV_BYTES = MAX_PCM_BYTES + WAV_OVERHEAD_CAP;

export type VoiceErrorCode =
  | 'invalid_audio'
  | 'audio_too_large'
  | 'empty_audio'
  | 'busy'
  | 'timeout'
  | 'synthesis_error'
  | 'model_unavailable'
  | 'voice_disabled';

export const VOICE_ERROR_CODES: readonly VoiceErrorCode[] = [
  'invalid_audio',
  'audio_too_large',
  'empty_audio',
  'busy',
  'timeout',
  'synthesis_error',
  'model_unavailable',
  'voice_disabled',
];

export class VoiceProviderError extends Error {
  readonly code: VoiceErrorCode;

  constructor(code: VoiceErrorCode, message: string) {
    super(message);
    this.name = 'VoiceProviderError';
    this.code = code;
  }
}

/** The caller cancelled (Stop/disconnect fencing); results arriving after this are discarded. */
export class VoiceProviderAbortedError extends Error {
  constructor(message = 'Voice call aborted by the caller.') {
    super(message);
    this.name = 'VoiceProviderAbortedError';
  }
}

export type VoiceProvider = {
  transcribe(wavBytes: Uint8Array, signal: AbortSignal): Promise<string>;
  speak(text: string, signal: AbortSignal): Promise<Uint8Array>;
};

export const DEFAULT_ASR_DEADLINE_MS = 30_000;
export const DEFAULT_TTS_DEADLINE_MS = 30_000;

type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

function isVoiceCode(value: unknown): value is VoiceErrorCode {
  return typeof value === 'string' && (VOICE_ERROR_CODES as readonly string[]).includes(value);
}

function codeForStatus(status: number): VoiceErrorCode {
  if (status === 413) return 'audio_too_large';
  if (status === 502) return 'synthesis_error';
  if (status === 504) return 'timeout';
  if (status === 503) return 'busy';
  return 'invalid_audio';
}

async function assertOk(response: Response, operation: string): Promise<void> {
  if (response.ok) return;
  let code: VoiceErrorCode = codeForStatus(response.status);
  try {
    const body = (await response.json()) as { code?: unknown };
    if (isVoiceCode(body.code)) code = body.code;
  } catch {
    // Non-JSON error body: keep the status-derived code.
  }
  throw new VoiceProviderError(code, `Sidecar ${operation} failed with status ${response.status} (${code}).`);
}

function combinedSignal(caller: AbortSignal, deadlineMs: number): AbortSignal {
  return AbortSignal.any([caller, AbortSignal.timeout(deadlineMs)]);
}

function rethrowAborted(error: unknown, caller: AbortSignal): never {
  if (caller.aborted) throw new VoiceProviderAbortedError();
  if (error instanceof VoiceProviderError || error instanceof VoiceProviderAbortedError) throw error;
  // Deadline exceeded (AbortSignal.timeout) or transport failure.
  const name = (error as { name?: string })?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    throw new VoiceProviderError('timeout', 'Sidecar call exceeded its deadline.');
  }
  throw new VoiceProviderError('model_unavailable', 'The voice sidecar could not be reached.');
}

export type LocalSidecarOptions = {
  readonly asrDeadlineMs?: number;
  readonly ttsDeadlineMs?: number;
  readonly fetchFn?: FetchFn;
};

/** HTTP client for the Phase 2 sidecar contract on loopback. */
export class LocalSidecarVoiceProvider implements VoiceProvider {
  readonly #baseUrl: string;
  readonly #asrDeadlineMs: number;
  readonly #ttsDeadlineMs: number;
  readonly #fetch: FetchFn;

  constructor(baseUrl: string, options: LocalSidecarOptions = {}) {
    this.#baseUrl = baseUrl.replace(/\/+$/, '');
    this.#asrDeadlineMs = options.asrDeadlineMs ?? DEFAULT_ASR_DEADLINE_MS;
    this.#ttsDeadlineMs = options.ttsDeadlineMs ?? DEFAULT_TTS_DEADLINE_MS;
    this.#fetch = options.fetchFn ?? ((input, init) => fetch(input, init));
  }

  async transcribe(wavBytes: Uint8Array, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new VoiceProviderAbortedError();
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/transcribe`, {
        method: 'POST',
        headers: { 'content-type': 'audio/wav' },
        body: Buffer.from(wavBytes),
        signal: combinedSignal(signal, this.#asrDeadlineMs),
      });
    } catch (error) {
      return rethrowAborted(error, signal);
    }
    await assertOk(response, 'transcribe');
    const payload = (await response.json()) as { text?: unknown };
    if (typeof payload.text !== 'string') {
      throw new VoiceProviderError('model_unavailable', 'Sidecar transcribe response had no text.');
    }
    return payload.text;
  }

  async speak(text: string, signal: AbortSignal): Promise<Uint8Array> {
    if (signal.aborted) throw new VoiceProviderAbortedError();
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/speak`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: combinedSignal(signal, this.#ttsDeadlineMs),
      });
    } catch (error) {
      return rethrowAborted(error, signal);
    }
    await assertOk(response, 'speak');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!isPlausibleWav(bytes)) {
      throw new VoiceProviderError('synthesis_error', 'Sidecar speak response was not a WAV file.');
    }
    return bytes;
  }
}

/** Provider used when `VOICE_PROVIDER=none`; rejects voice operations loudly. */
export class DisabledVoiceProvider implements VoiceProvider {
  async transcribe(_wavBytes: Uint8Array, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new VoiceProviderAbortedError();
    throw new VoiceProviderError('voice_disabled', 'Voice provider is disabled (VOICE_PROVIDER=none).');
  }

  async speak(_text: string, signal: AbortSignal): Promise<Uint8Array> {
    if (signal.aborted) throw new VoiceProviderAbortedError();
    throw new VoiceProviderError('voice_disabled', 'Voice provider is disabled (VOICE_PROVIDER=none).');
  }
}

/** Minimal RIFF/WAVE sniff for synthesized audio (the sidecar validates fully). */
export function isPlausibleWav(bytes: Uint8Array): boolean {
  if (bytes.length < 44) return false;
  const riff = String.fromCharCode(...bytes.subarray(0, 4));
  const wave = String.fromCharCode(...bytes.subarray(8, 12));
  return riff === 'RIFF' && wave === 'WAVE';
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new VoiceProviderAbortedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new VoiceProviderAbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Encode mono PCM16 samples as a WAV byte string (fake provider speech). */
export function encodeWavPcm16(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'latin1');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'latin1');
  buffer.write('fmt ', 12, 'latin1');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'latin1');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) buffer.writeInt16LE(samples[i] as number, 44 + i * 2);
  return new Uint8Array(buffer);
}

export type FakeVoiceOptions = {
  /** Fixed transcript text, or a function of the WAV bytes. Default derives from a digest. */
  readonly transcriptText?: string | ((wavBytes: Uint8Array) => string);
  readonly asrDelayMs?: number;
  readonly ttsDelayMs?: number;
  readonly failSpeak?: boolean;
  readonly failTranscribe?: boolean;
};

/**
 * In-process fake for unit tests: deterministic transcript (digest-derived unless
 * configured), tone speech whose duration scales with text length (mirroring the sidecar
 * fake), injectable delays/failures, prompt abort handling.
 */
export class FakeVoiceProvider implements VoiceProvider {
  readonly #transcriptText: FakeVoiceOptions['transcriptText'];
  readonly #asrDelayMs: number;
  readonly #ttsDelayMs: number;
  readonly #failSpeak: boolean;
  readonly #failTranscribe: boolean;
  transcribeCalls = 0;
  speakCalls = 0;

  constructor(options: FakeVoiceOptions = {}) {
    this.#transcriptText = options.transcriptText;
    this.#asrDelayMs = options.asrDelayMs ?? 0;
    this.#ttsDelayMs = options.ttsDelayMs ?? 0;
    this.#failSpeak = options.failSpeak ?? false;
    this.#failTranscribe = options.failTranscribe ?? false;
  }

  async transcribe(wavBytes: Uint8Array, signal: AbortSignal): Promise<string> {
    this.transcribeCalls += 1;
    if (this.#asrDelayMs > 0) await sleepWithAbort(this.#asrDelayMs, signal);
    if (signal.aborted) throw new VoiceProviderAbortedError();
    if (this.#failTranscribe) throw new VoiceProviderError('model_unavailable', 'Fake transcribe failure (injected).');
    if (typeof this.#transcriptText === 'function') return this.#transcriptText(wavBytes);
    if (typeof this.#transcriptText === 'string') return this.#transcriptText;
    const digest = createHash('sha256').update(wavBytes).digest('hex').slice(0, 12);
    return `fake transcript ${digest}`;
  }

  async speak(text: string, signal: AbortSignal): Promise<Uint8Array> {
    this.speakCalls += 1;
    if (this.#ttsDelayMs > 0) await sleepWithAbort(this.#ttsDelayMs, signal);
    if (signal.aborted) throw new VoiceProviderAbortedError();
    if (this.#failSpeak) throw new VoiceProviderError('synthesis_error', 'Fake synthesis failure (injected).');
    const sampleRate = 24_000;
    const durationS = Math.min(10, Math.max(0.25, text.length * 0.05));
    const count = Math.max(1, Math.round(durationS * sampleRate));
    const samples = new Int16Array(count);
    for (let i = 0; i < count; i += 1) {
      samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    }
    return encodeWavPcm16(samples, sampleRate);
  }
}
