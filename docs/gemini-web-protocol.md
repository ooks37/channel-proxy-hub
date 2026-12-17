# Gemini Web（gemini.google.com 网页客户端）协议逆向分析

> 目标：`gemini` 分舱 = **Gemini 网页客户端反代**（gemini.google.com 官方网页版），不是 Gemini CLI / Cloud Code Assist（CLI 协议仍保留在 `antigravity` 与 `src/channels/cloudcode-shared/`，`version-sync` 中以 `geminiCli` key 继续跟踪 CLI 版本）。
> 参考实现：`gemini-webapi` 2.1.1（`src/gemini_webapi/`）与本会话对 `https://gemini.google.com/app` 的实网抓包（guest 会话）。
> 本文只记录端点、字段与结构，不包含任何 Cookie / token / 账号数据。

---

## 1. 协议总览

| 用途 | 端点 | 方法 |
|---|---|---|
| 初始化 / 获取会话令牌 | `https://gemini.google.com/app` | GET |
| 流式对话 | `https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate` | POST form |
| RPC 批处理 | `https://gemini.google.com/_/BardChatUi/data/batchexecute` | POST form |
| Cookie 轮换 | `https://accounts.google.com/RotateCookies` | POST JSON |
| 文件上传 | `https://content-push.googleapis.com/upload` | POST multipart |
| 游客 preflight | `https://www.google.com` | GET |

所有请求带浏览器 UA（`buildGeminiWebUserAgent()`，Chrome 主版本取自 `getDynamicClientVersion('chrome', ...)`），Cookie 头来自账号凭据的 `cookieHeader`（`__Secure-1PSID` / `__Secure-1PSIDTS` 等）。

### 1.1 初始化 GET /app

响应 HTML（约 900KB）内嵌 `WIZ_global_data`，正则提取：

| 字段 | 含义 | 用于 |
|---|---|---|
| `"SNlM0e":"..."` | access token（`at`） | StreamGenerate / batchexecute 表单的 `at` |
| `"cfb2h":"..."` | 前端 build label（`bl`） | URL 参数 `bl` |
| `"FdrFJe":"..."` | session id（`f.sid`） | URL 参数 `f.sid` |
| `"TuX5cc":"..."` | 界面语言（`hl`，默认 `en-US`） | URL 参数 `hl` |
| `"qKIAYe":"..."` | 上传 Push-ID（默认 `feeds/mcudyrk2a4khkz`） | 上传请求头 `Push-ID` |

> **关键坑**：`/app` 的响应头约 30.7KB，Node `https.request` 默认 `maxHeaderSize=16384` 会抛 `HPE_HEADER_OVERFLOW`（undici `fetch` 同样 `HeadersOverflowError`）。`AccountTransport.sendRawHttp()` 已支持 `maxHeaderSize` 选项（上限 1MB），初始化请求固定传 `131072`。
>
> 游客会话没有 `SNlM0e`，`at` 传空串即可调用 StreamGenerate；真实账号 Cookie 才会返回 `at`。

### 1.2 Cookie 与轮换

- 认证 Cookie：`__Secure-1PSID`（必需）、`__Secure-1PSIDTS`（短效、可轮换）。
- 轮换：`POST https://accounts.google.com/RotateCookies`，头 `Content-Type: application/json`、`Origin: https://accounts.google.com`，体 `[000,"-0000000000000000000"]`；响应 `Set-Cookie` 返回新的 `__Secure-1PSIDTS`。HTTP 401 表示 Cookie 失效（抛 `token_expired`）。
- 凭据解析接受：原始 Cookie 字符串、浏览器导出的 Cookie JSON 数组（`[{name,value,domain,expires}]`）、Cookie 对象、`sessionJson` 嵌套 JSON；过滤非 `.google.com` 域与过期项，仅保留 Google 相关 Cookie。
- `mergeGeminiWebSetCookies()` 合并 `Set-Cookie` 时不会让过期/删除指令（`Max-Age=0`）清掉已有有效认证 Cookie。

### 1.3 StreamGenerate 请求

URL 参数：`hl=<language>&_reqid=<reqid>&rt=c&bl=<bl>&f.sid=<fsid>`（`_reqid` 每次 +100000）。

请求头：

```
Content-Type: application/x-www-form-urlencoded;charset=utf-8
Origin: https://gemini.google.com
Referer: https://gemini.google.com/
X-Same-Domain: 1
User-Agent: <Chrome UA>
x-goog-ext-525001261-jspb: [1,null,null,null,"<model_hex>",null,null,0,[4,5,6,8],null,null,<capacity_tail>, null,null,<model_number>,<thinking 1|2>,"<SESSION_UUID>"]
x-goog-ext-73010989-jspb: [0]
x-goog-ext-73010990-jspb: [0,0,0]
x-goog-ext-525005358-jspb: ["<UUID>",1]
Cookie: ...
```

