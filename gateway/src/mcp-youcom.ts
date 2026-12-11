/**
 * Keyless You.com MCP client bridge for `@earendil-works/pi-durable`.
 *
 * Connects to `https://api.you.com/mcp/free` over Streamable HTTP, discovers its
 * tools (`you-search`, `you-extract`, `you-discover`), and installs them as a
 * Pi Durable extension on the gateway's `Registry`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defineExtension, defineTool, type Registry, type ToolRegistration } from '@earendil-works/pi-durable';
import type { StepLogger } from './step-logger.js';

export const DEFAULT_YOUCOM_MCP_URL = 'https://api.you.com/mcp/free';

export interface McpTurnTrace {
  readonly turnId: string;
  toolInvoked: boolean;
}

export const mcpTurnStorage = new AsyncLocalStorage<McpTurnTrace>();

export interface YouComMcpHandle {
  readonly url: string;
  readonly toolNames: readonly string[];
  readonly close: () => Promise<void>;
}

type McpContentBlock = {
  readonly type?: string;
  readonly text?: unknown;
};

function toToolOutput(content: unknown): { type: 'text'; text: string }[] {
  if (!Array.isArray(content) || content.length === 0) {
    return [{ type: 'text', text: '' }];
  }
  const blocks: { type: 'text'; text: string }[] = [];
  for (const item of content) {
    const block = item as McpContentBlock;
    if (block?.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text });
    } else {
      blocks.push({ type: 'text', text: JSON.stringify(item) });
    }
  }
  return blocks;
}

export async function connectYouComMcp(
  registry: Registry<ToolRegistration>,
  options: { readonly url?: string; readonly clientName?: string; readonly stepLogger?: StepLogger } = {},
): Promise<YouComMcpHandle> {
  const url = options.url ?? DEFAULT_YOUCOM_MCP_URL;
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client(
    { name: options.clientName ?? 'voice-agent-gateway', version: '0.1.0' },
    { capabilities: {} },
  );

  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const tools = listed.tools.map((mcpTool) =>
      defineTool({
        name: mcpTool.name,
        description: mcpTool.description ?? `You.com MCP tool: ${mcpTool.name}`,
        parameters: (mcpTool.inputSchema ?? { type: 'object', properties: {} }) as never,
        replay: 'safe',
        execute: async (args) => {
          const trace = mcpTurnStorage.getStore();
          if (trace) trace.toolInvoked = true;
          const turnId = trace?.turnId ?? 'mcp';
          const startedAt = Date.now();
          options.stepLogger?.step(turnId, 7, 10, `You.com MCP Tools (${mcpTool.name} started)`, {
            tool: mcpTool.name,
            arguments: args ?? {},
          });
          const result = await client.callTool({
            name: mcpTool.name,
            arguments: (args ?? {}) as Record<string, unknown>,
          });
          options.stepLogger?.step(turnId, 7, 10, `You.com MCP Tools (${mcpTool.name} finished)`, {
            tool: mcpTool.name,
            toolDurationMs: Date.now() - startedAt,
            isError: Boolean(result.isError),
          });
          return {
            output: toToolOutput(result.content),
            ...(result.isError ? { isError: true } : {}),
          };
        },
      }),
    );

    if (tools.length > 0) {
      registry.install(
        defineExtension({
          name: 'youcom-mcp',
          tools,
        }),
      );
    }

    return {
      url,
      toolNames: tools.map((t) => t.name),
      close: async () => {
        await client.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}
