# Codex（ChatGPT 订阅 / Codex CLI）渠道协议与接入规格

- 分析对象：`@openai/codex` 0.169.0（本机 `codex-cli 0.169.0`，原生二进制 `vendor/x86_64-unknown-linux-musl/bin/codex`，Rust）
- 对照源码：`openai/codex` tag `rust-v0.169.0`（commit `d32063f96c2d`，2026-11-12），sparse checkout 于 `/tmp/codex-analysis/src/codex/codex-rs`
- 二进制字符串：`/tmp/codex-analysis/strings/codex.txt`
- 安全说明：未读取任何 token / cookie 值；`/root/.codex/` 下不存在 `auth.json`（本机未登录），只读取了 sqlite 表结构和 `installation_id` 的长度（36）。没有发起任何模型请求，也没有发起刷新请求。
- 版本漂移：npm `dist-tags.latest` 已是 **0.178.0**。本文以 0.169.0 源码为准，实现前需用 0.178.0 复核下文标「待验证」的条目。

---

## 1. 端点总览

| 用途 | 方法 | URL |
|---|---|---|
| 推理（HTTP SSE） | POST | `https://chatgpt.com/backend-api/codex/responses` |
| 推理（WebSocket，官方默认优先） | WS | `wss://chatgpt.com/backend-api/codex/responses`（握手头 `OpenAI-Beta: responses_websockets=2026-02-06`） |
| 模型列表 | GET | `https://chatgpt.com/backend-api/codex/models?client_version=0.169.0`（支持 `ETag`） |
| 额度查询 | GET | `https://chatgpt.com/backend-api/wham/usage` |
| 账号检查 / 个人资料 | GET | `.../backend-api/wham/accounts/check`、`.../backend-api/wham/profiles/me` |
| OAuth 授权 | GET（浏览器） | `https://auth.openai.com/oauth/authorize` |
| OAuth token / 刷新 | POST | `https://auth.openai.com/oauth/token` |
| OAuth 撤销 | POST | `https://auth.openai.com/oauth/revoke` |

依据：
- `model-provider-info/src/lib.rs:87`，`CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"`
- `create_openai_provider` 中 `wire_api: Responses`、`requires_openai_auth: true`、`supports_websockets: true`
- `codex-api/src/endpoint/models.rs` 中 `path() = "models"`，并追加 `client_version=` 查询参数
- `backend-client/src/client.rs` 中 `PathStyle::ChatGptApi` 对应 `/wham/...`
- FedRAMP 账号使用 `https://gov.chatgpt.com/backend-api/`，并附加 `X-OpenAI-Fedramp: true`，本渠道不考虑

**传输选择**：官方 OpenAI provider 声明 `supports_websockets: true`，会优先走 WebSocket；握手失败或会话被禁用时回退到 HTTP SSE（`responses_websocket_enabled()` 结合 `disable_websockets` 判断）。zyapi 建议只实现 HTTP SSE。它是官方合法的回退路径，但流量形态和默认路径不同，见第 8 节风险。

---

## 2. 推理请求（HTTP SSE）

### 2.1 请求体（`codex-api/src/common.rs` `ResponsesApiRequest`，字段按声明顺序序列化）

```jsonc
{
  "model": "gpt-5.5",                 // 必填，路由字段放在最前
  "stream": true,                      // 官方固定 true
  "service_tier": "...",               // 可选，仅当模型目录声明支持
  "input": [ /* ResponseItem[] */ ],   // 见下
  "tools": [ ... ],                    // 可选（responses_lite 模型改用 input 前缀 AdditionalTools）
  "tool_choice": "auto",               // 官方固定 "auto"
  "parallel_tool_calls": true,
  "reasoning": { "effort": "medium", "summary": "auto" },   // 官方总是发送 reasoning 对象
  "store": false,                      // 官方固定 false（ChatGPT 后端要求）
  "stream_options": { ... },           // 可选，并发推理摘要特性
  "include": ["reasoning.encrypted_content"],  // 固定；开启 output replay 时追加 "output.encrypted_content"
  "prompt_cache_key": "<session-id>",  // 默认等于会话 ID
  "prompt_cache_options": { "ttl": ... },       // 可选
  "text": { "verbosity": "low|medium|high", "format": {...} },  // 可选
  "client_metadata": {                 // 官方总是发送
    "x-codex-installation-id": "<uuid>",
    "session_id": "<uuid>",
    "thread_id": "<uuid>",
    "x-codex-window-id": "<str>",
    "turn_id": "<str>",               // 可选
    "x-codex-turn-metadata": "<json>"  // 可选
  }
}
```

