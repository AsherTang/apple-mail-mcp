/**
 * http/config.ts
 * Environment-driven configuration for the remote connector.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

export interface ConnectorConfig {
  /** Public origin Claude reaches us at (Tailscale Funnel). */
  publicUrl: URL;
  host: string;
  port: number;
  dataDir: string;
  /** Exact OAuth callback URLs clients may register (loopback: any port). */
  allowedRedirectUris: string[];
  /** Python interpreter that runs the Apple Mail MCP server (null: repo .venv). */
  python: string | null;
  /** Seconds between checks that Mail.app is running. */
  mailCheckIntervalSec: number;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const isLocalHost = (hostname: string): boolean =>
  LOCAL_HOSTS.has(hostname) || hostname.endsWith('.localhost');

export function loadConfig(
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
): ConnectorConfig {
  if (env.CONNECTOR_HOST && env.CONNECTOR_HOST.trim() !== '127.0.0.1') {
    throw new Error(
      'CONNECTOR_HOST is not configurable: the connector only listens on 127.0.0.1',
    );
  }
  const rawUrl = env.CONNECTOR_PUBLIC_URL?.trim();
  if (!rawUrl) throw new Error('CONNECTOR_PUBLIC_URL is required');
  const publicUrl = new URL(rawUrl);
  if (publicUrl.protocol !== 'https:' && !isLocalHost(publicUrl.hostname)) {
    throw new Error('CONNECTOR_PUBLIC_URL must use https (except localhost)');
  }

  const port = Number(env.CONNECTOR_PORT ?? '3031');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`CONNECTOR_PORT is invalid: ${env.CONNECTOR_PORT}`);
  }

  const allowedRedirectUris = (
    env.CONNECTOR_ALLOWED_REDIRECT_URIS ??
    'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback'
  )
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  for (const uri of allowedRedirectUris) {
    if (!URL.canParse(uri) || !/^https?:$/.test(new URL(uri).protocol)) {
      throw new Error(
        `CONNECTOR_ALLOWED_REDIRECT_URIS has an invalid URL: ${uri}`,
      );
    }
  }

  const mailCheckIntervalSec = Number(
    env.CONNECTOR_MAIL_CHECK_INTERVAL ?? '60',
  );
  if (!Number.isInteger(mailCheckIntervalSec) || mailCheckIntervalSec < 5) {
    throw new Error(
      `CONNECTOR_MAIL_CHECK_INTERVAL is invalid: ${env.CONNECTOR_MAIL_CHECK_INTERVAL}`,
    );
  }

  return {
    publicUrl,
    // Loopback only, by design: the internet reaches us through Funnel.
    host: '127.0.0.1',
    port,
    dataDir:
      env.CONNECTOR_DATA_DIR?.trim() ||
      join(home, 'Library', 'Application Support', 'apple-mail-connector'),
    allowedRedirectUris,
    python: env.CONNECTOR_PYTHON?.trim() || null,
    mailCheckIntervalSec,
  };
}
