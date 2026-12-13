/**
 * http/passkeyRoutes.ts
 * Browser-facing passkey endpoints that sit between /authorize and the
 * OAuth redirect back to Claude, plus one-time enrollment.
 */

import express, { type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { ConnectorOAuthProvider } from './oauthProvider.js';
import { enrollPage, loginPage, messagePage } from './pages.js';
import type { PasskeyService } from './passkeys.js';

export interface PasskeyRouterDeps {
  provider: Pick<
    ConnectorOAuthProvider,
    'getPendingRequest' | 'completeAuthorization'
  >;
  passkeys: Pick<
    PasskeyService,
    | 'authenticationOptions'
    | 'finishAuthentication'
    | 'registrationOptions'
    | 'finishRegistration'
  >;
  /** Absolute path of @simplewebauthn/browser's UMD bundle. */
  browserBundlePath: string;
  /** Per-IP limit for /passkey/* (default 30 requests per minute). */
  rateLimit?: { windowMs: number; limit: number };
  /** Security audit sink for login outcomes (default: no-op). */
  audit?: (line: string) => void;
}

export const ENROLL_FAILED =
  '注册链接无效、已过期或已被使用。请在 Mac 上重新运行 pnpm connector:enroll。';
export const REGISTER_FAILED = 'passkey 注册失败，请重试。';
const EXPIRED = '登录请求已过期或无效。请回到 Claude，重新连接这个连接器。';

const html = (res: Response, status: number, body: string) => {
  res
    .status(status)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    })
    .send(body);
};

const jsonError = (res: Response, status: number, error: string) =>
  res.status(status).set('Cache-Control', 'no-store').json({ error });

const str = (value: unknown): string =>
  typeof value === 'string' ? value : '';

export function passkeyRouter(deps: PasskeyRouterDeps): Router {
  const { provider, passkeys } = deps;
  const audit = deps.audit ?? (() => {});
  const router = express.Router();
  router.use(
    '/passkey',
    rateLimit({
      windowMs: deps.rateLimit?.windowMs ?? 60_000,
      limit: deps.rateLimit?.limit ?? 30,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: '请求太频繁，请稍后再试。' },
    }),
  );
  router.use('/passkey', express.json({ limit: '64kb' }));

  router.get('/static/webauthn.js', (_req, res) => {
    res
      .type('application/javascript')
      .set('Cache-Control', 'public, max-age=86400');
    res.sendFile(deps.browserBundlePath);
  });

  router.get('/passkey/login', (req, res) => {
    const reqId = str(req.query.req);
    const pending = provider.getPendingRequest(reqId);
    if (!pending) {
      html(res, 400, messagePage('无法登录', EXPIRED));
      return;
    }
    html(
      res,
      200,
      loginPage(reqId, pending.clientName, new URL(pending.redirectUri).host),
    );
  });

  router.post('/passkey/login/options', async (req, res) => {
    if (!provider.getPendingRequest(str(req.body?.req))) {
      jsonError(res, 400, EXPIRED);
      return;
    }
    res
      .set('Cache-Control', 'no-store')
      .json(await passkeys.authenticationOptions());
  });

  router.post('/passkey/login/verify', async (req, res) => {
    const reqId = str(req.body?.req);
    const pending = provider.getPendingRequest(reqId);
    if (!pending) {
      audit(`passkey login on expired request from ${req.ip}`);
      jsonError(res, 400, EXPIRED);
      return;
    }
    const ok = await passkeys.finishAuthentication(
      str(req.body?.flowId),
      req.body?.response,
    );
    if (!ok) {
      audit(`passkey login failed from ${req.ip}`);
      jsonError(res, 401, 'passkey 验证失败，请重试。');
      return;
    }
    const redirect = provider.completeAuthorization(reqId);
    audit(
      `passkey login ok from ${req.ip} for ${pending.clientName ?? pending.clientId}`,
    );
    res.set('Cache-Control', 'no-store').json({ redirect });
  });

  router.get('/passkey/enroll', (req, res) => {
    html(res, 200, enrollPage(str(req.query.token)));
  });

  router.post('/passkey/enroll/options', async (req, res) => {
    try {
      res
        .set('Cache-Control', 'no-store')
        .json(await passkeys.registrationOptions(str(req.body?.token)));
    } catch (error) {
      audit(`passkey enrollment refused from ${req.ip}: ${error}`);
      jsonError(res, 400, ENROLL_FAILED);
    }
  });

  router.post('/passkey/enroll/verify', async (req, res) => {
    try {
      const stored = await passkeys.finishRegistration(
        str(req.body?.flowId),
        req.body?.response,
      );
      audit(`passkey enrolled from ${req.ip}: ${stored.name}`);
      res
        .set('Cache-Control', 'no-store')
        .json({ ok: true, name: stored.name });
    } catch (error) {
      audit(`passkey enrollment failed from ${req.ip}: ${error}`);
      jsonError(res, 400, REGISTER_FAILED);
    }
  });

  return router;
}
