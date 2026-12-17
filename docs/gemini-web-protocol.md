# Gemini Web（gemini.google.com 网页客户端）协议逆向分析

> 目标：`gemini` 分舱 = **Gemini 网页客户端反代**（gemini.google.com 官方网页版），不是 Gemini CLI / Cloud Code Assist（CLI 协议仍保留在 `antigravity` 与 `src/channels/cloudcode-shared/`，`version-sync` 中以 `geminiCli` key 继续跟踪 CLI 版本）。
> 参考实现：`HanaokaYuzu/Gemini-API`（gemini-webapi 2.1.1）、`Sophomoresty/gemini-web2api`、`zexadev/gemini-web2api-go`（4.36.0，含实网抓包与测试），以及本会话对 `https://gemini.google.com/app` 的实网抓包（guest 会话）。
> 本文只记录端点、字段与结构，不包含任何 Cookie / token / 账号数据。

---

## 1. 协议总览

| 用途 | 端点 | 方法 |
|---|---|---|
| 初始化 / 获取会话令牌 | `https://gemini.google.com/app`（多账号 `/u/N/app`） | GET |
| 流式对话 | `https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`（多账号 `/u/N/...`） | POST form |
| RPC 批处理 | `https://gemini.google.com/_/BardChatUi/data/batchexecute`（多账号 `/u/N/...`） | POST form |
| Cookie 轮换 | `https://accounts.google.com/RotateCookies` | POST JSON |
| 文件上传（两步 resumable） | `https://push.clients6.google.com/upload/`（`?authuser=N`） | POST（start → finalize） |
| 文件上传（单次兜底） | `https://content-push.googleapis.com/upload` | POST multipart |
| 游客 preflight | `https://www.google.com` | GET |

所有请求带浏览器 UA（`buildGeminiWebUserAgent()`，Chrome 主版本取自 `getDynamicClientVersion('chrome', ...)`），Cookie 头来自账号凭据的 `cookieHeader`（`__Secure-1PSID` / `__Secure-1PSIDTS` / `SAPISID` 等）。带登录 Cookie 时，`/app`、StreamGenerate、batchexecute、上传都附带 Google 应用层签名：

```
Authorization: SAPISIDHASH <unixTs>_<hex(sha1("<unixTs> <SAPISID> https://gemini.google.com"))>
```

多号登录（同一份 Cookie 里多个 Google 账号）靠**路径** `/u/N` 选择账号（`geminiWebBaseForCreds`）；`X-Goog-AuthUser: N` 与 `Referer /u/N/app` 同步对齐（实测 Header 本身被忽略）。

### 1.1 初始化 GET /app

请求头按浏览器地址栏导航设置：`Accept: text/html,application/xhtml+xml,...`、`Upgrade-Insecure-Requests: 1`、`Sec-Fetch-Dest: document`、`Sec-Fetch-Mode: navigate`、`Sec-Fetch-Site: none`，并带 `Cookie` 与 `Authorization: SAPISIDHASH`。

响应 HTML（约 900KB）内嵌 `WIZ_global_data`，正则提取：

| 字段 | 含义 | 用于 |
|---|---|---|
| `"SNlM0e":"..."` | access token / XSRF（`at`） | StreamGenerate / batchexecute 表单的 `at` |
| `"cfb2h":"..."` | 前端 build label（`bl`） | URL 参数 `bl`；形状校验 `boq_[a-z0-9-]+_YYYYMMDD.NN_pN`，不合法则忽略 |
| `"FdrFJe":"..."` | session id（`f.sid`） | URL 参数 `f.sid` |
| `"TuX5cc":"..."` | 界面语言（`hl`，默认 `en-US`） | URL 参数 `hl` |
| `"qKIAYe":"..."` | 上传 Push-ID（默认 `feeds/mcudyrk2a4khkz`） | 上传请求头 `Push-ID` |
| `"Ylro7b":"..."` | 上传客户端上下文（pctx） | 上传请求头 `X-Client-Pctx` |

