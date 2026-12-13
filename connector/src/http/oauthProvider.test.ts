import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import {
  ConnectorOAuthProvider,
  MAX_CLIENTS,
  MAX_PENDING_REQUESTS,
} from './oauthProvider.js';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const RESOURCE = 'https://mini.example.ts.net/mcp';

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'oauth-'));
  let clock = 1_000_000_000_000;
  const make = () =>
    new ConnectorOAuthProvider({
      dataDir,
      allowedRedirectUris: [CALLBACK, 'http://localhost/callback'],
      resourceUrl: new URL(RESOURCE),
      now: () => clock,
    });
  const provider = make();
  return {
    dataDir,
    provider,
    make,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const register = async (
  provider: ConnectorOAuthProvider,
  redirect = CALLBACK,
): Promise<OAuthClientInformationFull> =>
  provider.clientsStore.registerClient!({
    client_id: crypto.randomUUID(),
    client_id_issued_at: 1,
    redirect_uris: [redirect],
    token_endpoint_auth_method: 'none',
  } as OAuthClientInformationFull);

const fakeRes = () => {
  const res = { redirect: jest.fn() };
  return res as unknown as Response & { redirect: jest.Mock };
};

async function authorize(
  provider: ConnectorOAuthProvider,
  client: OAuthClientInformationFull,
) {
  const res = fakeRes();
  await provider.authorize(
    client,
    {
      codeChallenge: 'challenge-abc',
      redirectUri: CALLBACK,
      state: 'st8',
      scopes: ['mcp'],
    },
    res,
  );
  const location = res.redirect.mock.calls[0]![1] as string;
  return new URL(location, 'https://x').searchParams.get('req')!;
}

async function issueTokens(
  provider: ConnectorOAuthProvider,
  client: OAuthClientInformationFull,
) {
  const reqId = await authorize(provider, client);
  const code = new URL(provider.completeAuthorization(reqId)).searchParams.get(
    'code',
  )!;
  return provider.exchangeAuthorizationCode(client, code, undefined, CALLBACK);
}

async function authorizeWith(
  provider: ConnectorOAuthProvider,
  client: OAuthClientInformationFull,
  extra: Record<string, unknown>,
) {
  const res = fakeRes();
  await provider.authorize(
    client,
    { codeChallenge: 'c', redirectUri: CALLBACK, ...extra },
    res,
  );
  const reqId = new URL(
    res.redirect.mock.calls[0]![1] as string,
    'https://x',
  ).searchParams.get('req')!;
  const code = new URL(provider.completeAuthorization(reqId)).searchParams.get(
    'code',
  )!;
  return provider.exchangeAuthorizationCode(client, code, undefined, CALLBACK);
}

describe('client registration', () => {
  it('accepts the Claude callback', async () => {
    const { provider } = setup();
    const client = await register(provider);
    expect(
      await provider.clientsStore.getClient(client.client_id),
    ).toMatchObject({
      redirect_uris: [CALLBACK],
    });
  });

  it.each([
    'https://evil.com/cb',
    'http://claude.ai/cb',
    'https://claude.ai.evil.com/cb',
    'https://claude.ai/some/other/path',
    'https://claude.ai/api/mcp/auth_callback#frag',
  ])('rejects %s', async (uri) => {
    const { provider } = setup();
    await expect(register(provider, uri)).rejects.toBeInstanceOf(
      InvalidClientMetadataError,
    );
  });

  it('accepts an allow-listed loopback callback on any port', async () => {
    const { provider } = setup();
    await expect(
      register(provider, 'http://localhost:6274/callback'),
    ).resolves.toBeDefined();
  });

  it('persists clients across instances', async () => {
    const { provider, make } = setup();
    const client = await register(provider);
    expect(await make().clientsStore.getClient(client.client_id)).toBeDefined();
  });
});

describe('authorization', () => {
  it('redirects to the passkey login page', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const res = fakeRes();
    await provider.authorize(
      client,
      { codeChallenge: 'c', redirectUri: CALLBACK },
      res,
    );
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      expect.stringMatching(/^\/passkey\/login\?req=[\w-]{20,}$/),
    );
  });

  it('exposes the pending request until it expires', async () => {
    const { provider, advance } = setup();
    const reqId = await authorize(provider, await register(provider));
    expect(provider.getPendingRequest(reqId)).toMatchObject({
      redirectUri: CALLBACK,
    });
    advance(10 * 60 * 1000 + 1);
    expect(provider.getPendingRequest(reqId)).toBeUndefined();
  });

  it('completes once with code and state', async () => {
    const { provider } = setup();
    const reqId = await authorize(provider, await register(provider));
    const url = new URL(provider.completeAuthorization(reqId));
    expect(url.origin + url.pathname).toBe(CALLBACK);
    expect(url.searchParams.get('code')).toBeTruthy();
    expect(url.searchParams.get('state')).toBe('st8');
    expect(() => provider.completeAuthorization(reqId)).toThrow();
  });

  it('returns the PKCE challenge for a code', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const reqId = await authorize(provider, client);
    const code = new URL(
      provider.completeAuthorization(reqId),
    ).searchParams.get('code')!;
    await expect(
      provider.challengeForAuthorizationCode(client, code),
    ).resolves.toBe('challenge-abc');
  });
});

