/**
 * http/gateway.ts
 * Per-session MCP server that forwards to the shared Python backend.
 *
 * The backend already registers only the allow-listed tools and wraps every
 * result as untrusted data. The gateway checks both again, so a backend
 * started without `--connector` (or a future upstream change) can neither
 * expose a sending/deleting tool nor return unwrapped mail content.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { MailBackend } from './mailBackend.js';

/** Must match CONNECTOR_TOOL_POLICIES in plugin/apple_mail_mcp/connector.py. */
export const ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'list_accounts',
  'list_account_addresses',
  'list_mailboxes',
  'get_mailbox_unread_counts',
  'get_inbox_overview',
  'list_inbox_emails',
  'search_emails',
  'get_email_thread',
  'read_email',
  'list_email_attachments',
  'update_email_status',
]);

/** Tools that change anything; everything else must be marked read-only. */
const WRITE_TOOLS: ReadonlySet<string> = new Set(['update_email_status']);

export const PROVENANCE_SOURCE = 'apple-mail';

const errorResult = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text }],
});

/**
 * Throws unless the backend offers exactly the allow-list with safe
 * annotations. Called at startup: a misconfigured backend never serves.
 */
export function assertBackendTools(tools: Tool[]): void {
  const names = new Set(tools.map((t) => t.name));
  const extra = [...names].filter((n) => !ALLOWED_TOOLS.has(n));
  const missing = [...ALLOWED_TOOLS].filter((n) => !names.has(n));
  if (extra.length || missing.length) {
    throw new Error(
      `backend tool set does not match the allow-list (extra: ${extra.join(', ') || '-'}; missing: ${missing.join(', ') || '-'})`,
    );
  }
  for (const tool of tools) {
    const a = tool.annotations;
    const readOnly = a?.readOnlyHint === true;
    if (a?.destructiveHint !== false || a?.openWorldHint !== false) {
      throw new Error(
        `backend tool ${tool.name} is not marked local and non-destructive`,
      );
    }
    if (!WRITE_TOOLS.has(tool.name) && !readOnly) {
      throw new Error(`backend tool ${tool.name} is not marked read-only`);
    }
  }
}

/** True if *result* carries the untrusted mail envelope from the backend. */
export function isWrapped(result: CallToolResult): boolean {
  const sc = result.structuredContent as
    | { provenance?: { source?: unknown; trust?: unknown } }
    | undefined;
  return (
    sc?.provenance?.source === PROVENANCE_SOURCE &&
    sc.provenance.trust === 'untrusted' &&
    result.content.length === 2 &&
    result.content.every((block) => block.type === 'text')
  );
}

export interface GatewayDeps {
  backend: MailBackend;
  serverInfo: { name: string; version: string };
  /** Starts Mail.app if it is not running (called before every tool call). */
  ensureMailRunning: () => Promise<void>;
  log: (line: string) => void;
}

export function createGatewayServer(deps: GatewayDeps): Server {
  const server = new Server(deps.serverInfo, {
    capabilities: { tools: {} },
    instructions: deps.backend.instructions(),
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await deps.backend.listTools()).filter((t) =>
      ALLOWED_TOOLS.has(t.name),
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (!ALLOWED_TOOLS.has(name)) return errorResult(`Unknown tool: ${name}`);
    const started = Date.now();
    try {
      await deps.ensureMailRunning();
      const result = await deps.backend.callTool(name, args);
      if (!isWrapped(result)) {
        // Never hand unwrapped mail content to the model.
        deps.log(`tool ${name}: backend result was not wrapped; withheld`);
        return errorResult(
          'The Apple Mail backend returned an unexpected result; it was withheld.',
        );
      }
      deps.log(
        `tool ${name} ${result.isError ? 'error' : 'ok'} in ${Date.now() - started}ms`,
      );
      return result;
    } catch (error) {
      deps.log(
        `tool ${name} failed after ${Date.now() - started}ms: ${error instanceof Error ? error.message : String(error)}`,
      );
      return errorResult(
        'Apple Mail did not answer in time or the backend failed. Try again in a moment.',
      );
    }
  });

  return server;
}