> **关键坑**：`/app` 的响应头约 30.7KB，Node `https.request` 默认 `maxHeaderSize=16384` 会抛 `HPE_HEADER_OVERFLOW`（undici `fetch` 同样 `HeadersOverflowError`）。`AccountTransport.sendRawHttp()` 已支持 `maxHeaderSize` 选项（上限 1MB），初始化请求固定传 `131072`。
>
> **登录态判定**：游客会话没有 `SNlM0e`，`at` 传空串即可调用 StreamGenerate；带 Cookie 却拿不到 `SNlM0e` 说明 Google 返回了匿名页面，视为 Cookie 失效（抛 401）。HTTP 3xx 重定向到 `accounts.google.com`（缺 `OSID`）或 `www.google.com/sorry`（风控）会给出对应报错（`describeAppRedirect`）。
>
> **XSRF 自愈**：上游 HTTP 400 且响应体含 `"xsrf"`（形如 `[["er",null,null,400,[[{"48448350":["xsrf",1]}]]]]`）表示缓存的 `at` 过期/失效 → 作废缓存重新 `/app` 取 token 后重试一次（不消耗重试预算）。`isGeminiWebXsrfError()` + 分类为 `token_expired` 触发网关 `refreshCredentials` 重试。

### 1.2 Cookie 与轮换

- 认证 Cookie：`__Secure-1PSID`（必需）、`__Secure-1PSIDTS`（短效、约 30 分钟寿命、可轮换）、`SAPISID`（SAPISIDHASH 签名必需）。
- 轮换：`POST https://accounts.google.com/RotateCookies`，头 `Accept: */*`、`Content-Type: application/json`、`Origin: https://accounts.google.com`、`Referer: https://accounts.google.com/RotateCookiesPage?og_pid=658&rot=3&...`、`Cache-Control: no-cache`、`Pragma: no-cache`、`Sec-Fetch-Dest: empty`、`Sec-Fetch-Mode: cors`、`Sec-Fetch-Site: same-origin`、`User-Agent`，体 `[000,"-0000000000000000000"]`（故意不是严格 JSON）。
  - **Cookie 子集**：只发送 `__Secure-1PSID` + `__Secure-1PSIDTS`（`geminiWebCookieSubset`）；多带其它 Cookie（Chrome DBSC 等）会 401。
  - 响应 `Set-Cookie` 返回新的 `__Secure-1PSIDTS` 及轮换的 `*SIDCC`。
  - HTTP 401/403 表示 Cookie 失效（抛 `token_expired`，`status=401`）。
  - HTTP 429 响应体形如 `)]}'` + `[["identity.hfcr",600],["di",12]]`：解析回退秒数（夹取 60–3600s）写入 `rotateBackoffUntil`（`parseGeminiWebRotateRetryAfterMs`）。
  - 轮换节奏：PSIDTS 约 30 分钟过期，按参考客户端 10 分钟一次（`ROTATE_INTERVAL_MS`），最小间隔 60s（`GEMINI_WEB_ROTATE_MIN_INTERVAL_MS`），429 退避期内跳过。
  - 凭据持久化字段：`lastRotateAt` / `lastRotateAttemptAt` / `lastRotateOkAt` / `rotateBackoffUntil` / `lastInitAt` / `pctx` / `authUser`。
- **Set-Cookie 吸收**：StreamGenerate、`/app`、`batchexecute` 每个响应都可能刷新 `SIDCC` / `__Secure-1PSIDCC` / `__Secure-3PSIDCC` / `__Secure-1PSIDTS`，必须合并并写回账号，否则会话 1–2 小时就失效。
  - `absorbGeminiWebSetCookies()`：先合并（`mergeGeminiWebSetCookies()` 不会让 `Max-Age=0` / 过期删除指令清掉受保护认证 Cookie），再做身份守卫——`SAPISID|__Secure-1PSID`（`geminiWebCookieIdentity()`）发生变化则整包丢弃，防止串号。
  - 网关 `absorbUpstreamCookies()` 在流式响应头与 Path C JSON 响应后调用 pod 的 `absorbUpstreamResponse()` 并写回 `accountRepo`。
- 凭据解析接受：原始 Cookie 字符串、浏览器导出的 Cookie JSON 数组（`[{name,value,domain,expires}]`）、Cookie 对象、`sessionJson` 嵌套 JSON；过滤非 `.google.com` 域与过期项，仅保留 Google 相关 Cookie。

### 1.3 StreamGenerate 请求

URL 参数：`hl=<language>&_reqid=<reqid>&rt=c&bl=<bl>&f.sid=<fsid>`（`_reqid` 每次 +100000）。

请求头：

