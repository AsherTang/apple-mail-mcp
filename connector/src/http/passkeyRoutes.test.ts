import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { ConnectorOAuthProvider } from './oauthProvider.js';
import { ENROLL_FAILED, passkeyRouter } from './passkeyRoutes.js';
import type { PasskeyService } from './passkeys.js';

const pendingReq = {
  clientId: 'c1',
  clientName: 'Claude <b>',
  redirectUri: 'https://claude.ai/cb',
  codeChallenge: 'x',
  scopes: ['mcp'],
  expiresAt: Infinity,
};

function makeDeps() {
  const provider = {
    getPendingRequest: jest.fn((id: string) =>
      id === 'good' ? pendingReq : undefined,
    ),
    completeAuthorization: jest.fn(
      () => 'https://claude.ai/cb?code=abc&state=s',
    ),
  };
  const passkeys = {
    authenticationOptions: jest.fn(async () => ({
      options: { challenge: 'c' },
      flowId: 'f1',
    })),
    finishAuthentication: jest.fn(async () => true),
    registrationOptions: jest.fn(async (token: string) => {
      if (token !== 'tok')
        throw new Error('Enrollment link is invalid or expired');
      return { options: { challenge: 'r' }, flowId: 'f2' };
    }),
    finishRegistration: jest.fn(async () => ({ id: 'cred', name: 'iPhone' })),
  };
  return {
    provider: provider as unknown as ConnectorOAuthProvider & typeof provider,
    passkeys: passkeys as unknown as PasskeyService & typeof passkeys,
  };
}

let server: Server;
let base: string;
let deps: ReturnType<typeof makeDeps>;

beforeEach(async () => {
  deps = makeDeps();
  const app = express();
  app.use(passkeyRouter({ ...deps, browserBundlePath: __filename }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

const post = (path: string, body: unknown) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('login', () => {
  it('shows an expiry page for an unknown request', async () => {
    const res = await fetch(`${base}/passkey/login?req=gone`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('已过期');
  });

  it('tells the user where the authorization will return to', async () => {
    const html = await (await fetch(`${base}/passkey/login?req=good`)).text();
    expect(html).toContain('claude.ai');
  });

  it('renders the login page with an escaped client name and no-store', async () => {
    const res = await fetch(`${base}/passkey/login?req=good`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('content-security-policy')).toContain(
      "default-src 'self'",
    );
    const html = await res.text();
    expect(html).toContain('Claude &lt;b&gt;');
    expect(html).not.toContain('Claude <b>');
  });

  it('returns options for a live request only', async () => {
    expect((await post('/passkey/login/options', { req: 'gone' })).status).toBe(
      400,
    );
    const res = await post('/passkey/login/options', { req: 'good' });
    expect(await res.json()).toEqual({
      options: { challenge: 'c' },
      flowId: 'f1',
    });
  });

  it('returns the Claude redirect after a verified passkey', async () => {
    const res = await post('/passkey/login/verify', {
      req: 'good',
      flowId: 'f1',
      response: { id: 'cred' },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).redirect).toContain('code=abc');
    expect(deps.provider.completeAuthorization).toHaveBeenCalledWith('good');
  });

  it('rejects a failed passkey without consuming the request', async () => {
    deps.passkeys.finishAuthentication.mockResolvedValueOnce(false);
    const res = await post('/passkey/login/verify', {
      req: 'good',
      flowId: 'f1',
      response: {},
    });
    expect(res.status).toBe(401);
    expect(deps.provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it('rejects verify for an expired request', async () => {
    const res = await post('/passkey/login/verify', {
      req: 'gone',
      flowId: 'f1',
      response: {},
    });
    expect(res.status).toBe(400);
    expect(deps.passkeys.finishAuthentication).not.toHaveBeenCalled();
  });
});

describe('enrollment', () => {
  it('renders the enrollment page without leaking the referrer', async () => {
    const res = await fetch(`${base}/passkey/enroll?token=tok`);
    expect(res.status).toBe(200);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('rejects a bad token', async () => {
    const res = await post('/passkey/enroll/options', { token: 'bad' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(ENROLL_FAILED);
  });

  it('never echoes internal error details to enrollment callers', async () => {
    deps.passkeys.registrationOptions.mockRejectedValueOnce(
      new Error(
        'State file enroll-tokens.json is corrupt; fix or remove /Volumes/x/enroll-tokens.json',
      ),
    );
    const body = await (
      await post('/passkey/enroll/options', { token: 'tok' })
    ).text();
    expect(body).not.toContain('/Volumes/');
    deps.passkeys.finishRegistration.mockRejectedValueOnce(
      new Error('boom /Volumes/y'),
    );
    const body2 = await (
      await post('/passkey/enroll/verify', { flowId: 'f2', response: {} })
    ).text();
    expect(body2).not.toContain('/Volumes/');
  });

  it('registers with a good token', async () => {
    const opts = await post('/passkey/enroll/options', { token: 'tok' });
    expect((await opts.json()).flowId).toBe('f2');
    const res = await post('/passkey/enroll/verify', {
      flowId: 'f2',
      response: {},
    });
    expect(await res.json()).toEqual({ ok: true, name: 'iPhone' });
  });

  it('reports a failed registration', async () => {
    deps.passkeys.finishRegistration.mockRejectedValueOnce(
      new Error('Passkey registration failed'),
    );
    const res = await post('/passkey/enroll/verify', {
      flowId: 'f2',
      response: {},
    });
    expect(res.status).toBe(400);
  });
});

it('serves the browser bundle', async () => {
  const res = await fetch(`${base}/static/webauthn.js`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('javascript');
});

it('rate limits the passkey endpoints per client', async () => {
  const app = express();
  app.use(
    passkeyRouter({
      ...makeDeps(),
      browserBundlePath: __filename,
      rateLimit: { windowMs: 60_000, limit: 3 },
    }),
  );
  const limited = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const url = `http://127.0.0.1:${(limited.address() as AddressInfo).port}/passkey/login/options`;
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) {
    statuses.push(
      (
        await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"req":"good"}',
        })
      ).status,
    );
  }
  await new Promise<void>((resolve) => limited.close(() => resolve()));
  expect(statuses).toEqual([200, 200, 200, 429]);
});

it('writes an audit line with the client IP for login outcomes', async () => {
  const lines: string[] = [];
  const d = makeDeps();
  d.passkeys.finishAuthentication.mockResolvedValueOnce(false);
  const app = express();
  app.use(
    passkeyRouter({
      ...d,
      browserBundlePath: __filename,
      audit: (l: string) => lines.push(l),
    }),
  );
  const s = await new Promise<Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const u = `http://127.0.0.1:${(s.address() as AddressInfo).port}/passkey/login/verify`;
  const send = (req: string) =>
    fetch(u, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ req, flowId: 'f', response: {} }),
    });
  await send('good');
  await send('good');
  await send('gone');
  await new Promise<void>((resolve) => s.close(() => resolve()));
  expect(lines).toEqual([
    expect.stringMatching(/passkey login failed from 127\.0\.0\.1/),
    expect.stringMatching(/passkey login ok from 127\.0\.0\.1 for Claude <b>/),
    expect.stringMatching(/passkey login on expired request from 127\.0\.0\.1/),
  ]);
});