- `capacity_tail`：`capacity_field == 13` 时为 `null,<capacity>`，否则为 `<capacity>`。
- `<SESSION_UUID>` 为每次进程会话生成的 UUID（大写），`x-goog-ext-525005358-jspb` 里的 UUID 与请求体 `inner[59]` 相同。

表单体：`at=<SNlM0e>&f.req=<urlencoded JSON [null, JSON.stringify(inner_req_list)]>`。

`inner_req_list` 固定 81 项：

| 索引 | 值 |
|---|---|
| 0 | `[prompt, 0, null, req_file_data, null, null, 0]` |
| 1 | `[language]` |
| 2 | `['','','',null,null,null,null,null,null,'']`（对话元数据） |
| 6 | `[1]` |
| 7 | `1`（流式） |
| 10 | `1` |
| 11 | `0` |
| 17 | `[[0]]` |
| 18 | `0` |
| 27 | `1` |
| 30 | `[4]` |
| 41 | `[1]` |
| 45 | `1`（临时对话，`store:false` 时） |
| 53 | `0` |
| 59 | 会话 UUID |
| 61 | `[]` |
| 68 | `1` |
| 79 | `model_number`（从模型头最后一项镜像） |
| 80 | 扩展思考时 `2`，否则 `1` |

模型头由 `buildGeminiWebModelHeader(modelHex, capacityTail, modelNumber)` 构造；发送前追加 `[extendedThinking ? 2 : 1, sessionUuid]` 两项。

### 1.4 StreamGenerate 响应

响应以 `)]}'` 开头，之后是**帧序列**：每帧前有长度标记（`<n>\n`，按 UTF-16 code units 计），后接 JSON 数组；顶层数组元素形如：

```json
["wrb.fr", null, "<inner json string>", null, null, ...]
```

`inner json` 结构：

```json
[null, ["c_<cid>", "r_<rid>"], metadataObj, null, [candidate...], ..., 25: "<context token>"]
```

candidate（`inner[4][i]`）：

| 索引 | 含义 |
|---|---|
| 0 | `rcid` |
| 1[0] | 文本（若匹配 `googleusercontent.com/card_content/<n>` 则改读 `22[0]`） |
| 8[0] | indicator：`1` 生成中，`2` 完成 |
| 12 | 富内容块（引用在字段 43） |
| 37[0][0] | 思考过程（reasoning） |
| 22[0] | 卡片内容兜底文本 |

- 文本需剔除 `googleusercontent.com/...` 附件占位链接。
- 流式 delta 计算：新文本以旧文本为前缀则取增量；尾部抖动/转义漂移时用最长后缀匹配对齐（`geminiWebDelta`）。
- 完成判定：candidate indicator `== 2`，或 `inner[25]` 出现 context token（final chunk）。
- 错误码位于 `item[5][2][0][1][0]`：`1013` 临时错误、`1037` 用量上限、`1050` 模型与上下文不一致、`1052` 模型头无效、`1060` IP 临时封禁。
- 解析实现：`parseGeminiWebStream()`（`src/core/protocol/stream-translator.js`，`upstreamProtocol: 'gemini-web'`）使用括号配对扫描器（字符串/转义感知）提取帧，不依赖长度标记的计数约定；同样扫描器也用于 batchexecute 非流式响应（`GeminiWebFrameParser`）。

### 1.5 batchexecute RPC

URL 参数：`rpcids=<id,...>&hl=<lang>&_reqid=<n>&rt=c&source-path=/app|/usage&bl=<bl>&f.sid=<fsid>`。

请求头：同表单头 + `x-goog-ext-525001261-jspb: [1,null,null,null,null,null,null,null,[4,5,6,8],null,null,null,null,null,null,null,"<SESSION_UUID>"]`、`x-goog-ext-73010989-jspb: [0]`。

表单体：`at=<at>&f.req=<urlencoded [[[rpcid, payloadJsonString, null, "generic"]]]>`。

响应帧元素 `["wrb.fr", "<rpcid>", "<body json string>", ...]`；`part[5][0] === 7` 表示未认证/拒绝。

使用的 RPC id：

