/**
 * http/oauthProvider.ts
 * Single-owner OAuth 2.1 authorization server for the remote connector.
 *
 * The SDK's `mcpAuthRouter` owns the protocol (metadata, DCR, PKCE checks,
 * error responses); this class owns state. `authorize` does not decide on its
 * own: it parks the request and sends the browser to the passkey login page,
 * which calls `completeAuthorization` once a passkey assertion verifies.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  TooManyRequestsError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import { isLocalHost } from './config.js';
import { JsonStore } from './store.js';

export const PENDING_TTL_MS = 10 * 60 * 1000;
export const CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SCOPES = ['mcp'];
/** Registration is open to the internet; keep every unauthenticated store bounded. */
export const MAX_PENDING_REQUESTS = 100;
export const MAX_CLIENTS = 200;
/** Clients that never completed a passkey login are dropped after this. */
export const CLIENT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

export interface PendingRequest {
  clientId: string;
  clientName?: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

interface TokenFile {
  access: Record<string, TokenRecord>;
  refresh: Record<string, TokenRecord>;
}

type StoredClient = OAuthClientInformationFull & {
  registered_at?: number;
  authorized_at?: number;
};
type ClientFile = Record<string, StoredClient>;

const randomToken = (): string => randomBytes(32).toString('base64url');
const hash = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

export interface ConnectorOAuthProviderOptions {
  dataDir: string;
  /** Exact callback URLs; loopback entries match any port. */
  allowedRedirectUris: string[];
  /** The protected resource (the /mcp URL) every token is bound to. */
  resourceUrl?: URL;
  now?: () => number;
}

/** Same resource URL, ignoring fragment and one trailing slash. */
const sameResource = (a: URL, b: URL): boolean => {
  const norm = (u: URL) => {
    const copy = new URL(u.href);
    copy.hash = '';
    return copy.href.replace(/\/$/, '');
  };
  return norm(a) === norm(b);
};

export class ConnectorOAuthProvider implements OAuthServerProvider {
  private readonly now: () => number;
  private readonly allowedRedirectUris: URL[];
  private readonly resourceUrl?: URL;
  private readonly clients: JsonStore<ClientFile>;
  // Uncached: the admin CLI may revoke tokens while the server runs.
  private readonly tokens: JsonStore<TokenFile>;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly codes = new Map<string, IssuedCode>();

  constructor(options: ConnectorOAuthProviderOptions) {
    this.now = options.now ?? Date.now;
    this.allowedRedirectUris = options.allowedRedirectUris.map(
      (u) => new URL(u),
    );
    this.resourceUrl = options.resourceUrl;
    this.clients = new JsonStore<ClientFile>(
      options.dataDir,
      'clients.json',
      () => ({}),
    );
    this.tokens = new JsonStore<TokenFile>(
      options.dataDir,
      'tokens.json',
      () => ({ access: {}, refresh: {} }),
      { cache: false },
    );
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => {
        // Guard against prototype keys such as `__proto__`.
        const client = this.clients.read()[clientId];
        if (client?.client_id !== clientId) return undefined;
        // Secrets never expire here; also covers clients stored while the
        // SDK's 30-day default was still in effect.
        return client.client_secret_expires_at
          ? { ...client, client_secret_expires_at: 0 }
          : client;
      },
      registerClient: (client) => {
        for (const uri of client.redirect_uris) this.assertRedirectAllowed(uri);
        const full = client as OAuthClientInformationFull;
        const now = this.now();
        this.clients.update((all) => {
          for (const [id, stored] of Object.entries(all)) {
            // Clients stored before registered_at existed are kept.
            const registeredAt = stored.registered_at;
            if (
              !stored.authorized_at &&
              registeredAt !== undefined &&
              registeredAt <= now - CLIENT_IDLE_TTL_MS
            ) {
              delete all[id];
            }
          }
          if (Object.keys(all).length >= MAX_CLIENTS) {
            throw new TooManyRequestsError('Too many registered clients');
          }
          all[full.client_id] = { ...full, registered_at: now };
        });
        return full;
      },
    };
  }

  private assertRedirectAllowed(uri: string): void {
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      throw new InvalidClientMetadataError(`Invalid redirect_uri: ${uri}`);
    }
    const local = isLocalHost(url.hostname);
    const allowed =
      !url.hash &&
      (url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
      this.allowedRedirectUris.some(
        (entry) =>
          entry.protocol === url.protocol &&
          entry.hostname === url.hostname &&
          entry.pathname === url.pathname &&
          (local || entry.port === url.port),
      );
    if (!allowed) {
      throw new InvalidClientMetadataError(
        `redirect_uri not allowed by this server: ${uri}`,
      );
    }
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    if (
      params.resource &&
      this.resourceUrl &&
      !sameResource(params.resource, this.resourceUrl)
    ) {
      throw new InvalidTargetError(`Unknown resource: ${params.resource.href}`);
    }
    this.sweep();
    while (this.pending.size >= MAX_PENDING_REQUESTS) {
      const oldest = this.pending.keys().next().value as string;
      this.pending.delete(oldest);
    }
    const id = randomToken();
    this.pending.set(id, {
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      // Only one scope exists; never grant anything that was merely asked for.
      scopes: DEFAULT_SCOPES,
      resource: (params.resource ?? this.resourceUrl)?.href,
      expiresAt: this.now() + PENDING_TTL_MS,
    });
    res.redirect(302, `/passkey/login?req=${encodeURIComponent(id)}`);
  }