要点（`core/src/client.rs:1195-1320`）：
- **0.169.0 不再发送顶层 `instructions`。** base instructions 被包装为 `role: "developer"` 的 message item（`BaseInstructionsFragment`，内容为 `input_text`，无包裹标记），拼在 `input[0]`，item id 为 `msg_<uuid v5>`。
- 未出现的字段：`instructions`、`max_output_tokens`、`temperature`、`top_p`、`previous_response_id`（HTTP 路径）、`metadata`、`user`。zyapi 发往 ChatGPT 后端时应删除这些字段，或改写为等价形式（`instructions` → developer 消息）。后端是否拒绝它们见「待验证」。
- `store:false` 时不能依赖 `previous_response_id`。多轮对话靠完整 `input`，加上 `reasoning.encrypted_content` 回放。
- 非 OpenAI provider 才会清理 `encrypted_content`。ChatGPT 后端会保留并回放加密推理内容。

### 2.2 请求头（HTTP 路径完整集合）

| Header | 值 / 格式 | 来源 |
|---|---|---|
| `Authorization` | `Bearer <tokens.access_token>` | `BearerAuthProvider` |
| `chatgpt-account-id` | `<account_id>`（小写写法） | `http-client/src/openai_headers.rs:3` |
| `originator` | `codex_cli_rs` | `DEFAULT_ORIGINATOR`，由默认 client 的 `default_headers()` 注入 |
| `User-Agent` | `codex_cli_rs/0.169.0 (<os_type> <os_version>; <arch>) <terminal_token>` | `get_codex_user_agent()` |
| `Accept` | `text/event-stream` | `endpoint/responses.rs:144` |
| `Content-Type` | `application/json`（可能叠加请求压缩，见「待验证」） | |
| `session-id` | 会话 UUID（**连字符写法**） | `requests/headers.rs` `build_session_headers` |
| `thread-id` | 线程 UUID | 同上 |
| `x-client-request-id` | 等于 thread-id | `endpoint/responses.rs:88` |
| `x-codex-window-id` | 上下文窗口 ID | `responses_metadata.rs` `compatibility_headers` |
| `x-codex-turn-metadata` | ASCII JSON（不含工具清单） | 同上，可选 |
| `x-codex-beta-features` | 逗号分隔特性键 | 可选，为空则不发送 |
| `x-codex-turn-state` | 回填本轮首个响应返回的同名头（粘性路由） | 可选 |
| `x-openai-subagent` | `review` / `compact` / `memory_consolidation` / `collab_spawn` | 仅子代理请求 |
| `x-openai-internal-codex-residency` | 驻留要求 | 仅托管配置 |

已过时、不应再发送的旧写法：`session_id`、`conversation_id` 请求头（下划线写法，在 0.169 中只作为 client_metadata 的键），以及 `OpenAI-Beta: responses=experimental`。`OpenAI-Beta` 只在 WebSocket 握手时发送。`version` 头在 0.169 源码中没有出现。

**User-Agent 拼法**（`login/src/auth/default_client.rs` + `terminal-detection/src/lib.rs`）：
- `os_type` / `os_version` / `arch` 来自 `os_info` crate，例如 `Mac OS 15.5.0; arm64`、`Windows 10.0.26100; x86_64`、`Ubuntu 24.4.0; x86_64`。具体 Display 格式待验证。
- `terminal_token` 的取值顺序：有 `TERM_PROGRAM` 时用 `TERM_PROGRAM/TERM_PROGRAM_VERSION`（没有版本就只用程序名；tmux 例外）；否则用 `TERM` 的值；否则按探测到的终端名 + 版本，例如 `iTerm.app/3.5.x`、`Apple_Terminal/455`、`WarpTerminal/…`、`Ghostty/…`、`WezTerm/…`、`vscode/…`。
- 可选后缀为 ` (<suffix>)`，仅 MCP 模式使用。非法字符替换为 `_`。
- 示例：`codex_cli_rs/0.169.0 (Mac OS 15.5.0; arm64) iTerm.app/3.5.14`