| RPC | 用途 | 响应要点 |
|---|---|---|
| `otAQ7b` | GetUserStatus：账号状态 + 模型列表 | `body[14]` 状态码（1000 可用 / 1016 未认证 / 1060 地区不支持…）；`body[15]` 模型数组（`[0]` hex id、`[1]/[10]` 分类名、`[11]/[19]` 显示名、`[12]/[2]` 描述、`[17]` 或 `[9]` model_number）；`body[16]` tier_flags、`body[17]` capability_flags → `computeGeminiWebCapacity()` |
| `qpEbW` | CheckGeminiQuota | Flash payload `[[[1,11],[2,11],[6,11]]]`，Pro payload `[[[1,4],[6,6],[1,15]]]`；`body[0][]` 每项 `[0]` quota id 列表、`[2]` usage%、`[3][0]` 重置时间戳、`[4]` total、`[5]` remaining |
| `jSf9Qc` | GetUsageInfo（`source-path=/usage`） | `body[0]` tier id（1 FREE / 2 PRO / 3 ULTRA / 4 PLUS / 6 ULTRA）；`body[1][]` 每项 `[0]` remaining、`[1]` usage_level(0-1)、`[2]` metric_type（1=5h 窗口、2=每周、3=AI credits）、`[3][0][0]` 重置时间戳 |
| `aPya6c` | CheckQuota（附加配额） | 本实现仅保留接口，未用于 quotaUpdate |
| `GPRiHf` | GetAbuseStatus | 预留 |

容量推导（`computeGeminiWebCapacity`）：`21∈tier → (1,13)`；`22∈tier → (2,13)`；`115∈cap → (4,12)` Plus；`16∈tier 或 106∈cap → (3,12)`；`8∈tier 或 19∈cap → (2,12)`；否则 `(1,12)`。

### 1.6 模型发现与解析

- `syncModels()` 调用 GetUserStatus，过滤 `isAvailable !== false`，输出 `modelId`（如 `gemini-auto` / `gemini-flash`）、`upstreamId`（hex id）、别名（含 `gemini/<modelId>` 与 hex id）、`capabilities.geminiWeb = { hexId, modelNumber, capacity, capacityField }`。
- `prepareChatRequest()` 优先从 `modelCapabilities.geminiWeb` 还原 hex 模型头（模型目录同步写入），否则用 `_discoveredModels` 按 id/别名/显示名/模糊匹配解析；都缺失时回退 `gemini-auto`（hex `cf41b0e0dd7d53e5`，model_number 6）。
- 首次可用前可用内置种子模型（`GEMINI_WEB_DEFAULT_MODELS`）。

### 1.7 工具调用（无原生 function calling）

Gemini Web 没有 OpenAI 式 function-calling 接口。与豆包 Web 相同的做法：当请求带 `tools` 时把工具清单与历史压缩为带 `cph_tool_calls_<hex>` 标记的指令（`buildGeminiWebToolTurn`），把模型输出解析回 `tool_call` canonical 事件；无工具时直接透传文本。

### 1.8 文件输入

`image_url` / `input_image` 的 `data:` URL 会经 `uploadGeminiWebFile()` 上传到 `content-push.googleapis.com/upload`（multipart 字段 `file`，头 `X-Tenant-Id: bard-storage`、`Push-ID: <pushId>`），返回的 URL 填入 `inner[0][3] = [[[url], filename], ...]`。单文件上限 8MB，失败静默跳过。

---

## 2. 错误分类与冷却

`classifyGeminiWebError(status, body)`：

| 条件 | 分类 |
|---|---|
| HTTP 401/403、`1016`、`unauthenticated`、`session/cookie expired` | `token_expired` |
| `1037`、`429`、`usage limit`、`quota`、`rate limit`、`resource_exhausted` | `quota_limited` |
| `1060`、`location_rejected`、`temporarily blocked` | `fatal` |
| `1050` / `1052`、`model inconsistent/header invalid/unavailable` | `fatal` |
| `1013`、`temporary error` | `transient` |
| `safety` / `blocked` / `prohibited` / `content filter` / `policy` | `content_blocked` |
| 上下文超长、400/404/413/422 | `fatal` |
| 529、`concurrency` | `concurrency_limited` |
| 5xx | `upstream_error` |

`geminiWebCooldownMs()`：优先 `parseUpstreamQuotaCooldownMs`；`1037`/quota → 30 分钟，429 → 15 分钟，`1060` → 60 分钟，401/403 → 5 分钟，默认 1 分钟。

---

## 3. 生命周期与刷新

- `ensureReadyForChat(account)` → `ensureGeminiWebReady()`：
  - 距离上次 `lastRotateAt` 超过 30 分钟时先调用 RotateCookies 轮换 `__Secure-1PSIDTS`（失败非 401 则忽略）；
  - 缺少 `at/bl/fsid` 或距 `lastInitAt` 超过 20 分钟时 GET `/app` 刷新令牌；
  - 返回更新后的 credentials 或 `null`（无变化）。
