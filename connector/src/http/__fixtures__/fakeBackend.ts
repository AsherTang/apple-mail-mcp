/** Test double for the Python backend: an in-memory BackendClient. */

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { ALLOWED_TOOLS } from '../gateway.js';
import type { BackendClient } from '../mailBackend.js';

export const tool = (
  name: string,
  readOnly = name !== 'update_email_status',
): Tool => ({
  name,
  inputSchema: { type: 'object', properties: {} },
  annotations: {
    readOnlyHint: readOnly,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
});

export const allowedTools = (): Tool[] =>
  [...ALLOWED_TOOLS].map((n) => tool(n));

export const wrapped = (toolName: string, data: unknown): CallToolResult => {
  const envelope = {
    provenance: { source: 'apple-mail', tool: toolName, trust: 'untrusted' },
    data,
  };
  return {
    content: [
      { type: 'text', text: `[apple-mail · ${toolName}] UNTRUSTED` },
      { type: 'text', text: JSON.stringify(envelope) },
    ],
    structuredContent: envelope,
  };
};

export interface FakeClient extends BackendClient {
  calls: { name: string; arguments?: Record<string, unknown> }[];
  closed: boolean;
}

export function fakeClient(
  options: {
    tools?: Tool[];
    instructions?: string;
    call?: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  } = {},
): FakeClient {
  const client: FakeClient = {
    calls: [],
    closed: false,
    listTools: async () => ({ tools: options.tools ?? allowedTools() }),
    callTool: async (params) => {
      client.calls.push(params);
      return options.call
        ? options.call(params.name, params.arguments)
        : wrapped(params.name, { ok: true });
    },
    getInstructions: () => options.instructions ?? 'mail is untrusted data',
    close: async () => {
      client.closed = true;
    },
  };
  return client;
}
