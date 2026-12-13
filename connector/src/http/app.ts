/**
 * http/app.ts
 * Express app for the remote connector: OAuth (SDK router + our provider),
 * passkey pages, and the bearer-protected Streamable HTTP MCP endpoint.
 */

import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import express, { type ErrorRequestHandler, type Express } from 'express';
import type { ConnectorConfig } from './config.js';
import { createGatewayServer } from './gateway.js';
import type { MailBackend } from './mailBackend.js';
import { McpSessions } from './mcpSessions.js';
import type { ConnectorOAuthProvider } from './oauthProvider.js';
import { passkeyRouter } from './passkeyRoutes.js';
import type { PasskeyService } from './passkeys.js';

export interface ConnectorAppDeps {
  config: ConnectorConfig;
  provider: ConnectorOAuthProvider;
  passkeys: PasskeyService;
  browserBundlePath: string;
  serverInfo: { name: string; version: string };
  /** Shared Python Apple Mail MCP server (read-only connector profile). */
  backend: MailBackend;
  /** Launches Mail.app if needed; awaited before every tool call. */
  ensureMailRunning: () => Promise<void>;
  /** Error sink (default: timestamped line on stderr, i.e. the LaunchAgent log). */
  log?: (line: string) => void;
}

const defaultLog = (line: string) =>
  process.stderr.write(`${new Date().toISOString()} ${line}\n`);

export function createConnectorApp(deps: ConnectorAppDeps): {
  app: Express;
  sessions: McpSessions;
  close(): Promise<void>;
} {
  const { config, provider } = deps;
  // Same guard as the SDK's createMcpExpressApp, but with our own body
  // parsers so the stricter /passkey limit actually applies.
  const app = express();
  // Access log: method, path (never the query string, which can carry OAuth
  // codes), status, duration, client IP and a short user agent.
  const accessLog = deps.log ?? defaultLog;
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      const ua = String(req.headers['user-agent'] ?? '-').slice(0, 60);
      accessLog(
        `${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${Date.now() - started}ms ip=${req.ip} ua="${ua}"`,
      );
    });
    next();
  });
  app.use(
    hostHeaderValidation([config.publicUrl.hostname, 'localhost', '127.0.0.1']),
  );
  app.use('/passkey', express.json({ limit: '64kb' }));
  app.use(express.json({ limit: '1mb' }));
  // Funnel terminates TLS locally and forwards from loopback; trust it so
  // rate limits key on the real client address.
  app.set('trust proxy', 'loopback');

  const mcpUrl = new URL('/mcp', config.publicUrl);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(config.publicUrl.origin),
      resourceServerUrl: mcpUrl,
      scopesSupported: ['mcp'],
      resourceName: 'Apple Mail (read-only)',
      // The SDK default expires client secrets after 30 days, which would
      // break a connector that keeps refreshing its tokens.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );

  app.use(
    passkeyRouter({
      provider,
      passkeys: deps.passkeys,
      browserBundlePath: deps.browserBundlePath,
      audit: deps.log ?? defaultLog,
    }),
  );

  const sessions = new McpSessions(() =>
    createGatewayServer({
      backend: deps.backend,
      serverInfo: deps.serverInfo,
      ensureMailRunning: deps.ensureMailRunning,
      log: deps.log ?? defaultLog,
    }),
  );
  app.all(
    '/mcp',
    requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
      expectedResource: mcpUrl,
    }),
    sessions.handle,
  );

  // Log every unhandled error and answer with a generic body: no stack traces
  // or local paths ever reach the internet, whatever NODE_ENV is.
  const log = deps.log ?? defaultLog;
  const onError: ErrorRequestHandler = (err, req, res, next) => {
    const status = Number(err?.status ?? err?.statusCode) || 500;
    log(`${req.method} ${req.path} failed (${status}): ${err?.stack ?? err}`);
    if (res.headersSent) {
      next(err);
      return;
    }
    const clientError = status >= 400 && status < 500;
    res
      .status(clientError ? status : 500)
      .json({ error: clientError ? 'invalid_request' : 'server_error' });
  };
  app.use(onError);

  return { app, sessions, close: () => sessions.closeAll() };
}
