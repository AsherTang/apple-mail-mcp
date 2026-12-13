#!/usr/bin/env node
/**
 * http/admin.ts
 * Local-only management for the connector. Writes the same state files the
 * server reads, so it works while the LaunchAgent is running.
 *
 *   status                   Mail.app, automation permission, passkeys, tokens
 *   import-passkeys [file]   copy passkeys from another connector on this host
 *                            (default: the Apple EventKit connector's)
 *   enroll [name]            print a one-time passkey enrollment link (10 min)
 *   passkeys                 list enrolled passkeys
 *   passkeys remove <id>     delete a passkey
 *   revoke-tokens            drop every OAuth token (forces re-login)
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { loadEnvFile } from './env.js';
import { MailApp } from './mailApp.js';
import { ConnectorOAuthProvider } from './oauthProvider.js';
import { ENROLL_TTL_MS, PasskeyService, type WebAuthnLib } from './passkeys.js';

const EVENTKIT_CREDENTIALS = join(
  homedir(),
  'Library',
  'Application Support',
  'apple-events-connector',
  'credentials.json',
);

loadEnvFile();
const config = loadConfig(process.env);
// The admin CLI never runs a WebAuthn ceremony.
const passkeys = new PasskeyService({
  dataDir: config.dataDir,
  rpId: config.publicUrl.hostname,
  origin: config.publicUrl.origin,
  lib: {} as WebAuthnLib,
});

const [command, ...args] = process.argv.slice(2);
const out = (line = '') => process.stdout.write(`${line}\n`);

switch (command) {
  case 'status': {
    const mail = new MailApp({ dataDir: config.dataDir, log: () => {} });
    const status = mail.readStatus();
    const automation: Record<string, string> = {
      granted: '已授权',
      denied: '被拒绝 → 系统设置 → 隐私与安全性 → 自动化 → node → 打开 Mail',
      timeout: '等待授权超时（Mac 屏幕上的权限弹窗没人点）',
      'mail-not-running': 'Mail 未运行，未能检查',
      error: '检查出错',
    };
    out(`公网地址:   ${new URL('/mcp', config.publicUrl).href}`);
    out(`Mail.app:   ${(await mail.isRunning()) ? '运行中' : '未运行'}`);
    out(
      `自动化权限: ${status ? `${automation[status.automation] ?? status.automation}${status.accounts !== undefined ? `（${status.accounts} 个账户）` : ''}，检查于 ${status.checkedAt}${status.detail ? `\n            ${status.detail}` : ''}` : '尚未检查（服务启动后自动检查）'}`,
    );
    out(`passkey:    ${passkeys.list().length} 个`);
    out(
      `已登录令牌: ${new ConnectorOAuthProvider({
        dataDir: config.dataDir,
        allowedRedirectUris: config.allowedRedirectUris,
        resourceUrl: new URL('/mcp', config.publicUrl),
      }).tokenCount()} 个`,
    );
    break;
  }
  case 'import-passkeys': {
    const file = args[0] || EVENTKIT_CREDENTIALS;
    let source: unknown;
    try {
      source = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      out(
        `读不了 ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
      break;
    }
    let added: number;
    try {
      added = passkeys.importPasskeys(source);
    } catch (error) {
      out(
        `${file} 不是有效的 passkey 列表：${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
      break;
    }
    out(
      `从 ${file} 导入了 ${added} 个 passkey（已有的跳过）。现在共有 ${passkeys.list().length} 个。`,
    );
    break;
  }
  case 'enroll': {
    const name =
      args.join(' ').trim() ||
      `passkey ${new Date().toISOString().slice(0, 10)}`;
    const token = passkeys.createEnrollmentToken(name);
    const url = new URL('/passkey/enroll', config.publicUrl);
    url.searchParams.set('token', token);
    out(
      `在浏览器里打开下面的链接注册 passkey「${name}」（${ENROLL_TTL_MS / 60000} 分钟内有效，只能用一次）：`,
    );
    out();
    out(url.href);
    break;
  }
  case 'passkeys': {
    if (args[0] === 'remove' && args[1]) {
      if (!passkeys.remove(args[1])) {
        out(`没有找到 ${args[1]}`);
        break;
      }
      // Tokens issued with the removed passkey would otherwise live on.
      const revoked = new ConnectorOAuthProvider({
        dataDir: config.dataDir,
        allowedRedirectUris: config.allowedRedirectUris,
        resourceUrl: new URL('/mcp', config.publicUrl),
      }).revokeAllTokens();
      out(
        `已删除 ${args[1]}，并撤销了 ${revoked} 个令牌（Claude 需要用剩下的 passkey 重新登录）。`,
      );
      break;
    }
    const all = passkeys.list();
    if (all.length === 0)
      out(
        '还没有 passkey。运行 pnpm connector:import-passkeys 导入 EventKit 连接器的，或 pnpm connector:enroll 注册新的。',
      );
    for (const p of all) {
      out(
        `${p.id}\t${p.name}\t创建 ${p.createdAt}\t最近使用 ${p.lastUsedAt ?? '从未'}`,
      );
    }
    break;
  }
  case 'revoke-tokens': {
    const provider = new ConnectorOAuthProvider({
      dataDir: config.dataDir,
      allowedRedirectUris: config.allowedRedirectUris,
      resourceUrl: new URL('/mcp', config.publicUrl),
    });
    out(
      `已撤销 ${provider.revokeAllTokens()} 个令牌。Claude 下次调用时需要重新用 passkey 登录。`,
    );
    break;
  }
  default:
    out(
      '用法: admin.js status | import-passkeys [文件] | enroll [名称] | passkeys [remove <id>] | revoke-tokens',
    );
    process.exitCode = command ? 1 : 0;
}