### 2.3 SSE 事件

标准 Responses 事件。zyapi 的 `parseOpenAiResponsesSseStream` 已覆盖以下事件：`response.output_text.delta`、`response.reasoning_summary_text.delta`、`response.reasoning_text.delta`、`response.function_call_arguments.delta/done`、`response.custom_tool_call_input.delta/done`、`response.output_item.added/done`、`response.refusal.delta`、`response.completed`、`response.failed`、`response.incomplete`，以及 item 类型 `message`、`reasoning`、`function_call`、`custom_tool_call`、`compaction`、`context_compaction`、`refusal`。另外，响应头 `openai-model` / `x-openai-model` 会给出实际路由到的模型。

---

## 3. OAuth 与凭据

### 3.1 固定参数

| 项 | 值 |
|---|---|
| issuer | `https://auth.openai.com`（`server.rs:78`） |
| client_id | `app_EMoamEEZ73f0CkXaXp7hrann`（`manager.rs:1895`；环境变量 `CODEX_APP_SERVER_LOGIN_CLIENT_ID` 可覆盖） |
| scope | `openid profile email offline_access api.connectors.read api.connectors.invoke` |
| redirect_uri | `http://127.0.0.1:1455/auth/callback`（端口占用时改用备用端口） |
| PKCE | S256（`code_challenge` + `code_challenge_method=S256`） |
| authorize 额外参数 | `id_token_add_organizations=true`、`codex_cli_simplified_flow=true`、`originator=codex_cli_rs`；可选 `allowed_workspace_id`、`current_workspace_id`、`login_hint`、`connection` |
| 其他登录方式 | 设备码（`device_code_auth.rs`）、API Key、Personal Access Token |

### 3.2 授权码换 token

`POST https://auth.openai.com/oauth/token`，参数为 `grant_type=authorization_code`、`code`、`redirect_uri`、`client_id`、`code_verifier`（公有客户端，无 secret）。返回 `id_token`、`access_token`、`refresh_token`。

### 3.3 刷新（zyapi 需要实现的部分）

```
POST https://auth.openai.com/oauth/token
Content-Type: application/json          // TokenEncoding::Json
User-Agent / originator: 同 2.2         // 走默认 client

{"grant_type":"refresh_token","client_id":"app_EMoamEEZ73f0CkXaXp7hrann",
 "refresh_token":"<rt>","refresh_reason":"scheduled|unauthorized_recovery|forced|..."}
```
- 不带 `scope` 和 `resource`，超时 45 秒。
- 响应 `{ id_token?, access_token?, refresh_token? }`，三个字段都可选。**refresh_token 会轮换**，返回新值就必须持久化，没返回则保留旧值。
- 永久失败的判定：HTTP 401；`400 invalid_grant`；错误码 `refresh_token_expired`、`refresh_token_reused`、`refresh_token_invalidated`。其余错误按暂时失败处理。
- 触发时机（`manager.rs:232/233/3667`）：access_token 的 `exp` 距现在 ≤ 5 分钟时主动刷新；否则当 `last_refresh` 早于 8 天前时定期刷新（scheduled）；推理返回 401 时恢复性刷新一次（unauthorized_recovery）。`shouldProactivelyRefreshAccount('codex')` 与 `ensureReadyForChat()` 均已实现 5 分钟 + 8 天（`lastRefresh`）双规则，并支持从 access JWT `exp` 推导过期时间。
- `refresh_reason` 的取值在二进制中可见 `scheduled`、`unauthorized_recovery`、`forced`。主动刷新对应的字符串待验证。

### 3.4 auth.json 结构（`login/src/auth/storage.rs` `AuthDotJson`）

