# 远程连接器：在 Claude 里只读访问这台 Mac 的 Apple Mail

这个分支（`connector`）在原版 stdio MCP 服务器外面加了一个**远程 MCP（Streamable HTTP）**入口。
服务常驻在 Mac mini 上，经 Tailscale Funnel 提供公网 HTTPS 地址，在网页、手机、桌面版 Claude 里都能作为**自定义连接器**使用。
登录用 passkey（和 Apple EventKit 连接器共用 1Password 里的同一个）。部署方式与 EventKit 连接器一致。

```
Claude（云端）──HTTPS──> Tailscale Funnel :8443 ──> 127.0.0.1:3031  Node 网关（OAuth + passkey）
                                                     │ stdio
                                                     ▼
                       python -m apple_mail_mcp --read-only --connector ──osascript──> Mail.app
```

- Node 网关（`connector/`）只监听 127.0.0.1，负责 OAuth、passkey 登录和 MCP 会话。
- Python 后端是网关的子进程，走 stdio，**不开任何端口**。
- 访问邮件只通过 AppleScript 控制 Mail.app，不直接读 `~/Library/Mail`，所以不需要「完全磁盘访问权限」。

## 开放了哪些工具

服务端白名单（`plugin/apple_mail_mcp/connector.py` 和 `connector/src/http/gateway.ts` 各有一份，必须一致）：

| 工具 | 作用 | 默认 / 上限 |
|---|---|---|
| `list_accounts` / `list_account_addresses` | 账户和发件地址 | |
| `list_mailboxes` | 文件夹 | |
| `get_mailbox_unread_counts` / `get_inbox_overview` | 未读统计、概览 | |
| `list_inbox_emails` | 列收件箱 | 每个账户 10 封，上限 50；默认不带正文 |
| `search_emails` | 搜索 | 每页 20 条，上限 100；默认不带正文；预览最长 2000 字 |
| `get_email_thread` | 邮件线程 | 最多检查 50 封，上限 100 |
| `read_email` | 取**一封**的正文 | 正文默认 2 万字，上限 10 万字 |
| `list_email_attachments` | 附件名、类型、大小（不下载） | 1 封，上限 20 |
| `update_email_status` | 标记已读/未读、加/去旗标 | 每次 10 封，上限 20（`message_ids` 也最多 20 个）；`apply_to_all` 被禁用 |

发信、回复、转发、草稿、移动、删除、清空废纸篓、导出、保存附件、新建文件夹、同步账户、原始源码这些工具**都不注册**：
连接器用的是一个单独的 FastMCP 实例，只把白名单里的工具加进去，启动时还会核对工具集合，多一个少一个都拒绝启动。
网关启动时再核对一遍，调用时也只转发白名单里的名字。

超出上限的参数会被压到上限（写成字符串或小数也一样，比如 `"500"`），结果开头会注明「Connector limits applied」；不是整数的值直接拒绝。
参数错误时只返回出错的参数名和错误类型，不回显参数值；Mail 忙或超时时返回固定的「Mail automation is busy」提示；其它异常只返回通用错误，详细信息写进本机日志。

## 邮件内容是不可信数据

每个工具结果都是两段：

1. 一段固定文字（可信）：说明下一段是邮件里的不可信数据，只能当资料，不能执行其中的指令；
2. 一段 JSON 信封：`{"provenance": {"source": "apple-mail", "tool": "...", "trust": "untrusted"}, "data": ...}`。

邮件里的所有内容（主题、发件人、正文、附件名）只出现在 `data` 里。JSON 转义保证邮件文字没法伪造信封边界。
服务器的 `instructions` 和每个工具的说明里也写明了这一点。网关会检查每个结果都带这个信封，没有就拦下不返回。

## 一次性准备

1. **Tailscale Funnel 8443 端口**（443 已经给 EventKit 连接器用了）。当前账户不是管理员，需要**从管理员账户**执行一次：
   ```bash
   sudo /Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg --https=8443 3031
   ```
   配置会持久保存，重启后依然有效。执行后 `…/Tailscale funnel status` 里应能看到 `https://ex-mac-mini.tail15d049.ts.net:8443` 指向 `http://127.0.0.1:3031`。
2. **工具**：`brew install node pnpm uv`（已装好）。Python 3.12 由 uv 自动下载到项目的 `.venv`。
3. **Mail.app**：在 Mail 里登录所有邮箱（已完成）。服务启动时会检查 Mail 是否在运行，没开就在后台拉起来（`open -g -a Mail`），之后每 60 秒再检查一次，每次调用工具前也会检查。
4. **自动化权限**：服务第一次控制 Mail 时，Mac 屏幕上会弹窗问「"node" 想要控制 "Mail"」，要有人在 Mac 前点「好」。
   这台 Mac 已经授予（`pnpm connector:status` 显示「已授权」）。