```
Accept: */*
Accept-Language: en-US,en;q=0.9
Content-Type: application/x-www-form-urlencoded;charset=UTF-8
Origin: https://gemini.google.com
Referer: https://gemini.google.com/app（多账号 /u/N/app）
X-Same-Domain: 1
X-Goog-AuthUser: 0（多账号 N）
User-Agent: <Chrome UA>
Authorization: SAPISIDHASH <ts>_<hex>（有 Cookie 与 SAPISID 时）
x-goog-ext-525001261-jspb: [1,null,null,null,"<model_hex>",null,null,0,[4,5,6,8],null,null,<capacity_tail>,null,null,<mode>,<think>,"<HEADER_UUID>"]
x-goog-ext-73010989-jspb: [0]
x-goog-ext-73010990-jspb: [0,0,0]
x-goog-ext-525005358-jspb: ["<SESSION_UUID>",1]
Cookie: ...
```

- `capacity_tail`：`capacity_field == 13` 时为 `null,<capacity>`，否则为 `<capacity>`。
- **Header 压过 payload**：服务端实际读 header 下标 14（`mode`）与 15（`think`）；只填 `inner[80]=2` 而 header 留最小形式会没有思考链。下标 14 与 `inner[79]` 同值，下标 15 与 `inner[80]` 同值。
- 下标 16 的 `<HEADER_UUID>` 与 `inner[59]` 是**两个不同的 UUID**；与 `inner[59]` 相同的是 `x-goog-ext-525005358-jspb` 里的那个。
- `model == 0` 的匿名最小模型头为 `[1,null,null,null,"<hex>",...]`；batchexecute 的模型头则是在 `[1,null,null,null,null,...,null]` 末尾追加 `sessionId`。

表单体：`at=<SNlM0e>&f.req=<urlencoded JSON [null, JSON.stringify(inner_req_list)]>`。

`inner_req_list` 固定 **99** 项（`GEMINI_WEB_INNER_SLOTS`；浏览器发 97–98 槽，81 槽会截断 `inner[80]`）：

| 索引 | 值 |
|---|---|
| 0 | `[prompt, 0, null, req_file_data, null, null, 0]` |
| 1 | `[language]` |
| 2 | `['','','',null,null,null,null,null,null,'']`（对话元数据；续接会话时 `[cid,rid,rcid,...]`） |
| 6 | `[1]`（匿名抓包为 `[0]`，登录/扩展思考抓包为 `[1]`；mode 8 槽位覆盖为 `[1]`） |
| 7 | `1`（流式） |
| 10 | `1` |
| 11 | `0` |
| 17 | `[[0]]`（会话内轮次索引，新会话恒 0） |
| 18 | `0` |
| 27 | `1` |
| 30 | `[4]`（mode 8 槽位覆盖为 `[]`） |
| 41 | `[1]` |
| 45 | `1`（临时对话，仅登录态且 `store:false`；`inner[49]=40` 时上游忽略） |
| 49 | 无挂起槽 / 媒体工具槽：40=防挂起；14=生图、21=音乐、2=画布/视频（工具模式覆盖） |
| 53 | `0` |
| 55 | 媒体工具时 `[[toolOption]]`（如 64=GIF）或视频画幅 `[[16]]`(16:9) / `[[17]]`(9:16) |
| 59 | 会话 UUID（大写） |
| 61 | `[]` |
| 68 | `1`（mode 8 槽位覆盖为 `2`） |
| 79 | `mode`（由模型路线决定：Flash/3.8=1、Pro/Neon=3、Flash-Lite/Auto=6、Carbon/Argon=8；匿名用 `anonMode` 覆盖：Flash 匿名→6、Flash-Lite 匿名→1） |
| 80 | `thinkWire`：`1` 普通、`2` 扩展思考（High）、`4` 中等档 |
| 83 | mode 8 时为 `1` |
| 91 | `0`（mode 8 时为 `1`） |
| 96 | `thinkWire !== 1 ? 1 : 0`（mode 8 时为 `1`） |
| 98 | mode 8 时为 `1` |

无挂起槽规则（`applyGeminiWebNoHangSlots`）：

