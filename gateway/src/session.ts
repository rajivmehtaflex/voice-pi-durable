/**
 * Browser session credentials and the single-instance guard.
 *
 * The data directory is guarded by an exclusive lock file so two gateway processes can
 * never open one harness SQLite file (which has no cross-process lock of its own).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SESSION_COOKIE_NAME = 'voice_session';
const TOKEN_BYTES = 32;

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

export function sessionSetCookie(token: string): string {
  // Persistent (1 year) so the same browser profile reattaches after browser reopen.
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 365}`;
}

export type SessionRecord = {
  readonly verifier: string;
  readonly conversationId: number;
  readonly createdAt: number;
};

const SESSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  verifier TEXT PRIMARY KEY,
  conversation_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/** Persistent token-verifier -> conversation mapping in its own SQLite file. */
export class SessionStore {
  readonly #db: DatabaseSync;

  constructor(indexPath: string) {
    mkdirSync(dirname(indexPath), { recursive: true });
    this.#db = new DatabaseSync(indexPath);
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
    this.#db.exec(SESSION_SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  /** Issue a fresh credential for a conversation. The raw token is returned once. */
  create(conversationId: number): string {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const now = Date.now();
    this.#db
      .prepare('INSERT INTO sessions (verifier, conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(hashSessionToken(token), conversationId, now, now);
    return token;
  }

  /** Resolve a presented token to its conversation ID, or undefined when unknown. */
  resolve(token: string): number | undefined {
    const row = this.#db.prepare('SELECT conversation_id FROM sessions WHERE verifier = ?').get(hashSessionToken(token)) as
      | { conversation_id?: unknown }
      | undefined;
    return typeof row?.conversation_id === 'number' ? row.conversation_id : undefined;
  }

  /** Point an existing session at a new conversation (explicit New conversation). */
  rebind(token: string, conversationId: number): void {
    this.#db
      .prepare('UPDATE sessions SET conversation_id = ?, updated_at = ? WHERE verifier = ?')
      .run(conversationId, Date.now(), hashSessionToken(token));
  }

  /** Every known conversation ID (startup stop-intent reconciliation). */
  conversationIds(): number[] {
    const rows = this.#db.prepare('SELECT DISTINCT conversation_id FROM sessions').all() as { conversation_id?: unknown }[];
    return rows.flatMap((row) => (typeof row.conversation_id === 'number' ? [row.conversation_id] : []));
  }

  /** The verifier for a conversation, for runtime keying (never the raw token). */
  verifierForConversation(conversationId: number): string | undefined {
    const row = this.#db
      .prepare('SELECT verifier FROM sessions WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(conversationId) as { verifier?: unknown } | undefined;
    return typeof row?.verifier === 'string' ? row.verifier : undefined;
  }
}

export class InstanceLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstanceLockError';
  }
}

/**
 * Exclusive lock file in the data directory. Held for the gateway's lifetime and
 * released on shutdown; a live holder produces a clear error naming its PID.
 */
export class InstanceLock {
  readonly #path: string;
  #held = false;

  constructor(dataDir: string) {
    this.#path = join(dataDir, 'gateway.lock');
  }

  get path(): string {
    return this.#path;
  }

  acquire(): void {
    mkdirSync(dirname(this.#path), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeFileSync(this.#path, `${process.pid}\n`, { flag: 'wx' });
        this.#held = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holder = this.#readHolder();
        if (holder !== undefined && holder !== process.pid && pidAlive(holder)) {
          throw new InstanceLockError(
            `Another gateway process (pid ${holder}) already holds ${this.#path}. ` +
              'Stop it first, or point STORAGE_PATH at a different data directory; two gateways cannot share one harness database.',
          );
        }
        // Stale lock from a dead process: clear it and retry once.
        try {
          unlinkSync(this.#path);
        } catch {
          // Racing release by the owner; the retry below decides.
        }
      }
    }
    throw new InstanceLockError(`Could not acquire the gateway lock at ${this.#path}.`);
  }

  release(): void {
    if (!this.#held) return;
    this.#held = false;
    if (this.#readHolder() === process.pid) {
      try {
        unlinkSync(this.#path);
      } catch {
        // Already gone; releasing is best-effort.
      }
    }
  }

  #readHolder(): number | undefined {
    if (!existsSync(this.#path)) return undefined;
    const parsed = Number.parseInt(readFileSync(this.#path, 'utf8').trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}