```jsonc
{
  "auth_mode": "chatgpt",            // 可选，枚举 AuthMode（取值待验证）
  "OPENAI_API_KEY": null,           // ChatGPT 模式下通常为 null
  "tokens": {
    "id_token": "<JWT>",             // 序列化为原始 JWT 字符串
    "access_token": "<JWT>",
    "refresh_token": "<opaque>",
    "account_id": "<str|null>",
    "oauth_provenance": { ... },    // 可选
    "login_owner_id": "<str>"       // 可选
  },
  "last_refresh": "<RFC3339 UTC>",  // chrono DateTime<Utc>
  "agent_identity": {...}, "personal_access_token": "...", "bedrock_api_key": {...}  // 均可选
}
```

### 3.5 JWT claim

- `id_token.payload["https://api.openai.com/auth"]` 包含 `chatgpt_plan_type`（free / plus / pro / business / enterprise / edu…）、`chatgpt_user_id`、`user_id`、`chatgpt_account_id`、`chatgpt_account_is_fedramp`。
- `id_token.payload["https://api.openai.com/profile"]` 包含 `email` 等。
- access_token 的 `["https://api.openai.com/auth"]` 包含 `chatgpt_account_id`、`chatgpt_account_user_id`。
- **account_id 的取值顺序**：`tokens.account_id` → id_token 的 `auth.chatgpt_account_id` → access_token 的同名 claim。
- 过期判断：access_token 的标准 `exp` 字段（秒），`parse_jwt_expiration`。

### 3.6 本地状态（只记录字段名，不读值）

- `/root/.codex/installation_id`：UUID 字符串（36 字符），用作 `client_metadata["x-codex-installation-id"]`。
- `state_5.sqlite`：
  - `threads(id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, tokens_used, has_user_event, …)`，其中 `id` 即 thread-id
  - `remote_control_enrollments(websocket_url, account_id, app_server_client_name, server_id, environment_id, server_name, …)`
  - `thread_spawn_edges`、`projects`、`thread_attachments` 等
- `logs_2.sqlite`：`logs(ts, level, target, thread_id, process_uuid, …)`。
- 结论：设备级标识只有 installation_id。会话级标识是 session-id / thread-id / window-id，每个会话本地生成 UUID。

---

## 4. 模型与 reasoning

- 模型列表从服务端拉取：`GET {base}/models?client_version=<ver>`，带账号认证头，支持 ETag 缓存。条目包含 `slug`、`visibility`（list / hide）、`minimal_client_version`、`supported_in_api`、`default_reasoning_level`、支持的 effort 列表、`use_responses_lite`、`support_verbosity`、`service_tiers` 等。`client_version` 低于 `minimal_client_version` 的模型会被隐藏。
- 二进制内嵌的兜底目录（slug）：`gpt-5.5`、`gpt-5.6-luna`、`gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-6-astra`、`gpt-6-luna`、`gpt-6-sol`、`gpt-6.1-sol`、`gpt-6.1-terra`、`gpt-daybreak-blue-latest`、`gpt-daybreak-red-latest`、`codex-auto-review`（内部审查用，不对外）。
- effort 取值：`low`、`medium`、`high`、`xhigh`、`max`、`ultra`（各模型支持的子集不同）。默认值为 `low` 或 `medium`。内嵌目录中未出现 `minimal` / `none`。
- `reasoning.summary`：`auto` / `concise` / `detailed` / 省略。

---

## 5. 限流、额度与错误

### 5.1 响应头（`codex-api/src/rate_limits.rs`）

- 主窗口：`x-codex-primary-used-percent`（浮点）、`x-codex-primary-window-minutes`、`x-codex-primary-reset-at`（unix 秒）
- 次窗口：`x-codex-secondary-primary-used-percent` / `-window-minutes` / `-reset-at`
- 按限额分组：`x-codex-<limit>-primary-used-percent` 加 `x-codex-<limit>-limit-name`（例如 `bengalfox`）；`x-codex-active-limit` 表示当前生效的分组
- Credits：`x-codex-credits-has-credits`、`x-codex-credits-unlimited`、`x-codex-credits-balance`
- 其他：`x-codex-promo-message`、`x-codex-rate-limit-reached-type`（`workspace_owner_usage_limit_reached` / `workspace_member_usage_limit_reached` / `workspace_member_credits_depleted` …）、`x-codex-turn-state`、`x-request-id` / `x-openai-request-id` / `cf-ray`、`x-openai-authorization-error`