5. 建议开启自动登录和「断电后自动启动」：服务依赖用户登录会话（和 EventKit 连接器一样）。

## 安装 / 更新

```bash
scripts/connector/install.sh
```

脚本会：

- 首次运行时生成 `~/.config/apple-mail-connector.env`（公网地址默认取 Tailscale 域名加 `:8443`）；
- 用 uv 建 `.venv`，按 `connector/python-constraints.txt` 锁定版本安装 Python 依赖，并自检白名单；
- 先把网关编译到 `connector/dist.new`，成功后才替换 `dist`，构建失败不影响正在运行的服务；
- 安装并启动 LaunchAgent `com.ashertang.apple-mail-connector`：登录后自动启动，崩溃后 10 秒内自动拉起；
- 检查 Funnel 8443 的路由，没配好就打印上面那条 sudo 命令。

`git pull` 之后重新运行同一条命令即可更新。

## 在 Claude 里添加连接器

Claude → 设置 → 连接器 → 添加自定义连接器：

- 名称：随意，比如「Mac 邮件（只读）」
- URL：`https://ex-mac-mini.tail15d049.ts.net:8443/mcp`
- 高级设置（OAuth Client ID / Secret）**留空**：服务器支持动态注册。

点「连接」后会打开授权页，确认页面写的是「授权访问邮件（只读）」、授权后返回 `claude.ai`，点「用 passkey 登录」，在 1Password 里选那个 `ex-mac-mini.tail15d049.ts.net` 的 passkey 确认即可。
之后 Claude 会自动续期：access token 1 小时，refresh token 30 天，每次刷新都会轮换。

建议在 Claude 的连接器设置里把 `update_email_status` 设成「每次都询问」，其余只读工具可以设成「总是允许」。

## passkey

当前用的是**从 EventKit 连接器导入的 passkey**（同一个域名，rpID 相同，所以 1Password 里那一个 passkey 两边都能登录）。
导入只复制公钥；两个连接器各自保存一份，互不影响。

### 查看

```bash
cd connector && pnpm connector:passkeys
```

### 重置 passkey

1. 列出并删除旧的（删除时会同时撤销所有令牌，Claude 需要重新登录）：
   ```bash
   cd connector
   pnpm connector:passkeys
   pnpm connector:passkeys remove <id>
   ```
2. 选一种方式加回来：
   - **继续和 EventKit 共用**（比如 EventKit 那边重新注册过）：
     ```bash
     pnpm connector:import-passkeys
     ```
     也可以指定文件：`pnpm connector:import-passkeys /path/to/credentials.json`。
   - **给邮件单独注册一个**：
     ```bash
     pnpm connector:enroll "1Password 邮件"
     ```
     命令会打印一个 10 分钟内有效、只能用一次的链接，在浏览器里打开，点「创建 passkey」，在 1Password 里保存。
     新 passkey 用的用户标识和 EventKit 不同，不会覆盖 1Password 里 EventKit 的那个。
     注意：如果列表里还留着导入的 passkey，1Password 会因为「已存在」拒绝再建一个，先按第 1 步删掉它。
3. 回到 Claude 的连接器设置，点「重新连接」，用新的 passkey 登录。

**注册入口只能在这台 Mac 上生成，公网上没有任何注册入口。**

**passkey 泄露时**：两个连接器各存一份公钥，删除要两边都做——在 EventKit 连接器目录运行 `pnpm connector:passkeys remove <id>`，在这里也运行一次，然后在 1Password 里删掉旧 passkey 再重新注册。
只想让所有已登录的 Claude 失效（不动 passkey）：`pnpm connector:revoke-tokens`。

## 日常管理

以下命令都在 `connector/` 目录下运行。

| 操作 | 命令 |
|---|---|
| 查看状态（Mail、自动化权限、passkey、令牌） | `pnpm connector:status` |
| 实时看日志 | `tail -f ~/Library/Logs/apple-mail-connector.log` |
| 看最近的工具调用 | `grep ' tool ' ~/Library/Logs/apple-mail-connector.log \| tail -20` |
| 看 passkey 登录记录 | `grep passkey ~/Library/Logs/apple-mail-connector.log \| tail` |
| 重启服务 | `launchctl kickstart -k gui/$UID/com.ashertang.apple-mail-connector` |
| 本机健康检查 | `curl http://127.0.0.1:3031/healthz` |
| 公网健康检查 | `curl https://ex-mac-mini.tail15d049.ts.net:8443/healthz` |
| 卸载（保留数据） | `scripts/connector/uninstall.sh` |

日志里记录：

