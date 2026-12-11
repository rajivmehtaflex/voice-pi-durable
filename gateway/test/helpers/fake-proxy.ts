import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface RecordedProxyRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: Record<string, unknown>;
}

export type FakeUpstreamAction =
  | {
      readonly kind: 'stream';
      readonly chunks: readonly string[];
      readonly chunkDelayMs?: number;
      readonly finishReason?: 'stop' | 'length';
      readonly usage?: {
        readonly prompt_tokens: number;
        readonly completion_tokens: number;
        readonly total_tokens: number;
      };
    }
  | {
      readonly kind: 'drop_mid_stream';
      readonly partialText: string;
      readonly delayBeforeDropMs?: number;
    }
  | {
      readonly kind: 'http_error';
      readonly status: number;
      readonly message: string;
    };

export type FakeUpstreamHandler = (
  req: RecordedProxyRequest,
  index: number,
  rawReq: IncomingMessage,
) => FakeUpstreamAction | Promise<FakeUpstreamAction>;

export interface FakeProxyHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly requests: RecordedProxyRequest[];
  setHandler: (handler: FakeUpstreamHandler) => void;
  enqueue: (...actions: FakeUpstreamAction[]) => void;
  reset: () => void;
  close: () => Promise<void>;
}

function defaultAction(index: number): FakeUpstreamAction {
  return {
    kind: 'stream',
    chunks: ['Fake ', `upstream response #${index + 1}.`],
    finishReason: 'stop',
    usage: {
      prompt_tokens: 12,
      completion_tokens: 5,
      total_tokens: 17,
    },
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function writeSseEvent(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function startFakeProxy(): Promise<FakeProxyHandle> {
  const requests: RecordedProxyRequest[] = [];
  const queue: FakeUpstreamAction[] = [];
  let customHandler: FakeUpstreamHandler | undefined;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? '/';
      if (req.method !== 'POST' || (!url.endsWith('/chat/completions') && url !== '/v1/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Not found: ${url}` } }));
        return;
      }

      const body = await readJsonBody(req);
      const index = requests.length;
      const recorded: RecordedProxyRequest = {
        method: req.method,
        url,
        headers: req.headers,
        body,
      };
      requests.push(recorded);

      const action =
        queue.length > 0
          ? (queue.shift() as FakeUpstreamAction)
          : customHandler
            ? await customHandler(recorded, index, req)
            : defaultAction(index);

      const abortController = new AbortController();
      req.on('close', () => abortController.abort());
      res.on('close', () => abortController.abort());

      if (action.kind === 'http_error') {
        res.writeHead(action.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: action.message, type: 'server_error' } }));
        return;
      }

      const model = typeof body.model === 'string' ? body.model : 'fake-model';
      const id = `chatcmpl-upstream-${index + 1}`;
      const created = Math.floor(Date.now() / 1000);

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      if (action.kind === 'drop_mid_stream') {
        writeSseEvent(res, {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: action.partialText }, finish_reason: null }],
        });
        if (action.delayBeforeDropMs && action.delayBeforeDropMs > 0) {
          await sleep(action.delayBeforeDropMs, abortController.signal);
        }
        if (!abortController.signal.aborted) {
          res.socket?.destroy();
        }
        return;
      }

      writeSseEvent(res, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      });

      for (const chunk of action.chunks) {
        if (abortController.signal.aborted) return;
        if (action.chunkDelayMs && action.chunkDelayMs > 0) {
          await sleep(action.chunkDelayMs, abortController.signal);
        }
        if (abortController.signal.aborted) return;
        writeSseEvent(res, {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
        });
      }

      if (abortController.signal.aborted) return;

      writeSseEvent(res, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: action.finishReason ?? 'stop' }],
        ...(action.usage
          ? {
              usage: {
                prompt_tokens: action.usage.prompt_tokens,
                completion_tokens: action.usage.completion_tokens,
                total_tokens: action.usage.total_tokens,
              },
            }
          : {}),
      });
      res.write('data: [DONE]\n\n');
      res.end();
    })().catch((error: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: (error as Error).message } }));
      } else {
        res.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const port = (server.address() as { port: number }).port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    setHandler: (handler) => {
      customHandler = handler;
    },
    enqueue: (...actions) => {
      queue.push(...actions);
    },
    reset: () => {
      requests.length = 0;
      queue.length = 0;
      customHandler = undefined;
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