- `refreshCredentials(account)` → `refreshGeminiWebCredentials()`：强制 RotateCookies + GET `/app`，供网关 401 重试与调度器主动刷新使用。
- 调度器 `shouldProactivelyRefreshAccount('gemini', account)`：`lastRotateAt` 超过 30 分钟或 `lastInitAt` 超过 20 分钟返回 true。
- 网关 `tryRefreshToken()` / 聊天前 `ensureReadyForChat()` 都经 `refreshMutex.runExclusive(accountId)` 单飞，指纹包含 `cookieHeader/at/lastInitAt`。
- 续期徽标：`evaluateAccountRenewal()` 返回 `Cookie 会话`（有 Cookie）/ `缺 Cookie`（`missing_material`）；`channelSupportsRefresh = hasCookie`。

---

## 4. 落地文件清单

| 文件 | 作用 |
|---|---|
| `src/channels/gemini-web-shared/core.js` | Cookie 解析/合并、/app 初始化、RotateCookies、StreamGenerate 构造、batchexecute RPC、模型/配额/用量解析、错误分类 |
| `src/channels/gemini/index.js` | `createGeminiChannel(transport)` pod：meta、`ensureReadyForChat`、`prepareChatRequest`、`refreshCredentials`、`syncModels`、`executeActivity('get_balance')` |
| `src/core/protocol/stream-translator.js` | `parseGeminiWebStream()` + `upstreamProtocol === 'gemini-web'` 分发 |
| `src/core/egress/account-transport.js` | `sendRawHttp()` 支持 `maxHeaderSize` 选项 |
| `src/routes/proxy-gateway.js` | `streamPrepared()` 保留字符串/表单体与 `Accept` 头；指纹与 401 刷新支持 `cookieHeader`；调试日志脱敏 `at=` |
| `src/routes/admin-channels.js` | 创建/PATCH/导入/导出凭据解析（`parseGeminiWebSessionInput`）；PATCH 替换 Cookie 时保留 `language/endpoint/rotateUrl/uploadUrl` 并清理缓存令牌 |
| `src/core/auth/remote-login-manager.js` | token 直录分支（Cookie 字符串 / Cookie JSON / sessionJson）与身份去重键（`psid`） |
| `src/db/repos/account-repo.js` | 续期徽标 `Cookie 会话` |
| `src/core/scheduler/channel-scheduler.js` | 主动刷新规则（30 分钟轮换 / 20 分钟初始化） |
| `src/core/scheduler/activity-catalog.js` | `get_balance` 活动描述 |
| `src/core/importer/legacy-importer.js` | provider/endpoint 识别（`gemini` / `gemini-web` / `gemini.google.com`），Cookie 字段导入 |
| `src/db/repos/credit-token-ratios.js` | 计费档案文案 |
| `src/core/disguise/version-sync.js` | `CLIENT_VERSION_DEFAULTS.gemini`（手动，无公开探测源）、`geminiCli`（0.74.0，保留 npm 探测） |
| `src/core/disguise/protocol-sync-manager.js` | `BUILTIN_CLIENT_CATALOG`：`gemini`（autoProbe false）、`geminiCli`（autoProbe true） |
| `src/core/disguise/disguise-audit.js` | `resolveArtifactUrl('gemini')` 返回显式跳过；`geminiCli` 仍解析 npm tarball |
| `web/src/components/AccountsTab.vue` + `dist/web/assets/index-BFEKiyvp.js` | Gemini Web Cookie 登录表单与 `language` 字段 |
| `scripts/smoke-test.mjs` | test 88（Antigravity + CloudCode）、test 91（Gemini Web 全链路） |

---

## 5. 已知限制

- 真实 Google 账号的 StreamGenerate 与 GetUserStatus 响应以实网游客会话与 mock 验证；账号级响应（真实 `at`、模型列表、配额）结构同源，但首次上线建议先用单个测试账号跑 `get_balance` 验证。
- 不使用对话历史续写（每次请求无状态单轮），多轮上下文通过 `flattenGeminiWebMessages()` 拼进提示词，受 24K 字符预算限制。
- Gemini Web 无原生工具调用与图片生成回传；工具调用通过提示词标记协议模拟，`data:` 图片输入经上传端点转存。
- `gemini` 无公开安装包/版本源，`version-sync` 跳过探测；`geminiCli` 作为 CloudCode 参考客户端继续跟踪 `@google/gemini-cli` npm 版本。
- 端点白名单 fail-closed（仅 `gemini.google.com` / `content-push.googleapis.com` / `accounts.google.com`），测试环境允许 `127.0.0.1/localhost` 覆盖。