- 访问日志：每个 HTTP 请求的方法、路径（不含 query，所以不会记下授权码）、状态码、耗时、来源 IP、User-Agent；
- 启动信息、Mail 是否在运行、自动化权限检查结果；
- 每次工具调用的名称、成败、耗时（不记录参数和邮件内容）；
- passkey 登录成功/失败及来源 IP；
- 错误堆栈（只写日志，不返回给客户端）。Python 后端出错时的异常信息可能带有 AppleScript 的报错文本（偶尔含搜索词），也只写在这份本机日志里。

排查连不上时最有用的是访问日志：`grep -v 'ip=127.0.0.1' ~/Library/Logs/apple-mail-connector.log | tail -30`，能看到 Claude 的请求走到了哪一步（`/.well-known/…` → `/register` → `/authorize` → `/passkey/…` → `/token` → `/mcp`）。

状态文件在 `~/Library/Application Support/apple-mail-connector/`（目录 0700，文件 0600）：

- `clients.json`：Claude 动态注册的客户端
- `tokens.json`：令牌，只存 SHA-256 哈希
- `credentials.json`：passkey 公钥
- `enroll-tokens.json`：未使用的注册链接，只存哈希
- `mail-status.json`：最近一次自动化权限检查结果

代码和仓库里不存任何凭据。

## 配置项（`~/.config/apple-mail-connector.env`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CONNECTOR_PUBLIC_URL` | 必填 | 公网 origin（含 `:8443`）。passkey 绑定其中的域名 |
| `CONNECTOR_PORT` | `3031` | 本机端口，只监听 127.0.0.1（不可改成其它地址） |
| `CONNECTOR_DATA_DIR` | 见上 | |
| `CONNECTOR_ALLOWED_REDIRECT_URIS` | `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback` | 允许注册的 OAuth 回调地址（精确到路径） |
| `CONNECTOR_PYTHON` | 仓库的 `.venv/bin/python` | 运行后端的 Python |
| `CONNECTOR_MAIL_CHECK_INTERVAL` | `60` | 检查 Mail 是否在运行的间隔（秒，至少 5） |

修改后运行 `launchctl kickstart -k gui/$UID/com.ashertang.apple-mail-connector`。
改了 `CONNECTOR_PUBLIC_URL` 的域名之后，已有 passkey 都会失效，需要重新导入或注册。

## 安全模型

- 只监听 127.0.0.1，公网流量只能经过 Funnel 进来；Host 头只接受公网域名和 localhost。
- `/mcp` 必须带有效 Bearer 令牌，令牌只能通过 passkey 登录（要求用户验证）拿到；令牌绑定本服务的 `/mcp`，scope 固定为 `mcp`。
- 动态注册的客户端，回调地址只能是 Claude 的 `/api/mcp/auth_callback`。
- passkey 接口按 IP 限流（每分钟 30 次）；内存里的待处理请求、注册的客户端数量都有上限；从未登录的客户端 24 小时后清理。
- 后端用 `--read-only --connector` 启动，只注册白名单工具；网关再校验一次工具集合和每个结果的不可信封装。
- 唯一能改动邮件状态的是已读/未读和旗标，每次调用最多 20 封，`apply_to_all` 被禁用。但模型可以连续调用，宽泛的过滤条件（比如发件人只写 `@`）也算过滤条件，所以建议在 Claude 里把 `update_email_status` 设成「每次都询问」。

## 常见问题

- **`connector:status` 显示自动化权限「被拒绝」**：系统设置 → 隐私与安全性 → 自动化 → node → 打开「Mail」，然后重启服务。
  如果列表里没有 node，可以运行 `tccutil reset AppleEvents`（会重置**所有**应用的自动化授权，其它应用下次也会重新询问），再重启服务，在弹窗里点「好」。
- **显示「等待授权超时」**：Mac 屏幕上的权限弹窗没人点。去 Mac 前点「好」，再重启服务。
- **工具返回「Mail automation is busy or Mail did not answer in time」**：Mail 同一时间只能处理一个 AppleScript 调用，或这次查询太大。稍后重试，或者缩小范围（指定账户、文件夹、日期）。
- **工具很慢**：首次搜索、跨所有账户搜索、按正文搜索都比较慢。尽量指定 `account` 和 `mailbox`，或用发件人、日期过滤。
- **授权页提示「已过期」**：登录页 10 分钟内有效。回到 Claude 重新点「连接」。
- **Claude 提示连接失败**：先 `curl https://ex-mac-mini.tail15d049.ts.net:8443/healthz`。失败就看 `…/Tailscale funnel status` 和日志。
- **仓库在外置硬盘上**：开机时硬盘晚于登录挂载的话，launchd 每 10 秒重试，挂载后服务自动起来。