### 5.2 错误语义（`codex-api/src/api_bridge.rs`）

| 状态 | 识别字段 | 含义 / zyapi 归类建议 |
|---|---|---|
| 401 | — | token 失效：刷新一次后重试 → `token_expired` |
| 429 | `error.type = usage_limit_reached`，附 `plan_type`、`resets_at`（秒）、`limit_window_minutes` | 订阅额度耗尽 → `quota_limited`，冷却到 `resets_at` |
| 429 | `usage_not_included` | 当前套餐不含 Codex → 永久禁用账号 |
| 429 | `insufficient_quota` / `credit_balance_exhausted` / `organization_spend_limit_exceeded` | 额度不足 → `quota_limited` |
| 503 | `code = server_is_overloaded` / `policy_capacity_unavailable` / `slow_down` | 上游过载 → `upstream_error` / `concurrency_limited` |
| 400 | `code = cyber_policy` / `bio_policy` / `invalid_prompt` | 内容策略拦截 → `content_blocked` |
| 400/403 | `code = misalignment_policy_violation` | 内容策略拦截 → `content_blocked` |
| 403 | `access_program_not_enabled` | 账号无权限 → `fatal` |
| 400 | 其他 | 请求非法 → `fatal` |
| 500 | — | `upstream_error` |

额度查询走 `GET /backend-api/wham/usage`，返回 `RateLimitStatusPayload`（源码 `backend-client/src/client.rs` `rate_limit_snapshots_from_payload`）：
- `plan_type`（free/go/plus/pro/team/business/enterprise…）
- `rate_limit: { primary_window, secondary_window }`，窗口字段：`used_percent`、`limit_window_seconds`、`reset_after_seconds`、`reset_at`（unix 秒）
- `additional_rate_limits: [{ limit_name, metered_feature, rate_limit: { primary_window, secondary_window } }]`
- `credits: { has_credits, unlimited, balance }`
- `spend_control: { reached, individual_limit: { limit, used, remaining, used_percent, remaining_percent, reset_after_seconds, reset_at } }`
- `rate_limit_reached_type: { kind }`

`quotaUpdateFromUsage()` 同时兼容官方 schema 与旧版 `rate_limits.<name>.{used_percent,window_minutes}` 形状：取所有窗口中最高已用百分比（含 `additional_rate_limits` 与 `spend_control.individual_limit`），输出 `remain = 100 - maxUsed`、`total = 100`、`used` 与分窗口 `packages[]`（含 `expiryAt=reset_at`）。

---

## 6. 伪装要点（必须与官方一致的指纹项）

1. `originator: codex_cli_rs`，User-Agent 前缀 `codex_cli_rs/<版本>`。版本号必须和 version-sync 跟随的版本一致，并同步写入 models 请求的 `client_version`。
2. UA 中的 OS、arch、终端三段按账号固定（首次导入时选定一组真实组合并持久化），不要每次请求随机生成。
3. 请求头使用 `session-id` / `thread-id` / `x-client-request-id`（等于 thread-id）/ `x-codex-window-id`，**不要**带旧的 `session_id`、`conversation_id`、`OpenAI-Beta: responses=experimental`。
4. 请求体：`store:false`、`stream:true`、`tool_choice:"auto"`、`include:["reasoning.encrypted_content"]`、`prompt_cache_key` 等于 session-id、总是带 `reasoning` 和 `client_metadata`（含 installation-id，按账号持久化 UUID）。system/instructions 转为 `input[0]` 的 developer 消息，不发送 `instructions`、`temperature`、`top_p`、`max_output_tokens`。
5. 刷新请求使用 JSON 编码，带同样的 UA 和 originator，并附 `refresh_reason`。
6. 同一会话内回填 `x-codex-turn-state`（来自上一次响应头）。
7. 刷新频率与官方一致：临期 5 分钟内或距上次刷新满 8 天才刷新，避免高频刷新。

