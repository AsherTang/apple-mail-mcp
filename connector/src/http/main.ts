#!/usr/bin/env node
/**
 * http/main.ts
 * Process entry for the remote connector (run by the LaunchAgent).
 *
 *   Claude ──HTTPS──> Tailscale Funnel ──> 127.0.0.1:<port> (this process)
 *     ──stdio──> python -m apple_mail_mcp --read-only --connector ──> Mail.app
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { createConnectorApp } from './app.js';
import { loadConfig } from './config.js';
import { loadEnvFile } from './env.js';
import { assertBackendTools } from './gateway.js';
import { MailApp } from './mailApp.js';
import { type BackendClient, MailBackend } from './mailBackend.js';
import { ConnectorOAuthProvider } from './oauthProvider.js';
import { PasskeyService } from './passkeys.js';
import { realWebAuthn } from './webauthn.js';

const log = (message: string) =>
  process.stderr.write(`${new Date().toISOString()} ${message}\n`);

// connector/dist/http/main.js → connector/ and the repository root.
const connectorRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = resolve(connectorRoot, '..');

async function main(): Promise<void> {
  loadEnvFile();
  const config = loadConfig(process.env);
  const pkg = JSON.parse(
    readFileSync(join(connectorRoot, 'package.json'), 'utf8'),
  ) as { name: string; version: string };

  const provider = new ConnectorOAuthProvider({
    dataDir: config.dataDir,
    allowedRedirectUris: config.allowedRedirectUris,
    resourceUrl: new URL('/mcp', config.publicUrl),
  });
  const passkeys = new PasskeyService({
    dataDir: config.dataDir,
    rpId: config.publicUrl.hostname,
    origin: config.publicUrl.origin,
    lib: realWebAuthn,
  });
  // Fail fast on corrupt state instead of at the first request.
  provider.checkState();
  passkeys.checkState();

  // Mail.app must be running for AppleScript to answer quickly.
  const mailApp = new MailApp({ dataDir: config.dataDir, log });
  await mailApp.ensureRunning();
  mailApp.watch(config.mailCheckIntervalSec);

  const python = config.python ?? join(repoRoot, '.venv', 'bin', 'python');
  const backend = new MailBackend({
    log,
    // Re-checked on every restart of the Python process, not only at boot.
    validateTools: assertBackendTools,
    connect: async () => {
      const transport = new StdioClientTransport({
        command: python,
        args: ['-m', 'apple_mail_mcp', '--read-only', '--connector'],
        cwd: repoRoot,
        env: {
          ...getDefaultEnvironment(),
          PYTHONPATH: join(repoRoot, 'plugin'),
          PYTHONUNBUFFERED: '1',
          // No banner in the log, no update checks or tracing from the backend.
          FASTMCP_SHOW_SERVER_BANNER: 'false',
          FASTMCP_CHECK_FOR_UPDATES: 'off',
          FASTMCP_TELEMETRY_MODE: 'off',
        },
        stderr: 'inherit',
      });
      const client = new Client({
        name: `${pkg.name}-gateway`,
        version: pkg.version,
      });
      await client.connect(transport);
      const wrapped: BackendClient = {
        listTools: () => client.listTools(),
        callTool: (params, _schema, options) =>
          client.callTool(params, undefined, options),
        getInstructions: () => client.getInstructions(),
        close: () => client.close(),
      };
      client.onclose = () => wrapped.onclose?.();
      log(`mail backend started (${python})`);
      return wrapped;
    },
  });
  await backend.start();

  const { app, close } = createConnectorApp({
    config,
    provider,
    passkeys,
    backend,
    ensureMailRunning: mailApp.ensureRunning,
    browserBundlePath: join(
      connectorRoot,
      'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js',
    ),
    serverInfo: { name: pkg.name, version: pkg.version },
    log,
  });

  const server = app.listen(config.port, config.host, () => {
    log(
      `connector ${pkg.version} listening on http://${config.host}:${config.port} — public ${new URL('/mcp', config.publicUrl).href} — ${passkeys.list().length} passkey(s)`,
    );
    // Asks macOS for the Automation permission on first run (dialog on the
    // Mac's screen) and records the answer; never blocks serving.
    void mailApp.checkAutomation();
  });
  server.on('error', (error) => {
    log(`listen failed: ${error.message}`);
    process.exit(1);
  });

  const shutdown = (signal: NodeJS.Signals) => {
    log(`received ${signal}, shutting down`);
    mailApp.stop();
    void close()
      .then(() => backend.close())
      .finally(() => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  log(
    `startup failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
