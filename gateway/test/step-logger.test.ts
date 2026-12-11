import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { StepLogger } from '../src/step-logger.js';

function makeTempDir(): string {
  const dir = join(tmpdir(), `step-logger-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('StepLogger', () => {
  it('creates nested log directories, emits numbered steps, and rotates logs', () => {
    const dir = makeTempDir();
    const logFile = join(dir, 'nested', 'logs', 'gateway.log');
    const lines: string[] = [];

    try {
      const logger = new StepLogger({
        enabled: true,
        logTranscripts: false,
        logFilePath: logFile,
        maxBytes: 120,
        maxFiles: 3,
        secrets: ['sk-secret-brain-1234', 'sk-proxy-9999', 'you-key-8888'],
        stdout: (line) => lines.push(line),
      });

      logger.step('turn-abc', 5, 10, 'Gateway Admission', {
        authorization: 'Bearer sk-proxy-9999',
        prompt: 'What is the secret?',
        query: 'sensitive query',
        model: 'test-model',
      });
      logger.step('turn-abc', 6, 10, 'Primary Model Call sk-secret-brain-1234', {
        apiKey: 'you-key-8888',
      });
      logger.cancelled('turn-abc', 'Client disconnected');

      assert.equal(lines.length, 3);
      assert.match(lines[0] ?? '', /^\[Step 5\/10\] \[turn-abc\] Gateway Admission/);
      assert.match(lines[1] ?? '', /^\[Step 6\/10\] \[turn-abc\] Primary Model Call \[REDACTED\]/);
      assert.match(lines[2] ?? '', /^\[Cancelled\] \[turn-abc\] Client disconnected/);

      const allOutput = lines.join('\n') + '\n' + readFileSync(logFile, 'utf8');
      assert.equal(allOutput.includes('sk-secret-brain-1234'), false);
      assert.equal(allOutput.includes('sk-proxy-9999'), false);
      assert.equal(allOutput.includes('you-key-8888'), false);
      assert.equal(allOutput.includes('What is the secret?'), false);
      assert.equal(allOutput.includes('sensitive query'), false);
      assert.ok(existsSync(`${logFile}.1`), 'Expected rotated log archive .1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
