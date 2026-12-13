/**
 * http/pages.ts
 * Minimal HTML for the passkey login / enrollment flows (Chinese copy).
 */

export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** JSON safe to embed inside a <script> element. */
const scriptJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, '\\u003c');

const STYLE = `
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { max-width: 360px; padding: 32px; text-align: center; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { color: GrayText; line-height: 1.5; margin: 0 0 24px; }
  button { font: inherit; font-size: 16px; padding: 12px 24px; border-radius: 10px; border: 0; background: #0a84ff; color: white; cursor: pointer; width: 100%; }
  button:disabled { opacity: .5; cursor: default; }
  #status { margin-top: 16px; min-height: 1.5em; color: GrayText; }
  #status.error { color: #ff453a; }
`;

function layout(title: string, body: string, script?: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
${script ? `<script src="/static/webauthn.js"></script>\n<script>${script}</script>` : ''}
</body>
</html>`;
}

// Shared client logic: fetch options, run the WebAuthn ceremony, post result.
const ceremonyScript = (config: {
  optionsUrl: string;
  verifyUrl: string;
  payload: Record<string, string>;
  mode: 'login' | 'enroll';
}) => `
const cfg = ${scriptJson(config)};
const button = document.getElementById('go');
const status = document.getElementById('status');
const show = (text, isError) => { status.textContent = text; status.className = isError ? 'error' : ''; };
async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('请求失败 (' + res.status + ')'));
  return data;
}
button.addEventListener('click', async () => {
  button.disabled = true;
  show('等待 passkey…');
  try {
    const { options, flowId } = await postJson(cfg.optionsUrl, cfg.payload);
    const response = cfg.mode === 'login'
      ? await SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: options })
      : await SimpleWebAuthnBrowser.startRegistration({ optionsJSON: options });
    const result = await postJson(cfg.verifyUrl, { ...cfg.payload, flowId, response });
    if (cfg.mode === 'login') {
      show('已验证，正在返回 Claude…');
      window.location.assign(result.redirect);
    } else {
      show('已保存 passkey「' + result.name + '」。现在可以关闭此页面。');
    }
  } catch (err) {
    show((err && err.message) || String(err), true);
    button.disabled = false;
  }
});
`;

export function loginPage(
  reqId: string,
  clientName: string | undefined,
  returnHost: string,
): string {
  const who = clientName ? escapeHtml(clientName) : '一个应用';
  return layout(
    '登录 Apple Mail Connector',
    `<h1>授权访问邮件（只读）</h1>
<p>${who} 请求读取这台 Mac 上 Apple Mail 里的邮件，并可以标记已读/未读和旗标（不能发信、移动或删除）。用你的 passkey 确认是你本人。</p>
<p>授权后将返回 <strong>${escapeHtml(returnHost)}</strong>。如果这不是你刚刚在 Claude 里发起的连接，请关闭此页面。</p>
<button id="go" type="button">用 passkey 登录</button>
<div id="status" role="status"></div>`,
    ceremonyScript({
      optionsUrl: '/passkey/login/options',
      verifyUrl: '/passkey/login/verify',
      payload: { req: reqId },
      mode: 'login',
    }),
  );
}

export function enrollPage(token: string): string {
  return layout(
    '注册 passkey',
    `<h1>注册新的 passkey</h1>
<p>为 Apple Mail Connector 创建 passkey。建议在 1Password 弹窗里选择保存。此链接只能使用一次。</p>
<button id="go" type="button">创建 passkey</button>
<div id="status" role="status"></div>`,
    ceremonyScript({
      optionsUrl: '/passkey/enroll/options',
      verifyUrl: '/passkey/enroll/verify',
      payload: { token },
      mode: 'enroll',
    }),
  );
}

export function messagePage(title: string, message: string): string {
  return layout(
    title,
    `<h1>${escapeHtml(title)}</h1>\n<p>${escapeHtml(message)}</p>`,
  );
}
