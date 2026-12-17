# Antigravity（agy CLI / Cloud Code Assist）协议逆向分析

> 目标：`antigravity` 分舱（Antigravity CLI / agy）使用 Google Cloud Code Assist `v1internal` 协议。
> **注意**：`gemini` 分舱自 v1.11.3 起已改为 **Gemini Web（gemini.google.com 网页客户端）反代**（Cookie 会话 + StreamGenerate），协议详见 `docs/gemini-web-protocol.md`；本文保留的 `GeminiCLI/<ver>` UA 与 `cloudcode-shared` 的 Gemini CLI 公共客户端 profile 仅作为 Antigravity 之外的 CloudCode 参考/兼容能力，版本同步中由 `geminiCli` key 继续跟踪 `@google/gemini-cli`。
> 参考实现：`google-gemini/gemini-cli`（`packages/core/src/code_assist`）与本机 agy 1.5.32 二进制字符串 + 运行时抓包。
> 本文只记录字段名、端点与结构，不包含任何 token / cookie / 账号数据；OAuth client 默认值**不在仓库中硬编码**，由 `src/channels/cloudcode-shared/oauth-defaults.js` 按优先级读取：账号 `clientId/clientSecret` → 环境变量 `CPH_GEMINI_CLIENT_ID/SECRET` / `CPH_ANTIGRAVITY_CLIENT_ID/SECRET` → `data/oauth-defaults.json`（gitignored）。

---

## 1. 渠道与共享协议

Antigravity 使用 Google 后端 **Cloud Code Assist `v1internal`** 协议（`src/channels/cloudcode-shared/` 为共享实现，保留 Gemini CLI 与 Antigravity 两套 profile）：

| | `antigravity`（agy CLI，当前使用） | `geminiCli`（CloudCode 参考 profile，旧 `gemini` CLI） |
|---|---|---|
| 默认端点 | `https://daily-cloudcode-pa.googleapis.com` | `https://cloudcode-pa.googleapis.com` |
| User-Agent | `antigravity/<ver> (linux; x64)` | `GeminiCLI/<ver>/<model> (linux; x64; terminal)` |
| OAuth 客户端 | agy 内置客户端（从二进制中提取，与 Gemini CLI 不同） | Gemini CLI 公共客户端（installed app，无 secret 语义但刷新接口仍要带 client_secret） |
| 默认模型 | gemini-4-argon/carbon/hydrogen/neon 多档位 + gemini-3.8~3.5-flash + claude-opus/sonnet-5-5 | gemini-2.5-pro / gemini-3* / gemini-3.1-flash-lite（仅作参考，不在分舱 UI 中暴露） |
| 凭据文件 | `~/.gemini/antigravity-cli/antigravity-oauth-token`（`{ token: { access_token, refresh_token, expires_in, expiry }, id_token_email }`） | `~/.gemini/oauth_creds.json`（`access_token/refresh_token/id_token/expiry_date`） |

因此实现上抽出共享模块 `src/channels/cloudcode-shared/`，pod 只提供 profile（端点默认值、UA、模型目录、元数据）。`src/channels/gemini/index.js` 现已改为 Gemini Web pod（见 `docs/gemini-web-protocol.md`）。

---

## 2. 认证与 OAuth

### 2.1 凭据形态

- Antigravity（当前 `antigravity` 分舱）：`{ token: { access_token, refresh_token, expires_in, expiry }, id_token_email }`；也接受只给 `refresh_token`。
- Gemini CLI 参考形态（`cloudcode-shared` 仍支持）：`{ access_token, refresh_token, id_token, expiry_date, email, scope }`；也接受只给 `refresh_token` 字符串。
- Gemini Web（`gemini` 分舱）：Cookie 会话（`__Secure-1PSID` / `__Secure-1PSIDTS`），与 OAuth 无关，详见 `docs/gemini-web-protocol.md`。
- 通用字段：`projectId`、`clientId`、`clientSecret`、`endpoint`、`tier`、`email`。
- `access_token` 是 Google OAuth2 access token（JWT，约 1 小时过期）；`id_token` 可解析 `email`。