- mode 8（4 Carbon/Argon）：强制 `applyGeminiWebMode8Slots`（`inner[6]=[1]`、`30=[]`、`49=40`、`68=2`、`83=1`、`91=1`、`96=1`、`98=1`）。
- 付费号（`tier > 1`，`jSf9Qc` 首项）：登录态、mode 1/6、思考档为普通（`thinkWire === 1`）→ `inner[49]=40`（防时不时挂起；免费号不补，补了临时对话失效）。
- mode 3（Neon/Pro）：登录态即 `inner[49]=40`（匿名带 49=40 会 0.2s 空响应）。
- Workspace 号（`tier = -1`，`jSf9Qc` 1007）：登录态、mode 3/8 强制 `inner[49]=0`（带 40 会 100% 回 1061「Gemini isn't available for your account」）。
- 思考档非普通时不补 49（保持 High；带了反而回报普通档）。

模型头由 `buildGeminiWebModelHeader(modelHex, capacityTail, mode, { mode, think, uuid })` 构造；非 uuid 模式保留旧版最小形态。

### 1.4 StreamGenerate 响应

响应以 `)]}'` 开头，之后是**帧序列**：每帧前有长度标记（`<n>\n`，按 UTF-16 code units 计），后接 JSON 数组；顶层数组元素形如：

```json
["wrb.fr", null, "<inner json string>", null, null, ...]
```

`inner json` 结构：

```json
[null, ["c_<cid>", "r_<rid>"], metadataObj, null, [candidate...], ..., 25: "<context token>", ..., 31: true?, ..., 42: "<服务端自报模型名>"]
```

candidate（`inner[4][i]`）：

| 索引 | 含义 |
|---|---|
| 0 | `rcid` |
| 1[0] | 文本（若匹配 `googleusercontent.com/card_content/<n>` 则改读 `22[0]`） |
| 8[0] | indicator：`1` 生成中，`2` 完成 |
| 12 | 富内容块：`12[4][]` 视频轮播数据、`12[1][]` 网页图片数据；引用在字段 43 |
| 22[0] | 卡片内容兜底文本 |
| 37[0][0] | 思考过程（reasoning） |
| 42 | 服务端实际使用的模型显示名（如 `"4 Hydrogen"`）；也可用 `\"<16hex>\"\,null,null,\"<name>\"` 正则兜底（`extractGeminiWebUpstreamModel`） |

