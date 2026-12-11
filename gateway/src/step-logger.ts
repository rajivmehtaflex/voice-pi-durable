/**
 * Structured step-by-step logger for the Pi Durable gateway.
 *
 * Emits numbered progress (`[Step X/Y] ...`) to stdout and structured JSON lines
 * to a size-rotated log file (`data/gateway.log` by default), while scrubbing
 * API keys, Authorization headers, and (when `logTranscripts` is false) user
 * prompt/search query payloads.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export interface StepLoggerOptions {
  readonly enabled?: boolean;
  readonly logTranscripts?: boolean;
  readonly logFilePath?: string;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly secrets?: readonly (string | undefined)[];
  readonly stdout?: (line: string) => void;
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;

export class StepLogger {
  readonly #enabled: boolean;
  readonly #logTranscripts: boolean;
  readonly #logFilePath: string | undefined;
  readonly #maxBytes: number;
  readonly #maxFiles: number;
  readonly #secrets: string[];
  readonly #stdout: (line: string) => void;
  readonly #turnStarts = new Map<string, number>();

  constructor(options: StepLoggerOptions = {}) {
    this.#enabled = options.enabled ?? true;
    this.#logTranscripts = options.logTranscripts ?? false;
    this.#logFilePath = options.logFilePath;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.#secrets = (options.secrets ?? [])
      .map((s) => s?.trim() ?? '')
      .filter((s) => s.length >= 4);
    this.#stdout = options.stdout ?? ((line: string) => console.log(line));

    if (this.#enabled && this.#logFilePath) {
      mkdirSync(dirname(this.#logFilePath), { recursive: true });
    }
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  sanitize(text: string): string {
    let out = text;
    for (const secret of this.#secrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    out = out.replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"',}]+/gi, '$1[REDACTED]');
    out = out.replace(/(bearer\s+)[A-Za-z0-9._:-]{6,}/gi, '$1[REDACTED]');
    return out;
  }

  sanitizeDetail(detail?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!detail) return undefined;
    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(detail)) {
      const lower = key.toLowerCase();
      if (
        lower === 'authorization' ||
        lower.includes('apikey') ||
        lower.includes('api_key') ||
        lower.includes('secret') ||
        lower.includes('token') && lower !== 'total_tokens' && lower !== 'prompt_tokens' && lower !== 'completion_tokens'
      ) {
        cleaned[key] = '[REDACTED]';
        continue;
      }
      if (!this.#logTranscripts && (lower === 'prompt' || lower === 'query' || lower === 'transcript' || lower === 'content' || lower === 'arguments')) {
        cleaned[key] = typeof val === 'string' ? `[REDACTED:${val.length} chars]` : '[REDACTED]';
        continue;
      }
      if (typeof val === 'string') {
        cleaned[key] = this.sanitize(val);
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        cleaned[key] = this.sanitizeDetail(val as Record<string, unknown>);
      } else {
        cleaned[key] = val;
      }
    }
    return cleaned;
  }

  step(
    turnId: string,
    stepNum: number,
    totalSteps: number,
    label: string,
    detail?: Record<string, unknown>,
  ): void {
    if (!this.#enabled) return;
    const now = Date.now();
    let startedAt = this.#turnStarts.get(turnId);
    if (startedAt === undefined) {
      startedAt = now;
      this.#turnStarts.set(turnId, startedAt);
      if (this.#turnStarts.size > 500) {
        const oldest = this.#turnStarts.keys().next().value;
        if (oldest !== undefined) this.#turnStarts.delete(oldest);
      }
    }
    const durationMs = now - startedAt;
    const cleanLabel = this.sanitize(label);
    const cleanDetail = this.sanitizeDetail(detail);
    const suffix = cleanDetail ? ` ${JSON.stringify(cleanDetail)}` : '';
    const line = `[Step ${stepNum}/${totalSteps}] [${turnId}] ${cleanLabel} (+${durationMs}ms)${suffix}`;
    this.#stdout(line);
    this.#writeFile({
      event: 'step',
      ts: new Date(now).toISOString(),
      turnId,
      step: stepNum,
      totalSteps,
      label: cleanLabel,
      durationMs,
      ...(cleanDetail ? { detail: cleanDetail } : {}),
    });
  }

  cancelled(turnId: string, label: string, detail?: Record<string, unknown>): void {
    if (!this.#enabled) return;
    const now = Date.now();
    const startedAt = this.#turnStarts.get(turnId) ?? now;
    const durationMs = now - startedAt;
    this.#turnStarts.delete(turnId);
    const cleanLabel = this.sanitize(label);
    const cleanDetail = this.sanitizeDetail(detail);
    const suffix = cleanDetail ? ` ${JSON.stringify(cleanDetail)}` : '';
    this.#stdout(`[Cancelled] [${turnId}] ${cleanLabel} (+${durationMs}ms)${suffix}`);
    this.#writeFile({
      event: 'step_cancelled',
      ts: new Date(now).toISOString(),
      turnId,
      label: cleanLabel,
      durationMs,
      ...(cleanDetail ? { detail: cleanDetail } : {}),
    });
  }

  finishTurn(turnId: string): void {
    this.#turnStarts.delete(turnId);
  }

  #writeFile(record: Record<string, unknown>): void {
    if (!this.#logFilePath) return;
    try {
      this.#rotateIfNeeded();
      appendFileSync(this.#logFilePath, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // Never crash request handling on log-file write failure.
    }
  }

  #rotateIfNeeded(): void {
    if (!this.#logFilePath || !existsSync(this.#logFilePath)) return;
    const size = statSync(this.#logFilePath).size;
    if (size < this.#maxBytes) return;
    for (let i = this.#maxFiles - 1; i >= 1; i -= 1) {
      const src = `${this.#logFilePath}.${i}`;
      const dst = `${this.#logFilePath}.${i + 1}`;
      if (existsSync(src)) renameSync(src, dst);
    }
    renameSync(this.#logFilePath, `${this.#logFilePath}.1`);
  }
}