describe('tokens', () => {
  it('exchanges a code for bearer tokens', async () => {
    const { provider } = setup();
    const tokens = await issueTokens(provider, await register(provider));
    expect(tokens).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'mcp',
    });
    expect(tokens.refresh_token).toBeTruthy();
  });

  it('rejects code reuse', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const reqId = await authorize(provider, client);
    const code = new URL(
      provider.completeAuthorization(reqId),
    ).searchParams.get('code')!;
    await provider.exchangeAuthorizationCode(client, code, undefined, CALLBACK);
    await expect(
      provider.exchangeAuthorizationCode(client, code, undefined, CALLBACK),
    ).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it('rejects a code presented by another client', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const other = await register(provider);
    const reqId = await authorize(provider, client);
    const code = new URL(
      provider.completeAuthorization(reqId),
    ).searchParams.get('code')!;
    await expect(
      provider.exchangeAuthorizationCode(other, code),
    ).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it('rejects a mismatched redirect_uri', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const reqId = await authorize(provider, client);
    const code = new URL(
      provider.completeAuthorization(reqId),
    ).searchParams.get('code')!;
    await expect(
      provider.exchangeAuthorizationCode(
        client,
        code,
        undefined,
        'https://claude.ai/other',
      ),
    ).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it('rejects an expired code', async () => {
    const { provider, advance } = setup();
    const client = await register(provider);
    const reqId = await authorize(provider, client);
    const code = new URL(
      provider.completeAuthorization(reqId),
    ).searchParams.get('code')!;
    advance(6 * 60 * 1000);
    await expect(
      provider.exchangeAuthorizationCode(client, code),
    ).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it('verifies access tokens until they expire', async () => {
    const { provider, advance } = setup();
    const client = await register(provider);
    const tokens = await issueTokens(provider, client);
    await expect(
      provider.verifyAccessToken(tokens.access_token),
    ).resolves.toMatchObject({
      clientId: client.client_id,
      scopes: ['mcp'],
    });
    advance(61 * 60 * 1000);
    await expect(
      provider.verifyAccessToken(tokens.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('rotates refresh tokens and rejects reuse', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const first = await issueTokens(provider, client);
    const second = await provider.exchangeRefreshToken(
      client,
      first.refresh_token!,
    );
    expect(second.refresh_token).not.toBe(first.refresh_token);
    await expect(
      provider.verifyAccessToken(second.access_token),
    ).resolves.toBeDefined();
    await expect(
      provider.exchangeRefreshToken(client, first.refresh_token!),
    ).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it('rejects an expired refresh token', async () => {
    const { provider, advance } = setup();
    const client = await register(provider);
    const tokens = await issueTokens(provider, client);
    advance(31 * 24 * 60 * 60 * 1000);
    await expect(
      provider.exchangeRefreshToken(client, tokens.refresh_token!),
    ).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it('stores only token hashes and survives restart', async () => {
    const { provider, make, dataDir } = setup();
    const tokens = await issueTokens(provider, await register(provider));
    const raw = readFileSync(join(dataDir, 'tokens.json'), 'utf8');
    expect(raw).not.toContain(tokens.access_token);
    expect(raw).not.toContain(tokens.refresh_token);
    await expect(
      make().verifyAccessToken(tokens.access_token),
    ).resolves.toBeDefined();
  });

  it('revokes a refresh token', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const tokens = await issueTokens(provider, client);
    await provider.revokeToken(client, { token: tokens.refresh_token! });
    await expect(
      provider.exchangeRefreshToken(client, tokens.refresh_token!),
    ).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it('counts live refresh tokens', async () => {
    const { provider, advance } = setup();
    expect(provider.tokenCount()).toBe(0);
    await issueTokens(provider, await register(provider));
    expect(provider.tokenCount()).toBe(1);
    advance(31 * 24 * 3600 * 1000);
    expect(provider.tokenCount()).toBe(0);
  });

  it('revokes everything', async () => {
    const { provider } = setup();
    const tokens = await issueTokens(provider, await register(provider));
    expect(provider.revokeAllTokens()).toBe(2);
    expect(provider.tokenCount()).toBe(0);
    await expect(
      provider.verifyAccessToken(tokens.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });
});

describe('resource limits', () => {
  it('evicts the oldest pending requests beyond the cap', async () => {
    const { provider } = setup();
    const client = await register(provider);
    const first = await authorize(provider, client);
    for (let i = 0; i < MAX_PENDING_REQUESTS; i++)
      await authorize(provider, client);
    expect(provider.getPendingRequest(first)).toBeUndefined();
  });

  it('drops clients that never authorized after a day', async () => {
    const { provider, advance } = setup();
    const idle = await register(provider);
    const used = await register(provider);
    await issueTokens(provider, used);
    advance(25 * 60 * 60 * 1000);
    await register(provider);
    expect(
      await provider.clientsStore.getClient(idle.client_id),
    ).toBeUndefined();
    expect(await provider.clientsStore.getClient(used.client_id)).toBeDefined();
  });

  it('refuses registration once the client cap is reached', async () => {
    const { provider } = setup();
    for (let i = 0; i < MAX_CLIENTS; i++) await register(provider);
    await expect(register(provider)).rejects.toThrow(/too many/i);
  });

  it('ignores prototype keys as client ids', async () => {
    const { provider } = setup();
    expect(await provider.clientsStore.getClient('__proto__')).toBeUndefined();
  });

  it('validates its state files', () => {
    const { provider, dataDir } = setup();
    writeFileSync(join(dataDir, 'tokens.json'), '{broken');
    expect(() => provider.checkState()).toThrow(/tokens\.json/);
  });
});

it('keeps clients registered before timestamps were recorded', async () => {
  const { provider, make, dataDir, advance } = setup();
  await register(provider);
  const file = join(dataDir, 'clients.json');
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  for (const c of Object.values(legacy) as Record<string, unknown>[])
    delete c.registered_at;
  writeFileSync(file, JSON.stringify(legacy));
  const fresh = make();
  advance(25 * 60 * 60 * 1000);
  await register(fresh);
  expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toHaveLength(2);
});

it('treats stored client secrets as non-expiring', async () => {
  const { provider } = setup();
  const client = await provider.clientsStore.registerClient!({
    client_id: 'legacy-secret',
    client_id_issued_at: 1,
    client_secret: 's3cret',
    client_secret_expires_at: 1_000,
    redirect_uris: [CALLBACK],
  } as OAuthClientInformationFull);
  expect(
    (await provider.clientsStore.getClient(client.client_id))
      ?.client_secret_expires_at,
  ).toBe(0);
});

describe('scope and resource binding', () => {
  it('grants only the mcp scope whatever is requested', async () => {
    const { provider } = setup();
    const tokens = await authorizeWith(provider, await register(provider), {
      scopes: ['mcp', 'admin'],
    });
    expect(tokens.scope).toBe('mcp');
  });

  it('refuses an authorization for another resource', async () => {
    const { provider } = setup();
    const client = await register(provider);
    await expect(
      provider.authorize(
        client,
        {
          codeChallenge: 'c',
          redirectUri: CALLBACK,
          resource: new URL('https://evil.example/mcp'),
        },
        fakeRes(),
      ),
    ).rejects.toThrow(/resource/i);
  });

  it('binds tokens to the configured resource when none was requested', async () => {
    const { provider } = setup();
    const tokens = await authorizeWith(provider, await register(provider), {});
    expect(
      (await provider.verifyAccessToken(tokens.access_token)).resource?.href,
    ).toBe(RESOURCE);
  });
});