### 2.2 刷新

```
POST https://oauth2.googleapis.com/token
Content-Type: application/x-www-form-urlencoded

client_id=<profile client> & client_secret=<profile secret>
& refresh_token=<rt> & grant_type=refresh_token
```

- 响应：`{ access_token, expires_in, token_type, scope, id_token?, refresh_token? }`。
- `refresh_token` 通常不轮换；若返回新值则覆盖持久化。
- 失败分类：`400 invalid_grant` / `unauthorized_client` 属于永久失败（凭据失效或 client 不匹配）；5xx/网络错误按暂时失败重试。
- 刷新后的 `expiresAt = now + (expires_in - 60) * 1000`。
- **重要**：Gemini CLI 的公共客户端与 Antigravity 客户端不通用；用错 client 会得到 `unauthorized_client`。账号里保存的 `clientId/clientSecret` 优先于 profile 默认值。

### 2.3 请求头

```
Authorization: Bearer <access_token>
Content-Type: application/json
Accept: text/event-stream | application/json
User-Agent: <见上表>
```

（不发送 `x-goog-api-key`；无需 `x-goog-user-project`。Antigravity 旧版本还会带 `X-Goog-Api-Client` 等，但非必需。）

---

## 3. 请求协议：`v1internal` 方法

所有方法都在 `{endpoint}/v1internal:<method>`，JSON body。

### 3.1 流式生成

```
POST {endpoint}/v1internal:streamGenerateContent?alt=sse
```

请求体（envelope）：

```json
{
  "model": "gemini-3.1-pro-preview",
  "project": "<projectId>",
  "user_prompt_id": "<uuid>",
  "request": {
    "contents": [ { "role": "user", "parts": [ { "text": "hi" } ] } ],
    "systemInstruction": { "parts": [ { "text": "..." } ] },
    "tools": [ { "functionDeclarations": [ { "name": "...", "description": "...", "parameters": {...} } ] } ],
    "toolConfig": { "functionCallingConfig": { "mode": "AUTO" } },
    "generationConfig": { "temperature": 0.7, "maxOutputTokens": 1024, "thinkingConfig": { "includeThoughts": true, "thinkingBudget": 8192 } },
    "session_id": "<uuid>"
  }
}
```

- `request` 内部就是标准 Gemini `GenerateContentRequest`（`contents/systemInstruction/tools/toolConfig/generationConfig`），我们复用 `opencode/index.js` 的 `openAiChatToGeminiBody()` 把 OpenAI Chat 请求体转成它。
- `project` 可省略（某些账号不需要），但带上有助于路由；从 `loadCodeAssist` 获取。
- `session_id` 每个请求随机 UUID 即可（也可按会话粘性）。
- `alt=sse` 必须带，否则返回 JSON 数组而非 SSE。

### 3.2 非流式

同 URL 去掉 `?alt=sse` 返回单个 `GenerateContentResponse`。本项目统一强制流式再聚合，便于跨协议翻译。

### 3.3 配额查询

```
POST {endpoint}/v1internal:retrieveUserQuota
Body: { "project": "<projectId>" }
```

响应：

```json
{ "buckets": [
  { "modelId": "gemini-3.1-pro-preview", "tokenType": "REQUESTS", "remainingFraction": 0.8, "resetTime": "2026-..." },
  { "modelId": "gemini-3.1-pro-preview", "tokenType": "TOKENS", "remainingFraction": 0.5 }
] }
```

`remainingFraction` 为 0~1；`buildQuotaUpdateFromBuckets` 取所有桶最小剩余百分比作为账号 `remain`（保守估计），并按 `modelId:tokenType` 生成 packages。

### 3.4 开通 / 项目发现

```
POST {endpoint}/v1internal:loadCodeAssist
Body: {
  "cloudaicompanionProject": "<已有 projectId，可选>",
  "metadata": { "ideType": "IDE_UNSPECIFIED", "platform": "LINUX_AMD64", "pluginType": "GEMINI", "duetProject": "<可选>" }
}
```

