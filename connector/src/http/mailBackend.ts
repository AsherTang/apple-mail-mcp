/**
 * http/mailBackend.ts
 * The Python Apple Mail MCP server (`--read-only --connector`), run as one
 * stdio child process and shared by every HTTP session. No extra port is
 * opened: the only way in is through this gateway.
 */

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

/** What the gateway needs from an MCP client connected to the backend. */
export interface BackendClient {
  listTools(): Promise<{ tools: Tool[] }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: undefined,
    options?: { timeout?: number },
  ): Promise<unknown>;
  getInstructions(): string | undefined;
  close(): Promise<void>;
  /** Set by the backend; called when the child process goes away. */
  onclose?: () => void;
}

export interface MailBackendOptions {
  /** Starts the child process and returns a connected client. */
  connect: () => Promise<BackendClient>;
  log: (line: string) => void;
  /**
   * Per-call timeout. Must exceed the backend's own worst case (30 s lock
   * wait + 300 s AppleScript timeout): a sync tool keeps running after the
   * request is abandoned, so a shorter timeout would report failure for an
   * update that is still applied later.
   */
  callTimeoutMs?: number;
  /** Checked on every (re)connect; throw to refuse the backend. */
  validateTools?: (tools: Tool[]) => void;
  /** After a failed start, calls fail fast for this long (default 5 s). */
  retryDelayMs?: number;
  now?: () => number;
}

export const DEFAULT_CALL_TIMEOUT_MS = 340_000;

export class MailBackend {
  private client: BackendClient | null = null;
  private connecting: Promise<BackendClient> | null = null;
  private tools: Tool[] | null = null;
  private serverInstructions: string | undefined;
  private closed = false;
  private failedAt: number | null = null;

  constructor(private readonly options: MailBackendOptions) {}

  /** Connects once; reconnects lazily after the child process exits. */
  private ensureClient(): Promise<BackendClient> {
    if (this.closed) return Promise.reject(new Error('backend closed'));
    if (this.client) return Promise.resolve(this.client);
    const now = (this.options.now ?? Date.now)();
    if (
      !this.connecting &&
      this.failedAt !== null &&
      now - this.failedAt < (this.options.retryDelayMs ?? 5000)
    ) {
      return Promise.reject(new Error('mail backend is restarting'));
    }
    if (!this.connecting) {
      this.connecting = this.connectOnce()
        .then(
          (client) => {
            this.failedAt = null;
            return client;
          },
          (error) => {
            this.failedAt = (this.options.now ?? Date.now)();
            throw error;
          },
        )
        .finally(() => {
          this.connecting = null;
        });
    }
    return this.connecting;
  }

  private async connectOnce(): Promise<BackendClient> {
    const client = await this.options.connect();
    let dead = false;
    client.onclose = () => {
      dead = true;
      if (this.client === client) {
        this.client = null;
        this.tools = null;
        if (!this.closed) {
          this.options.log('mail backend exited; it restarts on the next call');
        }
      }
    };
    try {
      const { tools } = await client.listTools();
      this.options.validateTools?.(tools);
      if (dead) throw new Error('mail backend exited during startup');
      this.tools = tools;
      this.serverInstructions = client.getInstructions();
      this.client = client;
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  /** Starts the backend now so startup fails fast if Python is broken. */
  async start(): Promise<void> {
    await this.ensureClient();
  }

  instructions(): string | undefined {
    return this.serverInstructions;
  }

  async listTools(): Promise<Tool[]> {
    await this.ensureClient();
    return this.tools ?? [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown> | undefined,
  ): Promise<CallToolResult> {
    const client = await this.ensureClient();
    return (await client.callTool({ name, arguments: args }, undefined, {
      timeout: this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    })) as CallToolResult;
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = null;
    await client?.close().catch(() => {});
  }
}