  getPendingRequest(id: string): PendingRequest | undefined {
    const request = this.pending.get(id);
    if (!request) return undefined;
    if (request.expiresAt <= this.now()) {
      this.pending.delete(id);
      return undefined;
    }
    return request;
  }

  /** Called after a verified passkey assertion. Returns the redirect URL. */
  completeAuthorization(id: string): string {
    const request = this.getPendingRequest(id);
    if (!request)
      throw new InvalidRequestError('Authorization request expired');
    this.pending.delete(id);
    const code = randomToken();
    this.codes.set(code, {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      scopes: request.scopes,
      resource: request.resource,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    const target = new URL(request.redirectUri);
    target.searchParams.set('code', code);
    if (request.state !== undefined)
      target.searchParams.set('state', request.state);
    return target.href;
  }

  private lookupCode(
    client: OAuthClientInformationFull,
    code: string,
  ): IssuedCode {
    const issued = this.codes.get(code);
    if (!issued || issued.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid authorization code');
    }
    if (issued.expiresAt <= this.now()) {
      this.codes.delete(code);
      throw new InvalidGrantError('Authorization code expired');
    }
    return issued;
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    return this.lookupCode(client, authorizationCode).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const issued = this.lookupCode(client, authorizationCode);
    this.codes.delete(authorizationCode);
    if (redirectUri !== undefined && redirectUri !== issued.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match');
    }
    return this.issueTokens(issued);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    const key = hash(refreshToken);
    let record: TokenRecord | undefined;
    this.tokens.update((file) => {
      record = file.refresh[key];
      delete file.refresh[key];
    });
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid refresh token');
    }
    if (record.expiresAt <= this.now()) {
      throw new InvalidGrantError('Refresh token expired');
    }
    return this.issueTokens(record);
  }

  private issueTokens(grant: {
    clientId: string;
    scopes: string[];
    resource?: string;
  }): OAuthTokens {
    const access = randomToken();
    const refresh = randomToken();
    const now = this.now();
    const base = {
      clientId: grant.clientId,
      scopes: grant.scopes,
      resource: grant.resource,
    };
    const client = this.clients.read()[grant.clientId];
    if (client && !client.authorized_at) {
      this.clients.update((all) => {
        const target = all[grant.clientId];
        if (target) target.authorized_at = now;
      });
    }
    this.tokens.update((file) => {
      this.prune(file, now);
      file.access[hash(access)] = { ...base, expiresAt: now + ACCESS_TTL_MS };
      file.refresh[hash(refresh)] = {
        ...base,
        expiresAt: now + REFRESH_TTL_MS,
      };
    });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: refresh,
      scope: grant.scopes.join(' '),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = this.tokens.read().access[hash(token)];
    if (!record || record.expiresAt <= this.now()) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.expiresAt / 1000),
      resource: record.resource ? new URL(record.resource) : undefined,
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const key = hash(request.token);
    this.tokens.update((file) => {
      for (const bucket of [file.access, file.refresh]) {
        if (bucket[key]?.clientId === client.client_id) delete bucket[key];
      }
    });
  }

  /** Parses every state file; throws a descriptive error if one is broken. */
  checkState(): void {
    this.clients.read();
    this.tokens.read();
  }

  /** Live (unexpired) refresh tokens, i.e. signed-in clients. */
  tokenCount(): number {
    const now = this.now();
    return Object.values(this.tokens.read().refresh).filter(
      (record) => record.expiresAt > now,
    ).length;
  }

  /** Drops every token. Returns how many were removed. */
  revokeAllTokens(): number {
    let count = 0;
    this.tokens.update((file) => {
      count =
        Object.keys(file.access).length + Object.keys(file.refresh).length;
      file.access = {};
      file.refresh = {};
    });
    return count;
  }

  private prune(file: TokenFile, now: number): void {
    for (const bucket of [file.access, file.refresh]) {
      for (const [key, record] of Object.entries(bucket)) {
        if (record.expiresAt <= now) delete bucket[key];
      }
    }
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, request] of this.pending) {
      if (request.expiresAt <= now) this.pending.delete(id);
    }
    for (const [code, issued] of this.codes) {
      if (issued.expiresAt <= now) this.codes.delete(code);
    }
  }
}