响应关键字段：`cloudaicompanionProject`、`currentTier{id,name}`、`paidTier{id,name}`、`allowedTiers[]`。

若 `currentTier` 缺失且有 `allowedTiers`，调用：

```
POST {endpoint}/v1internal:onboardUser
Body: { "tierId": "<默认 tier>", "cloudaicompanionProject"?: "...", "metadata": {...} }
```

返回长任务 `{ name: "operations/...", done?: boolean, response?: { cloudaicompanionProject, tier } }`；未完成则轮询：

```
GET {endpoint}/v1internal/operations/<id>
```

最多轮询 6 次、间隔 2s；拿到 `response.cloudaicompanionProject` 写入凭据 `projectId`，`response.tier` 写入 `tier/tierName`。

`ensureCloudCodeReady()` 在发聊天请求前做两件事：
1. access token 缺失或剩余 < 5 分钟且有 refresh_token → 刷新；
2. 无 `projectId` → `loadCodeAssist`（必要时 onboard）。

---

## 4. 响应协议（SSE 包装）

每个 SSE `data:` 是 JSON 信封：

```json
{ "response": { "candidates": [...], "usageMetadata": {...} }, "traceId": "..." }
```

- `response` 内部与标准 Gemini `GenerateContentResponse` 完全一致：`candidates[0].content.parts[]`（`text` / `thought: true` / `functionCall:{name,args,id?}`）、`finishReason`（STOP/MAX_TOKENS/SAFETY...）、`usageMetadata{promptTokenCount, candidatesTokenCount, thoughtsTokenCount, cachedContentTokenCount}`。
- 错误可能以 `{ "error": { "code": 429, "message": "...", "status": "RESOURCE_EXHAUSTED" } }` 出现在 SSE 中，也可能直接是 HTTP 4xx/5xx JSON。
- 流式翻译实现：`stream-translator.js` 的 `unwrapCloudCodeGeminiChunks()` 把信封拆成普通 Gemini SSE 行，再交给既有 `parseGeminiSseStream()`；`upstreamProtocol` 标识为 `cloudcode-gemini`，在 `parseUpstreamStreamToCanonical` 中分发。这样 Chat / Anthropic / Responses 三种下游格式全部复用现有输出逻辑，无需另写格式化器。

---

## 5. 错误分类与冷却

`classifyCloudCodeError(status, body)`：

| 条件 | 分类 | 说明 |
|---|---|---|
| HTTP 401 / `UNAUTHENTICATED` / `invalid_token` | `token_expired` | 触发 401 刷新重试 |
| 429 / `RESOURCE_EXHAUSTED` / `quota` / `rateLimitExceeded` | `quota_limited` | 读 `Retry-After` 或错误里的 `retryDelay`（上限 7 天），默认 30 分钟 |
| `INVALID_ARGUMENT` / `FAILED_PRECONDITION` / `PERMISSION_DENIED` / `API key not valid` / 400 / 403 / 404 | `fatal`（403 且提示账号停用为 `fatal`，403 且 token 问题为 `token_expired`） | 不重试 |
| `SAFETY` / `PROHIBITED_CONTENT` / `content filter` | `content_blocked` | 走降级重试 |
| 503 / `UNAVAILABLE` / `overloaded` | `upstream_error` | 指数退避 |
| 529 / `concurrency` | `concurrency_limited` | 换号 |

`cloudCodeCooldownMs(status, body, headers)` 在 `parseUpstreamQuotaCooldownMs` 基础上，429 默认 30 分钟、5xx 默认 1 分钟。

---

## 6. 模型目录

- `antigravity`：23 个档位——`gemini-4-{argon,carbon,hydrogen,neon}-{high,medium,low}`、`gemini-3.{8,7,6,5}-flash-high`、`gemini-3.1-pro-preview`、`claude-opus-5-5-{high,medium}`、`claude-sonnet-5-5-{high,medium}`。
- `gemini`（Gemini Web）：模型由 GetUserStatus 动态同步（种子模型 `gemini-auto` / `gemini-flash` / `gemini-flash-lite` / `gemini-pro`，hex id + model_number + 容量档位写入 `capabilities.geminiWeb`），见 `docs/gemini-web-protocol.md`。
- 别名：`gemini/<id>`、`antigravity/<id>`、`agy/<id>`；`model-repo.js` 与 `account-limiter.js` 的前缀剥离列表已加入这些前缀。
- Antigravity pod 的 `syncModels()` 返回内置目录（Cloud Code 无公开模型列表接口；真实可用模型以 `retrieveUserQuota` 的 buckets 为准）。