---

## 7. 版本探测与安装包解析

- **版本探测**（version-sync）：`GET https://registry.npmmirror.com/@openai/codex/latest`，失败时回退到 `https://registry.npmjs.org/@openai/codex/latest`，读取 `.version`（当前为 0.178.0）。dist-tags 里有大量 `release-*-alpha` 和平台预发布版本，必须只认 `latest`，并在 `sanitizeVersion` 中拒绝带 `-` 的预发布号。
- **安装包**（`resolveArtifactUrl('codex', v)`）：
  - 主包 `@openai/codex@<v>` 的 tarball（`https://registry.npmjs.org/@openai/codex/-/codex-<v>.tgz`）**只含 JS 包装器，不含二进制**，审计价值很低。
  - 平台二进制是同一个包的预发布版本 `@openai/codex@<v>-linux-x64`，tarball 为 `https://registry.npmjs.org/@openai/codex/-/codex-<v>-linux-x64.tgz`，0.169.0 已验证存在，带 `dist.integrity`。
  - 推荐解析方式：`fetchJson('https://registry.npmmirror.com/@openai/codex/<v>-linux-x64')` 取 `dist.tarball` 和 `dist.integrity`；失败回退到 registry.npmjs.org（已实现于 `src/core/disguise/disguise-audit.js` `resolveArtifactUrl('codex', v)`；`geminiCli` 同理取 `@google/gemini-cli/<v>` `dist.tarball`，`gemini`（Gemini Web）与 `antigravity` 显式跳过）。
  - 解包后的二进制大约 294 MB，需要确认 `downloadArtifact` 的大小上限是否放得下。也可以只下载 tarball，不做解包分析。

---

## 8. zyapi 实现方案

### 8.1 pod 接口（以 kiro / aws-quick / opencode 为模板）

`createCodexChannel(transport)` 返回以下对象。router 实际调用的钩子：`prepareChatRequest`、`classifyUpstreamError`、`getUpstreamCooldownMs`、`refreshCredentials`、`syncModels`、`executeActivity`、`ensureReadyForChat`（可选）、`previewActivities`（可选）。

```js
{
  meta: { id: 'codex', name: 'OpenAI Codex (ChatGPT 订阅)', shortName: 'Codex', region: 'intl',
          badge: 'chatgpt.com', defaultEndpoint: 'https://chatgpt.com/backend-api/codex',
          defaultMaxConcurrency: 2,
          loginModes: [{ id: 'token', label: '粘贴 auth.json / Refresh Token' }],
          authFields: [refreshToken(password,必填), accessToken(可选), idToken(可选), accountId(可选), endpoint(可选)],
          defaultModels: [...内嵌兜底目录中 visibility=list 的条目],
          activities: [{ id: 'get_balance', name: '额度查询', category: 'quota' }] },
  prepareChatRequest(account, req) → { url: `${base}/responses`, method: 'POST', headers, body,
          upstreamProtocol: 'openai-responses', forceUpstreamStream: true, disguiseReport },
  classifyUpstreamError(status, body),      // 按 5.2 节映射
  getUpstreamCooldownMs(status, body, headers),  // 优先 error.resets_at，其次 x-codex-primary-reset-at，再用 parseUpstreamQuotaCooldownMs
  refreshCredentials(account) → { credentials },  // 按 3.3 节
  syncModels(account) → GET /models?client_version=...
  executeActivity('get_balance', account) → GET /wham/usage，401 时刷新后重试一次（参照 aws-quick）
}
```

**credentials 结构建议**（保留 `accessToken` 这个键名，`proxy-gateway.js` 的 `tryRefreshToken` 依赖它比较新旧 token）：
`{ accessToken, refreshToken, idToken, accountId, chatgptUserId, planType, email, expiresAt(ms，取自 access JWT exp), lastRefresh(ms), installationId(uuid，导入时生成), uaOs, uaArch, uaTerminal }`

### 8.2 请求体构造（复用现有转换）

