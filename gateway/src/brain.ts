/**
 * Model access for the brain: the text model that answers requests.
 *
 * The `fake` profile uses pi-ai's scripted faux provider, so headless tests need no network. The `live`
 * profile registers one model behind an OpenAI-compatible proxy, through whichever API flavor
 * `BRAIN_API` selects. Neither profile registers tools.
 */
import * as completions from '@earendil-works/pi-ai/api/openai-completions';
import * as responses from '@earendil-works/pi-ai/api/openai-responses';
import { createModels, createProvider, type Models } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, type FauxProviderHandle } from '@earendil-works/pi-ai/providers/faux';
import type { ModelRef } from '@earendil-works/pi-durable';
import type { BrainConfig } from './config.js';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';

export type { ModelRef } from '@earendil-works/pi-durable';

export interface Brain {
  readonly models: Models;
  /** Provider and model ID a conversation is configured with. */
  readonly model: ModelRef;
  readonly fallbackModel?: ModelRef;
  readonly primaryTimeoutMs?: number;
  readonly maxPrimaryRetries?: number;
  readonly thinkingLevel: ModelThinkingLevel;
}

export const BRAIN_PROVIDER_ID = 'brain';

/** Budgets assumed for a proxy model whose limits are not declared to us. */
const ASSUMED_CONTEXT_WINDOW = 128_000;
const ASSUMED_MAX_TOKENS = 4096;

export type FakeBrain = Brain & { readonly faux: FauxProviderHandle };

/**
 * Scripted fake brain. `options.delayMs` is a test-only hook (fake profile only): each
 * scripted response waits that long before answering, so recovery tests can kill the
 * gateway mid-run or race Stop against the brain deterministically.
 */
export function createFakeBrain(
  script: readonly string[] = ['Fake brain ready.'],
  options: { readonly delayMs?: number } = {},
): FakeBrain {
  const faux = fauxProvider();
  const delayMs = options.delayMs ?? 0;
  faux.setResponses(
    script.map((text) =>
      delayMs > 0
        ? async () => {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            return fauxAssistantMessage(text);
          }
        : fauxAssistantMessage(text),
    ),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, model: { provider: faux.provider.id, modelId: faux.getModel().id }, thinkingLevel: 'off', faux };
}

export function createLiveBrain(brain: BrainConfig): Brain {
  const apiKey = brain.apiKey;
  const models = createModels();
  const modelsList = [
    {
      id: brain.model,
      name: brain.model,
      api: brain.api,
      provider: BRAIN_PROVIDER_ID,
      baseUrl: brain.baseUrl,
      input: ['text'] as ('text' | 'image')[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: brain.thinkingLevel !== 'off',
      contextWindow: ASSUMED_CONTEXT_WINDOW,
      maxTokens: ASSUMED_MAX_TOKENS,
      ...(brain.compat ? { compat: brain.compat } : {}),
    },
  ];
  const fallbackModelId =
    brain.fallbackModel?.trim() && brain.fallbackModel.trim() !== brain.model
      ? brain.fallbackModel.trim()
      : undefined;
  if (fallbackModelId) {
    modelsList.push({
      id: fallbackModelId,
      name: fallbackModelId,
      api: brain.api,
      provider: BRAIN_PROVIDER_ID,
      baseUrl: brain.baseUrl,
      input: ['text'] as ('text' | 'image')[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: brain.thinkingLevel !== 'off',
      contextWindow: ASSUMED_CONTEXT_WINDOW,
      maxTokens: ASSUMED_MAX_TOKENS,
      ...(brain.compat ? { compat: brain.compat } : {}),
    });
  }
  models.setProvider(
    createProvider({
      id: BRAIN_PROVIDER_ID,
      baseUrl: brain.baseUrl,
      // An empty key leaves the provider unconfigured, so `checkAuth()` reports it before any turn is admitted.
      auth: { apiKey: { name: 'Brain API key', resolve: async () => (apiKey ? { auth: { apiKey }, source: 'BRAIN_API_KEY' } : undefined) } },
      models: modelsList,
      api: {
        'openai-completions': { stream: completions.stream, streamSimple: completions.streamSimple },
        'openai-responses': { stream: responses.stream, streamSimple: responses.streamSimple },
      },
    }),
  );
  return {
    models,
    model: { provider: BRAIN_PROVIDER_ID, modelId: brain.model },
    ...(fallbackModelId ? { fallbackModel: { provider: BRAIN_PROVIDER_ID, modelId: fallbackModelId } } : {}),
    primaryTimeoutMs: brain.primaryTimeoutMs,
    maxPrimaryRetries: brain.maxPrimaryRetries,
    thinkingLevel: brain.thinkingLevel,
  };
}

/** Build the configured brain: the proxy when the live profile supplies one, the scripted fake otherwise. */
export function createBrain(config: { profile: 'fake' | 'live'; brain: BrainConfig | undefined }): Brain {
  if (config.profile === 'live') {
    if (!config.brain) throw new Error('The live profile needs the brain proxy settings.');
    return createLiveBrain(config.brain);
  }
  return createFakeBrain();
}