---

## 7. 版本伪装与动态版本同步

- `version-sync.js`：`CLIENT_VERSION_DEFAULTS.codex = 0.169.0`、`gemini = { version: '1.0.0', label: 'Gemini Web (gemini.google.com)' }`（手动，无公开探测源）、`geminiCli = 0.74.0`（CloudCode 参考客户端，保留 npm 探测）、`antigravity = 1.5.32`。
- `probeVersion('codex')` / `probeVersion('geminiCli')` 从 npm registry（npmmirror → npmjs 回退）读取 `@openai/codex` / `@google/gemini-cli` 的 `latest` 版本。
- `antigravity` 与 `gemini` 无公开版本源（`NO_PROBE_CLIENT_KEYS = ['antigravity', 'gemini']` / `autoProbe: false`）：`refreshAllClientVersions` 与伪装监控巡检会跳过该项（`skipped: 'no_probe_source'` / `skippedCount`），不会每轮记为探测失败；版本由管理员手动或协议同步推送。
- 安装包解析（`resolveArtifactUrl`）：`codex` → npmmirror/npmjs 的 `@openai/codex@<v>-linux-x64` 平台包 `dist.tarball`；`geminiCli` → `@google/gemini-cli@<v>` `dist.tarball`；`gemini` 与 `antigravity` 明确返回跳过（`no public distribution URL`）。
- `resolveCloudCodeEndpoint` / `resolveGoogleTokenUrl` / `resolveCodexEndpoint` / `resolveCodexTokenUrl` / `resolveGeminiWebEndpoint`：非测试环境仅允许 `https:` 且域名白名单，测试环境（`NODE_ENV=test`）才允许 `127.0.0.1/localhost`。
- `BUILTIN_CLIENT_CATALOG` 包含 `codex`、`gemini`（channelId `gemini`）、`geminiCli`（channelId `antigravity`）、`antigravity`。
- `buildCloudCodeHeaders()` / `codexClientVersion()` / `buildGeminiWebUserAgent()` 均通过 `getDynamicClientVersion()` 实时取版本，热部署立即生效。

---

## 8. 安全与实现要点

1. **端点 fail-closed**：`resolveCloudCodeEndpoint()` 与 `resolveCodexEndpoint()` 只接受官方域名白名单；测试环境（`NODE_ENV=test`）允许 `127.0.0.1/localhost` 用于本地 mock。`resolveGoogleTokenUrl()` / `resolveCodexTokenUrl()` 同理。
2. **凭据脱敏**：日志与 `disguiseReport` 只包含版本/套餐/tier 名称，不输出 token。
3. **刷新单飞**：网关 `tryRefreshToken()` 与聊天前 `ensureReadyForChat()`（`proxy-gateway.js` 中用 `refreshMutex.runExclusive(accountId)` 包裹、重新读取最新账号与 token 指纹，原子写回 `accountRepo.update` 并清认证冷却）串行化刷新；Codex 的轮换 refresh_token 依赖这一点避免 `refresh_token_reused`。`ensureCloudCodeReady()` 在缺 `expiresAt` 时从 access JWT `exp` 推导过期时间。
4. **失败回退**：`loadCodeAssist` 401 抛 `token_expired` 让调度器先刷新再重试；`retrieveUserQuota` 401 内部自动刷新一次并返回 `updatedCredentials`。
5. **活动**：Antigravity 只有 `get_balance`（category `quota`），走 `retrieveUserQuota`；`classifyActivity` 归类为 `query`，调度器不会把它当作签到。
6. **管理端更新**：`PATCH /api/channels/:channelId/accounts/:id` 对 `codex/antigravity` 只把本次提交的凭据字段（含 `sessionJson`）交给解析器，再覆盖回写，避免旧库中的 `accessToken/refreshToken` 覆盖新粘贴的 JSON；同时清理 camelCase 旧 token 字段。`gemini` 走独立的 Cookie 解析分支（见 `docs/gemini-web-protocol.md`）。