- 文本管线（`geminiWebCleanText`）：
  1. 生成式 UI 组件标签在**代码围栏外**渲染为 Markdown（流式时扣住未闭合块与末尾可能的半截开标签）；`Gemini Web` 组件标签：`<Sequence>`/`<Steps>`（`<Step title subtitle>`）、`<Carousel>`（`<Video component_placeholder_id="youtube_video_N"/>`）、`<ElicitationsGroup>`（`<Elicitation label/>`）、`<FollowUp label/>`、`<TemplateWidget templateName="checklist|component_library">`、`<Timeline>`（`<TimelineEvent title time>`）、`<Image src="image_agent_tag_N|image_generation_content/N" caption alt/>`；结构不完整的块原样保留。
  2. 去掉生图 / 动作卡占位链 `http://googleusercontent.com/image_generation_content/N` 与 `action_card_content/N`（流式时扣住末尾半截前缀）。
  3. 去掉 `googleusercontent.com/...` 附件占位链接（`GEMINI_WEB_ARTIFACTS_RE`）。
  4. 剥离代码产物块 ```` ```(python|javascript|text)?code_(reference|stdout)&code_event_index=N\n...``` ````；整条回复都是产物时只把开围栏标记降级为普通 ```` ```python ```` 保留内容。
  5. 剥离代码围栏外的 `[cite: N]` / `[cite_start]` / `[cite_end]`。
  6. 去掉流尾闪烁转义 `\\+[`*_~].*$`；首尾 trim。
- 流式 delta：`state.emitted` 追踪已发文本；新文本以旧文本为前缀则取增量。前缀失配时 `geminiWebResyncOffset` 对齐续发：公共前缀 → 改写段 ≤512 码点用编辑距离对齐（`geminiWebAlignPrefix`）→ 更长时以最后 64 字节为锚点在剩余文本中找最接近原长度的位置 → 还找不到按 `min(want, len(rest))` 截断；始终落在 UTF-8 码点边界。**已发出的内容不回退**，只从对齐点之后续发。
- 流尾不稳定前缀（`geminiWebTrimUnstableTrailingLink`）：未完成的 `[url](url)` 自动链接 / `[https://...` / 裸 `https://...` / 半截 `[cite` 标记在非收尾帧先扣住，收尾帧（indicator 2 / `inner[25]` 出现 / 流结束）统一 flush。
- 完成判定：candidate indicator `== 2`，或 `inner[25]` 出现 context token（final chunk）。
- **失败话术**：`inner[31]` 为 `true` 或非 0 数字 = 上游出错固定话术回复（非模型正文），在吐出正文前转为 `error`（503 / `1155`）以便网关重试；正常拒答与正常回答不带该位。
- **空响应判断**：以「有无内容帧」为准，不能用 `BardErrorInfo` 存在与否判断——正常结束帧也带 `1096`（会话未持久化）。具体错误码用 `hasGeminiWebBardErrorCode()` 按码匹配（正则 `BardErrorInfo\\?",\[(\d+)`）。
- 错误码位于 `item[5][2][0][1][0]`：`1013` 临时错误、`1037` 用量上限、`1050` 模型与上下文不一致、`1052` 模型头无效、`1060` IP 临时封禁、`1061` 账号不可用、`1100` 附件拒绝、`1155` 空响应瞬时拒绝、`1016` 未认证。
- 解析实现：`parseGeminiWebStream()`（`src/core/protocol/stream-translator.js`，`upstreamProtocol: 'gemini-web'`）使用括号配对扫描器（字符串/转义感知）提取帧，不依赖长度标记的计数约定；同样扫描器也用于 batchexecute 非流式响应（`GeminiWebFrameParser`）。`options.onUpstreamModel(name)` 回调可用于发现静默降级。

### 1.5 batchexecute RPC

URL 参数：`rpcids=<id,...>&hl=<lang>&_reqid=<n>&rt=c&source-path=/app|/usage&bl=<bl>&f.sid=<fsid>`。

请求头：同表单头 + `Authorization: SAPISIDHASH` + `X-Goog-AuthUser` + `Referer /app` + `x-goog-ext-525001261-jspb: [1,null,null,null,null,...,"<SESSION_UUID>"]`、`x-goog-ext-73010989-jspb: [0]`、`x-goog-ext-73010990-jspb: [0,0,0]`。

表单体：`at=<at>&f.req=<urlencoded [[[rpcid, payloadJsonString, null, "generic"]]]>`。

响应帧元素 `["wrb.fr", "<rpcid>", "<body json string>", ...]`；`part[5][0] === 7` 表示未认证/拒绝。响应同样会 `Set-Cookie`，`geminiWebBatchExecute()` 返回吸收后的 `cookieHeader`。

使用的 RPC id：

| RPC | 用途 | 响应要点 |
|---|---|---|
| `otAQ7b` | GetUserStatus：账号状态 + 模型列表 | `body[14]` 状态码（1000 可用 / 1016 未认证 / 1060 地区不支持…）；`body[15]` 模型数组（`[0]` hex id、`[1]/[10]` 分类名、`[11]/[19]` 显示名、`[12]/[2]` 描述、`[17]` 或 `[9]` model_number）；`body[16]` tier_flags、`body[17]` capability_flags → `computeGeminiWebCapacity()` |
| `qpEbW` | CheckGeminiQuota | Flash payload `[[[1,11],[2,11],[6,11]]]`，Pro payload `[[[1,4],[6,6],[1,15]]]`；`body[0][]` 每项 `[0]` quota id 列表、`[0][1]` action id、`[2]` usage%、`[3][0]` 重置时间戳、`[4]` total、`[5]` remaining |
| `jSf9Qc` | GetUsageInfo（`source-path=/usage`） | 体 `[tierId, [[remaining, used_ratio, kind, [[resetSec,nanos]], null, null, capacity], ...], overageFlag]`。tier：1 FREE / 2 PRO / 3 ULTRA / 4 PLUS / 6 ULTRA；Workspace 号回 `BardErrorInfo 1007` → `-1`。kind：1=5h 窗口、2=weekly 窗口、6=AI credits（无重置窗口；`null` 按 0、`index 5` 是 now+24h 不是重置时间；兼容旧 metric 3 语义）。桶容量/已用比例/重置时间放入 `bucket` |
| `aPya6c` | CheckQuota（附加配额） | `body[0]` is_blocked、`body[1]` usage_level(0–1)、`body[2][0]` reset_ts → `fetchGeminiWebExtraQuota()` |
| `GPRiHf` | GetAbuseStatus | `body[1]` 为风控信息：`body[1][1]` 原始状态（`status_code = raw // 1_000_000`）、`body[1][3][1]` 信号；空即 clean → `fetchGeminiWebAbuseStatus()` |

容量推导（`computeGeminiWebCapacity`）：`21∈tier → (1,13)`；`22∈tier → (2,13)`；`115∈cap → (4,12)` Plus；`16∈tier 或 106∈cap → (3,12)`；`8∈tier 或 19∈cap → (2,12)`；否则 `(1,12)`。

### 1.6 模型发现与解析

- `syncModels()` 调用 GetUserStatus，过滤 `isAvailable !== false`，输出 `modelId`（如 `gemini-auto` / `gemini-flash`）、`upstreamId`（hex id）、别名（含 `gemini/<modelId>` 与 hex id）、`capabilities.geminiWeb = { hexId, modelNumber, capacity, capacityField }`。
- `prepareChatRequest()` 优先从 `modelCapabilities.geminiWeb` 还原 hex 模型头（模型目录同步写入），否则用 `_discoveredModels` 按 id/别名/显示名/模糊匹配解析；都缺失时回退 `gemini-auto`（hex `cf41b0e0dd7d53e5`，model_number 6）。解析时附带 `mode` 与 `anonMode`（匿名映射表）。
- 首次可用前可用内置种子模型（6 个：Auto / Gemini Flash / Flash-Lite / Pro / 4 Hydrogen / 4 Carbon）。
- 已知服务端模型 hex（来自 `otAQ7b` 清单与实网抓包）：Flash 3.6 `fbb127bbb056c959`（mode 1，匿名 6）；Flash-Lite 3.5 / Auto `cf41b0e0dd7d53e5`（mode 6，匿名 1）；4 Hydrogen/3.8 Flash `56fdd199312815e2`（mode 1）；4 Carbon/Argon `95a4c0abcba24364`（mode 8，付费专属）；4 Neon/3.1 Pro `e6fa609c3fa255c0`（mode 3，付费专属）。

### 1.7 工具调用（无原生 function calling）

Gemini Web 没有 OpenAI 式 function-calling 接口。与豆包 Web 相同的做法：当请求带 `tools` 时把工具清单与历史压缩为带 `cph_tool_calls_<hex>` 标记的指令（`buildGeminiWebToolTurn`，说明不限制工具调用次数/预算），把模型输出解析回 `tool_call` canonical 事件；无工具时直接透传文本。

### 1.8 文件输入与长上下文

- **两步 resumable 上传**（`uploadGeminiWebFile`，对齐浏览器抓包）：
  1. `POST https://push.clients6.google.com/upload/`（多号 `?authuser=N`）：头 `Content-Type: application/x-www-form-urlencoded;charset=UTF-8`、`X-Goog-Upload-Command: start`、`X-Goog-Upload-Protocol: resumable`、`X-Goog-Upload-Header-Content-Length`、`X-Goog-Upload-Header-Content-Type`，通用头 `Origin`、`Referer https://gemini.google.com/`、`X-Tenant-Id: bard-storage`、`Push-ID`、`X-Client-Pctx`（`Ylro7b`）、`Accept: */*`、`Sec-Fetch-*`、`Cookie`、`Authorization: SAPISIDHASH`；体为纯文本 `File name: <name>`。响应头 `x-goog-upload-url`。
  2. `POST <x-goog-upload-url>`：头 `Content-Type: <mime>`、`X-Goog-Upload-Command: upload, finalize`、`X-Goog-Upload-Offset: 0`，体为文件字节；响应体即引用路径（以 `/` 开头，形如 `/contrib_service/ttl_1d/...`）。
  - 兜底：保留单次 multipart 到 `content-push.googleapis.com/upload`（`X-Tenant-Id` + `Push-ID`）。
- **请求载荷形状**：`inner[0][3] = [[[ref, kind, null, mime], name, null×6, [0]], ...]`（`buildGeminiWebAttachmentRefs`）；kind：1=图片、2=视频、3=普通文件、4=音频。匿名上传成功但对话里引用会被回 1100，所以附件必须登录态，匿名请求带附件直接报错。
- **限制**：最多 10 个附件（`GEMINI_WEB_MAX_ATTACHMENTS`）、总量 50MiB（`GEMINI_WEB_MAX_ATTACHMENT_BYTES`）、单文件 25MiB（`GEMINI_WEB_MAX_SINGLE_ATTACHMENT_BYTES`）；模型实际能看到的附件总预算约 16 万字节（上游固定 ~260KB 中的可见窗口）。
- **输入来源**：`image_url` / `input_image` 与 `file` / `input_file` 的 `data:` URL（base64 或 URL-encoded），MIME 可由字节签名推断（`detectGeminiWebMime`）。
- **长上下文转附件**：请求体约 13 万 UTF-8 字节封顶，超了从尾部静默截断（正好吃掉最新提问）。登录态下 `prompt` 超过 `GEMINI_WEB_MAX_PROMPT_BYTES`（128000）时，把整段历史上传为 `message.txt` 附件，prompt 换成短指令 `buildGeminiWebContextFilePrompt`（说明附件是当前对话状态、直接回答最新提问、最新提问 ≤ 预算/6 夹在 4–16KB 时内联，否则让模型读文件末尾）；匿名超长直接 413。

---

## 2. 错误分类与冷却

`classifyGeminiWebError(status, body)`（顺序敏感：具体码先于 HTTP 状态判断）：

| 条件 | 分类 |
|---|---|
| `400` 且响应体含 `xsrf`（`isGeminiWebXsrfError`） | `token_expired` |
| `1061` / `isn't available for your account` | `fatal`（不重试） |
| `1100`（`BardErrorInfo` 或 code） | `content_blocked` |
| HTTP 401/403、`1016`、`unauthenticated`、`session/cookie expired` | `token_expired` |
| `1037`、`429`、`usage limit`、`quota`、`rate limit`、`resource_exhausted` | `quota_limited` |
| `1060`、`location_rejected`、`temporarily blocked` | `fatal` |
| `1050` / `1052`、`model inconsistent/header invalid/unavailable` | `fatal` |
| `1013` / `1155`、`temporary error` | `transient` |
| `safety` / `blocked` / `prohibited` / `content filter` / `policy` | `content_blocked` |
| 上下文超长、400/404/413/422 | `fatal` |
| 529、`concurrency` | `concurrency_limited` |
| 5xx | `upstream_error` |

`geminiWebCooldownMs()`：优先 `parseUpstreamQuotaCooldownMs`；`1037`/quota → 30 分钟，429 → 15 分钟，`1060` → 60 分钟，401/403 → 5 分钟，默认 1 分钟。

---

## 3. 生命周期与刷新

- `ensureReadyForChat(account)` → `ensureGeminiWebReady()`：
  - 距离上次轮换尝试（`lastRotateAttemptAt ?? lastRotateAt`）超过 10 分钟、不在 `rotateBackoffUntil` 内且距上次尝试 ≥60s 时先调用 RotateCookies 轮换 `__Secure-1PSIDTS`；401 抛出，429 写入退避，其它错误忽略并记尝试时间；
  - 缺少 `at/bl/fsid` 或距 `lastInitAt` 超过 20 分钟时 GET `/app` 刷新令牌（同时吸收 `Set-Cookie` 与 `pctx`/`pushId`，校验 `bl` 形状）；
  - 返回更新后的 credentials 或 `null`（无变化）。
- `refreshCredentials(account)` → `refreshGeminiWebCredentials()`：强制 RotateCookies + GET `/app`，供网关 401/XSRF 重试与调度器主动刷新使用。
- 调度器 `shouldProactivelyRefreshAccount('gemini', account)`：距 `lastRotateAt` 超过 10 分钟（且不在 `rotateBackoffUntil` 内）或 `lastInitAt` 超过 20 分钟返回 true。
- 网关 `tryRefreshToken()` / 聊天前 `ensureReadyForChat()` 都经 `refreshMutex.runExclusive(accountId)` 单飞，指纹包含 `cookieHeader/at/lastInitAt`。
- 档位（`jSf9Qc` tier）在 pod 内按 `accountId|cookieIdentity` 缓存（已知档位 12h、未知 10m），并持久化到凭据 `_tier/_tierAt`，用于无挂起槽判定。
- 续期徽标：`evaluateAccountRenewal()` 返回 `Cookie 会话`（有 Cookie）/ `缺 Cookie`（`missing_material`）；`channelSupportsRefresh = hasCookie`。

---

## 4. 落地文件清单

| 文件 | 作用 |
|---|---|
| `src/channels/gemini-web-shared/core.js` | Cookie 解析/子集/身份守卫/吸收、/app 初始化与重定向/XSRF 判定、RotateCookies（子集+429 退避）、StreamGenerate 99 槽构造、batchexecute RPC、模型/配额/用量/附加配额/风控解析、两步上传、错误分类 |
| `src/channels/gemini/index.js` | `createGeminiChannel(transport)` pod：meta、`ensureReadyForChat`、async `prepareChatRequest`（附件上传/长上下文转附件/档位/思考档）、`absorbUpstreamResponse`、`refreshCredentials`、`syncModels`、`executeActivity('get_balance')` |
| `src/core/protocol/stream-translator.js` | `parseGeminiWebStream()`（resync、文本清理、UI 组件 Markdown 渲染、`inner[31]`、BardErrorInfo、上游模型）+ `upstreamProtocol === 'gemini-web'` 分发 |
| `src/core/egress/account-transport.js` | `sendRawHttp()` 支持 `maxHeaderSize` 选项 |
| `src/routes/proxy-gateway.js` | `await pod.prepareChatRequest(...)` / `buildPrepared` 异步化；`absorbUpstreamCookies()` 在流式与 Path C 响应后吸收 Set-Cookie 并写回账号；`streamPrepared()` 保留字符串/表单体与 `Accept` 头；指纹与 401 刷新支持 `cookieHeader`；调试日志脱敏 `at=` |
| `src/routes/admin-channels.js` | 创建/PATCH/导入/导出凭据解析（`parseGeminiWebSessionInput`）；`await pod.prepareChatRequest`；PATCH 替换 Cookie 时保留 `language/endpoint/rotateUrl/uploadUrl/uploadStartUrl/email` 并清理缓存令牌/轮换时间/档位缓存 |
| `src/core/auth/remote-login-manager.js` | token 直录分支（Cookie 字符串 / Cookie JSON / sessionJson）与身份去重键（`psid`） |
| `src/db/repos/account-repo.js` | 续期徽标 `Cookie 会话` |
| `src/core/scheduler/channel-scheduler.js` | 主动刷新规则（10 分钟轮换 + 退避 / 20 分钟初始化） |
| `src/core/scheduler/activity-catalog.js` | `get_balance` 活动描述 |
| `src/core/importer/legacy-importer.js` | provider/endpoint 识别（`gemini` / `gemini-web` / `gemini.google.com`），Cookie 字段导入 |
| `src/db/repos/credit-token-ratios.js` | 计费档案文案 |
| `src/core/disguise/version-sync.js` | `CLIENT_VERSION_DEFAULTS.gemini`（手动，无公开探测源）、`geminiCli`（0.74.0，保留 npm 探测） |
| `src/core/disguise/protocol-sync-manager.js` | `BUILTIN_CLIENT_CATALOG`：`gemini`（autoProbe false）、`geminiCli`（autoProbe true） |
| `src/core/disguise/disguise-audit.js` | `resolveArtifactUrl('gemini')` 返回显式跳过；`geminiCli` 仍解析 npm tarball |
| `web/src/components/AccountsTab.vue` + `dist/web/assets/index-BFEKiyvp.js` | Gemini Web Cookie 登录表单与 `language` 字段 |
| `scripts/smoke-test.mjs` | test 88（Antigravity + CloudCode）、test 91（Gemini Web 全链路）、test 92（对照参考实现的协议一致性） |

---

## 5. 已知限制

- 真实 Google 账号的 StreamGenerate 与 GetUserStatus 响应以实网游客会话、公开抓包样本与 mock 验证；账号级响应（真实 `at`、模型列表、配额）结构同源，但首次上线建议先用单个测试账号跑 `get_balance` 验证。
- 不使用对话历史续写（每次请求无状态单轮），多轮上下文通过 `flattenGeminiWebMessages()` 拼进提示词，受 24K 字符预算限制；超长时转 `message.txt` 附件。
- Gemini Web 无原生工具调用与图片生成回传；工具调用通过提示词标记协议模拟，`data:` 图片输入经上传端点转存。媒体生成工具（生图/音乐/视频/画布）的产物取回链路尚未接入（`inner[49]` 与 `inner[55]` 槽位已保留）。
- 模型用途降级检测仅通过 `onUpstreamModel` 回调暴露，尚未据此触发账号/模型熔断。
- `gemini` 无公开安装包/版本源，`version-sync` 跳过探测；`geminiCli` 作为 CloudCode 参考客户端继续跟踪 `@google/gemini-cli` npm 版本。
- 端点白名单 fail-closed（仅 `gemini.google.com` / `content-push.googleapis.com` / `push.clients6.google.com` / `accounts.google.com`），测试环境允许 `127.0.0.1/localhost` 覆盖。
