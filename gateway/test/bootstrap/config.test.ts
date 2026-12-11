import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, describeConfig, loadConfig, type Env } from '../../src/config.js';

const LIVE_BRAIN_ENV: Env = {
  PROFILE: 'live',
  BRAIN_BASE_URL: 'https://openrouter.ai/api/v1',
  BRAIN_API: 'chat-completions',
  BRAIN_API_KEY: 'sk-live-secret-key',
  BRAIN_MODEL: 'google/gemini-2.5-flash',
};

describe('config bootstrap', () => {
  it('loads fake profile defaults without credentials', () => {
    const config = loadConfig({}, { rootDir: '/tmp/voice-pi-durable-test' });
    assert.equal(config.profile, 'fake');
    assert.equal(config.brain, undefined);
    assert.equal(config.voice.provider, 'fake');
    assert.equal(config.voice.omniModelPath, undefined);
    assert.equal(config.proxy.apiKey, undefined);
    assert.equal(config.proxy.maxConcurrentRequests, 8);
    assert.equal(config.proxy.requestTimeoutMs, 180_000);
  });

  it('accepts VOICE_PROVIDER=none in live profile without OMNI_MODEL_PATH', () => {
    const config = loadConfig(
      {
        ...LIVE_BRAIN_ENV,
        VOICE_PROVIDER: 'none',
      },
      { rootDir: '/tmp/voice-pi-durable-test' },
    );
    assert.equal(config.profile, 'live');
    assert.equal(config.voice.provider, 'none');
    assert.equal(config.voice.omniModelPath, undefined);
    assert.equal(config.brain?.model, 'google/gemini-2.5-flash');
  });

  it('accepts VOICE_PROVIDER=none in fake profile without OMNI_MODEL_PATH', () => {
    const config = loadConfig(
      {
        PROFILE: 'fake',
        VOICE_PROVIDER: 'none',
      },
      { rootDir: '/tmp/voice-pi-durable-test' },
    );
    assert.equal(config.profile, 'fake');
    assert.equal(config.voice.provider, 'none');
    assert.equal(config.voice.omniModelPath, undefined);
  });

  it('accepts VOICE_PROVIDER=none even when OMNI_MODEL_PATH points to a non-existent path', () => {
    const config = loadConfig(
      {
        ...LIVE_BRAIN_ENV,
        VOICE_PROVIDER: 'none',
        OMNI_MODEL_PATH: '/does/not/exist/at/all',
      },
      { rootDir: '/tmp/voice-pi-durable-test' },
    );
    assert.equal(config.voice.provider, 'none');
    assert.equal(config.voice.omniModelPath, undefined);
  });

  it('lists all three voice providers when VOICE_PROVIDER is invalid', () => {
    assert.throws(
      () =>
        loadConfig(
          {
            PROFILE: 'fake',
            VOICE_PROVIDER: 'bogus',
          },
          { rootDir: '/tmp/voice-pi-durable-test' },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        const msg = err.issues.join('\n');
        assert.match(msg, /"fake"/);
        assert.match(msg, /"local-omni"/);
        assert.match(msg, /"none"/);
        return true;
      },
    );
  });

  it('rejects VOICE_PROVIDER=realtime in v1', () => {
    assert.throws(
      () =>
        loadConfig(
          {
            ...LIVE_BRAIN_ENV,
            VOICE_PROVIDER: 'realtime',
          },
          { rootDir: '/tmp/voice-pi-durable-test' },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.issues.join('\n'), /realtime/);
        return true;
      },
    );
  });

  it('parses PROXY_* settings and enforces bounds', () => {
    const config = loadConfig(
      {
        PROFILE: 'fake',
        PROXY_API_KEY: 'proxy-secret-key',
        PROXY_MAX_CONCURRENT_REQUESTS: '16',
        PROXY_REQUEST_TIMEOUT_MS: '45000',
      },
      { rootDir: '/tmp/voice-pi-durable-test' },
    );
    assert.equal(config.proxy.apiKey, 'proxy-secret-key');
    assert.equal(config.proxy.maxConcurrentRequests, 16);
    assert.equal(config.proxy.requestTimeoutMs, 45_000);

    assert.throws(
      () =>
        loadConfig(
          {
            PROFILE: 'fake',
            PROXY_MAX_CONCURRENT_REQUESTS: '257',
            PROXY_REQUEST_TIMEOUT_MS: '500',
          },
          { rootDir: '/tmp/voice-pi-durable-test' },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.issues.length, 2);
        return true;
      },
    );
  });

  it('rejects PROXY_API_KEY matching BRAIN_API_KEY', () => {
    assert.throws(
      () =>
        loadConfig(
          {
            ...LIVE_BRAIN_ENV,
            VOICE_PROVIDER: 'none',
            PROXY_API_KEY: LIVE_BRAIN_ENV.BRAIN_API_KEY,
          },
          { rootDir: '/tmp/voice-pi-durable-test' },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.issues.join('\n'), /PROXY_API_KEY must never be the same value as BRAIN_API_KEY/);
        return true;
      },
    );
  });

  it('describeConfig never exposes API key values', () => {
    const withKeys = loadConfig(
      {
        ...LIVE_BRAIN_ENV,
        VOICE_PROVIDER: 'none',
        PROXY_API_KEY: 'super-secret-proxy-key',
      },
      { rootDir: '/tmp/voice-pi-durable-test' },
    );
    const described = describeConfig(withKeys);
    const serialized = JSON.stringify(described);
    assert.equal(serialized.includes('sk-live-secret-key'), false);
    assert.equal(serialized.includes('super-secret-proxy-key'), false);
    assert.equal((described.brain as { apiKey: string }).apiKey, 'set');
    assert.equal((described.proxy as { apiKey: string }).apiKey, 'set');

    const withoutProxyKey = loadConfig({ PROFILE: 'fake' }, { rootDir: '/tmp/voice-pi-durable-test' });
    const describedFake = describeConfig(withoutProxyKey);
    assert.equal((describedFake.proxy as { apiKey: string }).apiKey, 'missing');
  });
});