---

## 9. 落地文件清单

| 文件 | 作用 |
|---|---|
| `src/channels/cloudcode-shared/oauth-defaults.js` | `cloudCodeOAuthClient(profile, creds)`：账号凭据 → `CPH_*` 环境变量 → `data/oauth-defaults.json` 解析两套独立 Google OAuth 客户端（不提交密钥） |
| `src/channels/cloudcode-shared/core.js` | 凭据解析、刷新、loadCodeAssist/onboard、quota、错误分类、请求体/头构造（`cloudCodeVersion` 非 antigravity 时取 `geminiCli` 动态版本） |
| `src/channels/cloudcode-shared/pod.js` | `createCloudCodeChannel(transport, profile, config)` 共享 pod 工厂 |
| `src/channels/antigravity/index.js` | Antigravity 分舱的 meta、默认模型目录 |
| `src/channels/gemini/index.js` + `src/channels/gemini-web-shared/core.js` | Gemini Web 分舱（详见 `docs/gemini-web-protocol.md`） |
| `src/channels/codex/*` | Codex/ChatGPT 分舱（详见 `codex-chatgpt-protocol.md`） |
| `src/core/protocol/stream-translator.js` | `unwrapCloudCodeGeminiChunks` + `parseCloudCodeGeminiSseStream` + `parseGeminiWebStream` + 分发 |
| `src/routes/proxy-gateway.js` | `isGemini` 包含 `cloudcode-gemini`；`gemini-web` 保留表单体 |
| `src/types/channel.js` / `registry.js` | 注册 `codex`、`gemini`、`antigravity`（共 28 个分舱） |
| `src/core/auth/remote-login-manager.js` | token 直录分支（支持粘贴 JSON / refresh_token / 纯 access_token / Gemini Web Cookie） |
| `src/routes/admin-channels.js` | 创建/更新/导入凭据解析 + 模型同步触发 |
| `src/db/repos/account-repo.js` | 续期徽标：`可续期·Google` / `可续期·Codex` / `Cookie 会话` / `缺RefreshToken` |
| `src/db/repos/credit-token-ratios.js` | 计费档案 |
| `src/core/scheduler/channel-scheduler.js` | 临期（<5 分钟）主动刷新；Gemini Web 30 分钟轮换 / 20 分钟初始化 |
| `src/core/importer/legacy-importer.js` | 旧数据 provider/endpoint 识别 |
| `src/core/disguise/version-sync.js` / `protocol-sync-manager.js` | 版本默认值与客户端目录（`gemini` + `geminiCli`） |
| `src/routes/proxy-gateway.js` + `dist/web/assets/index-BFEKiyvp.js` | 前端品牌表、模型前缀、手动令牌/Cookie 表单分支 |
| `scripts/smoke-test.mjs` | test 87（Codex）、test 88（Antigravity + CloudCode）、test 91（Gemini Web） |

---

## 10. 未验证 / 已知限制

- 真实 Google 账号的 `onboardUser` 长任务轮询与 `retrieveUserQuota` 响应字段以 mock 验证，未用真实账号在生产打点（避免触发风控）；首次上线建议先用单个测试账号跑 `get_balance` 验证。
- Antigravity 的模型档位名称（`gemini-4-argon-high` 等）来自 agy 1.5.32 二进制字符串，服务端实际可用档位以 `retrieveUserQuota` buckets 为准；若上游改名，可在模型管理中编辑或重新同步。
- `syncModels()` 未调用远端接口（Cloud Code 没有 `/models` 列表）；与 Codex 的 `GET /models?client_version=` 不同。
- 代码默认拒绝自定义端点（fail-closed）；本地测试可通过 `endpoint`/`tokenUrl` 指向 `127.0.0.1`（仅 `NODE_ENV=test`）。