- 客户端是 Responses 协议（`req.rawProtocol === 'responses'`）：复用 `sanitizeNativeResponsesBody(rawBody, { stripPreviousResponseId: true })`，store=false 时本来就会删除 `previous_response_id`。
- 客户端是 chat / anthropic：复用 opencode / custom-api 里的 `openAiChatToResponsesBody`（目前两处各有一份私有副本，建议抽到 `core/protocol/` 共用）。
- 两种情况都要再做一层后处理 `toCodexBackendBody()`：把 `instructions` 转成 developer 消息放到 `input[0]`；删除 `temperature`、`top_p`、`max_output_tokens`、`metadata`、`user`；强制 `store:false`、`stream:true`、`tool_choice:'auto'`；设置 `include:['reasoning.encrypted_content']`；补齐 `reasoning`（effort 不在模型支持列表时取模型默认值）；补齐 `prompt_cache_key` 和 `client_metadata`。
- 会话标识：用 router 传入的 `req.stickyKey` 按账号派生稳定的 session-id 和 thread-id（UUID），同一对话复用。window-id 可取 `<thread-id>:0` 一类稳定值（官方格式待验证）。
- 下游转换**已有，无需新增**：`parseUpstreamStreamToCanonical('openai-responses')` → `parseOpenAiResponsesSseStream` → `formatCanonicalStreamForClient` 输出 openai-chat / anthropic / responses 三种 SSE；非流式请求由 `aggregateCanonicalStreamToJson` 聚合。

### 8.3 新增文件

- `src/channels/codex/index.js`：pod 本体与 meta
- `src/channels/codex/auth.js`：auth.json 与 refresh_token 解析、JWT claim 解码、刷新
- `src/channels/codex/body.js`：`toCodexBackendBody`、请求头、UA 组装
- `tests/channels/codex.test.js`：解析、请求体、请求头、错误分类的单测，接入 smoke 门禁

### 8.4 需要改动的注册点（按 bohrium 和 kiro 的出现位置逐一对照）

| 文件 | 改动 |
|---|---|
| `src/types/channel.js` | `CHANNEL_IDS` 追加 `'codex'` |
| `src/channels/registry.js` | import 并注册 `codex: createCodexChannel(transport)` |
| `src/core/scheduler/activity-catalog.js` | `ACTIVITY_CLASSIFICATION.codex.get_balance`（scheduleKind `query`） |
| `src/core/scheduler/channel-scheduler.js` | `shouldProactivelyRefreshAccount` 增加 codex 分支：有 refreshToken 且（`exp - now ≤ 5 分钟`，或 `lastRefresh` 早于 8 天前）。默认分支 30 分钟提前量也能用，但会比官方刷新得更频繁 |
| `src/db/repos/account-repo.js` | 凭据状态徽标分支（可续期 / 缺少 refresh_token） |
| `src/core/auth/remote-login-manager.js` | 导入分支：识别 auth.json（`tokens.refresh_token`）或纯 refresh_token，派生账号名 `Codex-<email 或 accountId 后 6 位>`，同时补上 459/470 行的展示 token 取值 |
| `src/core/importer/legacy-importer.js` | 按 `tokens.id_token` 中含 `https://api.openai.com/auth` claim 识别为 codex |
| `src/core/router/account-limiter.js` | 渠道列表追加 `codex` |
| `src/db/repos/credit-token-ratios.js` | 增加 codex 条目（订阅制，可设为 0 或按百分比计） |
| `src/core/disguise/version-sync.js` | `CLIENT_VERSION_DEFAULTS.codex = { version: '0.169.0', label: 'OpenAI Codex CLI', source: 'https://registry.npmjs.org/@openai/codex/latest' }`，`probeVersion` 增加 codex 分支（参照 qoder） |
| `src/core/disguise/protocol-sync-manager.js` | `BUILTIN_CLIENT_CATALOG` 追加 `{ key: 'codex', label: 'OpenAI Codex CLI', channelId: 'codex', version: CLIENT_VERSION_DEFAULTS.codex.version, autoProbe: true }` |
| `src/core/disguise/disguise-audit.js` | `CONSTANT_SPECS` 追加 `CODEX_CLI_VERSION`；`resolveArtifactUrl` 增加 `case 'codex'`（按第 7 节） |
| `src/routes/admin-channels.js` | 检查是否有按渠道 ID 硬编码的展示或导入分支（例如 625 行附近） |
| `web/` | 检查 SPA 中是否有渠道 ID 硬编码的图标或表单（本次未审计） |

### 8.5 token 刷新策略

- 走 `deps.refreshMutex` / `refreshAccountLocked` 单飞执行。**新的 refresh_token 必须原子写回**，否则第二次刷新会得到 `refresh_token_reused`，账号永久失效。
- 401 时由 router 的 `tryRefreshToken` 刷新一次后重试；永久失败（第 3.3 节的判定条件）时禁用账号并标注「需重新登录」。
- 文档中明确提示：导入 zyapi 的 auth.json，不要再在原机器的 Codex CLI 上继续使用，否则双方轮换同一个 refresh_token 会互相顶掉。

### 8.6 额度展示

- 被动采集：每次推理响应都解析 5.1 节的头部，把主/次窗口的 used_percent、reset_at，以及 credits 状态写入账号运行时（例如 `account.quotaSnapshot`）。
- 主动查询：`get_balance` 活动调用 `/wham/usage`。
- 429 `usage_limit_reached`：冷却到 `resets_at`（上限 7 天），并在 lastError 中展示 plan_type 和重置时间。

---

## 9. 风险与待验证项

**风险**
1. 账号风控：以非官方客户端调用 ChatGPT 订阅后端违反 ToS，有封号风险。只能用自有账号，并控制并发。
2. 传输形态差异：官方默认走 WebSocket，HTTP SSE 只是回退路径，长期只走 SSE 可能成为识别特征。后续可考虑实现 WS。
3. TLS / HTTP2 指纹：官方使用 Rust reqwest + rustls，Node undici 的 JA3/JA4 不同，chatgpt.com 前置 Cloudflare，存在被拦截的可能。
4. refresh_token 轮换冲突（见 8.5）。
5. 版本漂移：本机 0.169.0，latest 已是 0.178.0。请求头和字段可能已有变化（例如 `x-oai-attestation`，即 `include_attestation` 特性，开启后可能成为强制项）。
6. 模型目录受 `minimal_client_version` 约束：伪装版本过低会拿不到新模型，版本声称过高而行为不匹配也有风险。

**待验证**（需要 0.178.0 源码，或经授权的真实抓包）
- 后端对 `instructions`、`max_output_tokens`、`temperature`、`top_p` 是拒绝（400）还是忽略。
- `os_info` 的 Display 实际格式（例如 `Mac OS 15.5.0` 还是 `macOS 15.5`），以及终端探测失败时的兜底 token。
- ChatGPT 认证下 HTTP 请求体是否启用压缩（`Compression` / `RequestCompression`，例如 zstd 加 `Content-Encoding`）。
- `x-codex-window-id` 和 `session-id` 的官方生成规则（UUID v4/v7、window 编号的拼法）。
- `/wham/usage` 的响应 schema，以及 `/models` 响应的完整字段。
- `refresh_reason` 中主动刷新对应的字符串；`AuthMode` 的枚举取值。
- 0.178.0 中请求头集合有无增删（重点关注 `x-codex-*` 和 attestation）。

## 附：关键源码位置（tag rust-v0.169.0）

- UA / originator：`codex-rs/login/src/auth/default_client.rs`；终端 token：`codex-rs/terminal-detection/src/lib.rs:168`
- 刷新：`codex-rs/login/src/auth/manager.rs:232-245, 1806-1895, 3660-3676`；`codex-rs/login/src/oauth/client.rs:97-130`
- 授权 URL：`codex-rs/login/src/server.rs:580-620`；JWT：`codex-rs/login/src/token_data.rs`
- 请求体：`codex-rs/core/src/client.rs:1195-1320`；`codex-rs/codex-api/src/common.rs:287`
- 请求头：`codex-rs/codex-api/src/requests/headers.rs`、`endpoint/responses.rs`、`core/src/responses_metadata.rs:338-418`
- 限流 / 错误：`codex-rs/codex-api/src/rate_limits.rs`、`api_bridge.rs`
