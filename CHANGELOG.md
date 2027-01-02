# Changelog

All notable releases of **Channel Proxy Hub** follow [Semantic Versioning](https://semver.org/) (`vMAJOR.MINOR.PATCH`):
- **Minor (`v1.0` → `v1.1` → `v1.2` → `v1.3` → ...)** for feature milestones and module upgrades.
- **Patch (`v1.3.1`, `v1.3.2`, ...)** for backwards-compatible bug fixes and client disguise refreshes.
- Use `npm run version:bump <minor|patch|X.Y.Z>` to keep `package.json`, `package-lock.json`, `web/package.json`, and web asset cache-busters (`?v=X.Y.Z`) strictly in sync.

---

## [v1.41.0] — 2027-01-02

### 全站滑块核验彻底并入签到主流程（取消所有独立拆分的滑块/验证池入口）

- **统一内联滑块签到引擎 (`web/overlays/cph-activities-v2.js`)**：
  - 新增并挂载共享引擎 `extractCaptchaTasks` 与 `resolveCheckinCaptchas` 至 `globalThis.__CPH_RUNTIME__`，统一处理单号、批量、单专区日常套件及全站一键签到触发的官方阿里云滑块核验（ZCode 保留无痕优先 + 3007 重试，小浣熊等采用官方 `verify` 回调 + 1000201 自动重滑，多号顺序间隔防弹窗 DOM 碰撞，支持 Esc 中止）。
  - **彻底移除所有拆分出来的独立滑块验证面板与按钮**：删除小浣熊独立「小浣熊每日积分滑块直领」卡片与「弹出官方滑块逐号领取」按钮，删除 ZCode 独立「ZCode 礼包直领与验证池」卡片、「验证池 N 枚」、「+1 预存验证」、「连续验证补领全部」以及「运维探测」中的独立 `get_captcha_config` 按钮；将 ZCode 可选礼包参数与探测紧凑合入「今日签到」主面板，点击任意签到按钮即一站式完成签到并在需要时直接内联弹出官方滑块。
  - 修复待滑块账号在矩阵与卡片中被误归为红色「今日失败 / ✗ 签到」的问题，改为中性琥珀色「待滑块」状态，点击即内联核验并归绿。
- **全站所有签到入口全面贯通内联滑块核验 (`web/overlays/cph-pro-views.js`, `web/overlays/cph-pod-studios.js`, `web/release/index-BFEKiyvp.js`)**：
  - 首页总览「一键签到领礼包 / 一键补签未签专区」、积分中心「一键签到领礼包」、反代专区列表「一键签到领礼包」、单渠道「定时签到与续航调度」卡片新增单专区「签到」按钮、专区「账号与代理」单行「签到」与勾选「批量签到」（同步修复 ZCode 账号表主签到误走 `report_activation` 改为直走 `daily_claim`）、专区「签到与活动」全量/补签/一键签到领礼包/日常套件/打卡矩阵，以及「AI 活动助手」执行卡片全部直连 `resolveCheckinCaptchas`。
- **后端统一透出 `captchaPending` 与今日签到统计去重 (`src/routes/admin-global-resources.js`, `src/routes/admin-channel-activities.js`, `src/routes/admin-channels.js`, `src/routes/admin-ai-assistant.js`, `src/db/repos/stats-repo.js`)**：
  - `POST /api/global/run-checkins`、`POST /api/channels/:channelId/activities/run-daily-all`、`run-suite` 与 `POST /api/assistant/execute-action` 统一返回去重后的 `captchaPending[]` 与 `totalCaptchaRequired`（不再将待滑块计入失败，同时自动纳入 ZCode SQLite 持久化待领队列）。
  - 升级 `StatsRepo.getTodayActivitySummaryByChannel` 纳入 ZCode `daily_claim`、按账号当日最新状态去重并分离 `checkinCaptcha` 与 `checkinFail`，完成滑块签到后总览立即转为绿色「✓ 已签」。

---

## [v1.40.1] — 2027-01-02

### 修复 PhanthyWork 桌面端推理伪装（消除 402 CLI 拦截）、Trae U002 风控识别与跨上下文分层阈值

- **修复 PhanthyWork 免费套餐推理全线报 402 `免费用户不支持使用 CLI` (`src/channels/phanthy-work/index.js`)**：
  - 此前持有 `desktopInferenceToken` 时仍附带 `phanthy-code-launcher` User-Agent、`x-phanthy-cli-device` 与 `x-phanthy-client: opencode` CLI 身份头，被上游识别为 CLI 调用拒绝；现改为持有桌面推理令牌时切换为纯桌面端伪装（`PhanthyWork/...` UA、`X-Phanthy-Client-Source: desktop`、`x-phanthy-client: desktop` 并移除 `x-phanthy-cli-device`）。
  - 新增 `ensureReadyForChat` 在推理前自动检查并续签过期/缺失的 `desktop-inference-v2` 令牌，并在 `classifyUpstreamError` 中对 `402 missing_or_expired_plan` 允许 1 次桌面令牌自愈刷新。
- **完善 Trae `4011 access_rejected [U002]` 风控识别 (`src/channels/trae/index.js`, `src/core/scheduler/account-diagnosis.js`)**：
  - 将 `code: 4011` / `access_rejected [U002]` 从误判 `token_expired` 修正为 `risk_blocked`，避免反复无效续期并纳入风控诊断与自动隔离。
- **防污染跨渠道同步、修复 128K/200K 上下文优先级倒挂与退役渠道幽灵告警 (`src/routes/admin-global-router.js`, `src/core/router/global-smart-router.js`, `src/db/repos/stats-repo.js`)**：
  - `POST /api/global-router/sync-cross-channel` 自动跳过近 24h 内无成功且最新错误命中风控/封禁的渠道，防止将异常渠道自动引入主力路由。
  - 提升 `_applyContextTiering` 触发低上下文提权的门槛至超大上下文分层（`maxCap >= 400K` 且比值 `>= 1.8x`），避免常规 128K vs 200K 渠道出现优先级倒挂。
  - 过滤 `StatsRepo` `topErrors` 中的已退役渠道历史日志（保留当前 17 活跃渠道与 `global`）。

---

## [v1.40.0] — 2027-01-02

### 全方位路由调度与自动跨渠道故障转移重构

- **全局自动切渠道与紧急跨渠道兜底 (`src/routes/proxy-gateway.js`, `src/core/router/global-smart-router.js`, `src/db/repos/api-key-repo.js`)**：
  - 修复多渠道路由遇到 `session_revoked`、`auth_unconfirmed`、`risk_blocked` 或渠道风控暂停 (`chatPauseMs() > 0`) 时直接返回 401/403 中断请求的问题：现在自动隔离故障账号/风控渠道、`breakSticky` 并无缝切流至同渠道健康号或备选渠道，仅在全站无可用候选时才返回错误。
  - 新增全局开关 `autoCrossChannelFallback`（默认开启，`PATCH /api/settings` 可调）：当手动配置的全局路由所有顺位均冷却、满载、无余额或耗尽时，自动按规范化模型名发现站内其他有健康有额账号的同模型渠道作为紧急兜底（严格遵守 API Key 渠道权限，绝不越权将模型派往不匹配的 `custom-api` 端点），并在响应头透出 `X-CPH-Auto-Fallback: 1`。
  - 优化跨渠道快速级联与切流排队：`maybeCascadeFailingChannel` 阈值降至 `1~2` 次（避免在故障渠道死磕 3 次烧光默认重试预算）；重试切渠道时提供最长 2.5s 排队宽限替代 0ms 秒拒；`GlobalSmartRouter` 在选路/排队/仿真全链路自动跳过处于风控暂停的渠道，并在 `smart-health` 严重劣化（延迟 ≥15s 且存在 2.5x 更快健康渠道）或 `channel-then-expiry` 降级通道报错时自动脱粘回切健康渠道。
  - 将 `smart-health` 与 `cost-first` 纳入 `GlobalSettingsRepo` 合法全局默认策略，并将自动路由默认排队超时从 3000ms 提升至 15000ms。
- **统一跨渠道模型规范化匹配与 24h 遥测对齐 (`src/db/repos/model-repo.js`, `src/routes/admin-global-router.js`, `web/overlays/cph-router-pro.js`)**：
  - 扩展 `normalizeModelKey` 与前端 `normalizeCanonicalModelKey` 补齐 `person-`（豆包）、`moonshotai/`、`zhipuai/`、`minimaxai/` 等厂商前缀及 MMDD/YYMMDD/YYYYMMDD 日期后缀与 `-official` 剥离，避免混淆 `glm-5.3` / `glm-5.3-flash` / `glm-5.4` 等不同型号。
  - 修复 `GET /api/global-router/routes` 24h 遥测因 `-p` 后缀差异导致的统计脱节问题（补充 `channel::norm::key` 索引）。
- **一键跨渠道补全 API 与原生控制台交互 (`src/routes/admin-global-router.js`, `web/overlays/cph-router-pro.js`, `web/overlays/cph-pro-views.js`)**：
  - 新增 `POST /api/global-router/sync-cross-channel`：自动修正失配的模型 ID、清理已下架失效目标，并将全站有健康有额账号的同模型渠道自动补全进各启用路由顺位。
  - 在全局智能路由页顶栏新增「自动切渠道：开/关」快捷开关与「补全跨渠道」按钮，并在「系统设置 → 重试与冷却」中同步暴露跨渠道自动兜底开关。

---

## [v1.39.11] — 2027-01-01

### 修复 Muse.ai 线程级 Noise 订阅导致对话/生图/生视频全部超时挂起

- **修复 `Muse.ai` Noise 隧道事件订阅协议 (`src/core/protocol/muse-ai-hatch.js`)**：
  - 修复此前连接阶段未带 `session_id` 调用 `POST /chat/subscribe` 仅订阅默认主会话、导致新建线程 `POST /chat/stream` 后永远收不到该线程的 `delta.text_append` / `delta.presentation` / `delta.message_done` 事件并全部 40s+ 超时中止的根因。
  - 改为连接 Noise WS 后先 `POST /chat/stream` 创建线程并解析响应 `session_id`，随即对同一 `session_id` 发起 `POST /chat/subscribe`（`after_stream_seq: 0, after_chat_event_seq: 0`）全量接收该线程的实时流式文本与图片/视频产物，彻底消除冷历史回放并同步修复 `muse-ai-chat`、`muse-ai-image` 与 `muse-ai-video`。
  - 增加缓存 `wss://` 失效或休眠 VM 时自动强制刷新 + 唤醒的 1 次自愈重试；优化 `normalizeSandboxPath` 支持前导 `/` 路径并仅排除 `workspace/user/files/` 上传参考图目录。
- **加速 `vm_state: UNKNOWN` 建连并透传官方 `vm_resolution_issue` (`muse-ai-hatch.js`, `muse-ai/index.js`, `remote-login-manager.js`)**：
  - 当 `/api/session?vm_state=live` 返回 `vm_state: "UNKNOWN"`（VM 实际已在运行）时，建连不再空等 4 轮 10 秒唤醒轮询，直接换取 `/api/hatch/token`（冷启动提速 ~10 秒）；仅对明确休眠/停止态执行唤醒轮询。
  - 透传官方 `vm_resolution_issue`（如 `You don't have access yet`）到对话报错（HTTP `403`）、保活日志与登录提示。

---

## [v1.39.10] — 2027-01-01

### 修复云端隔离浏览器无法输入 `.` 等 ASCII 标点符号

- **修复云端浏览器键盘虚拟键码映射错误 (`src/core/auth/remote-browser-session.js`)**：
  - 修复 `cmd.type === 'text'`（以及带修饰键的 `cmd.type === 'key'`）直接把 `ch.toUpperCase().charCodeAt(0)` 当作 `windowsVirtualKeyCode` 下发导致的严重 Bug：`.` 的 ASCII 码 `46` 恰好对应 `VK_DELETE`（删除键），导致在邮箱/密码输入框输入 `.` 时被 Chromium 当作删除键吞掉；同时修复 `-`（`45=VK_INSERT`）、`%&'(`（`37-40=方向键`）、`!"#$`（`33-36=PgUp/PgDn/End/Home`）、`@`/`_`/`+` 等全部 32 个 ASCII 标点符号的 US-QWERTY 虚拟键码、DOM `code` 与 `Shift` 修饰位映射（新增 `resolveAsciiKeyDescriptor`）。
  - 在 `tests/regression/muse-ai-login.test.ts` 新增全量 ASCII 可打印字符（`0x20..0x7e`）与 `a.b@c.com` 输入事件回归测试。

---

## [v1.39.9] — 2027-01-01

### 修复 Muse.ai 云端浏览器登录崩溃与 Cookie/cURL 入库校验

- **修复 `Muse.ai` 云端同代理浏览器登录崩溃与资源泄漏 (`src/core/auth/remote-login-manager.js`)**：
  - 修复 `startMuseAiBrowserLogin` 调用不存在的 `this.timers.set(loginId, timer)` 导致每次发起云端浏览器登录立即返回 HTTP 400 并泄漏孤儿 Chromium 进程与定时器的致命 Bug；改为与其他云端浏览器登录一致的 `mode: 'poll'` + `startMuseAiBrowserPolling`（定时器挂载于 `session._internal.timer` 并由 `stopTimer` / `cancel` 统一回收），并在启动前检测服务器 Chromium 可用性。
  - 新增 One-Tap 写入宽限窗口（检测到 `hatch_sess` 但尚未捕获 `__Host-hatch_one_tap` 时等待 ~2.5s 令登录跳转落盘）、严格域名匹配（`muse.ai` / `*.muse.ai`）、以及通过同出口代理调用 `GET /api/session?vm_state=live` 实时校验会话与 `Set-Cookie` 轮换（自动提取 `vmId`、写入 `refreshedAt`、拦截未生效的 401/403 Cookie，并在浏览器意外关闭时更新引导提示）。
- **增强 `Muse.ai` 手动粘贴 Cookie / cURL 解析与编辑一致性 (`src/core/protocol/muse-ai-hatch.js`, `remote-login-manager.js`)**：
  - `parseMuseAiAuthInput` 新增支持 DevTools「Copy as cURL」（`-H 'cookie: ...'` / `-b '...'`）与多行 HTTP 请求头提取，清理瞬态输入字段避免污染持久化凭据，并确保编辑 `cookieHeader` 时以最新 `hatch_sess` / `__Host-hatch_one_tap` 覆盖旧字段。
  - `handleDirectTokenMode` 在粘贴 Cookie 入库时通过所选代理做 `/api/session?vm_state=live` 校验，及时拒绝已失效 Cookie（HTTP 401/403）并在有效时自动补全 `vmId` 与轮换 Cookie。
- **回归测试 (`tests/regression/muse-ai-login.test.ts`)**：
  - 新增 6 项针对 `Muse.ai` 云端浏览器启动/取消清理、One-Tap 宽限与 `/api/session` 校验、401 阻断、cURL/多行头解析与直接令牌模式校验的自动化回归测试。

---

## [v1.39.6] — 2027-01-01

### 上游出站 HTTP/2 多路复用长连接池与 PING 保活（大幅削减建连开销）

- **新增按账号严格隔离的 HTTP/2 多路复用出站连接池 (`src/core/egress/http2-pool.js`)**：
  - 所有 HTTPS 上游（含 `socks5h://`、`http(s)://` 绑定代理及直连模式）默认通过 ALPN (`['h2', 'http/1.1']`) 协商升级至 HTTP/2 持久会话；同账号对同一上游的多路并发与连续多轮请求复用到**同一条 TCP/SOCKS5/TLS 隧道**（零额外 SOCKS5+TLS 握手，单飞拨号去重 `connectingMap` 让 N 路并发冷启动共享 1 次建连）。
  - 实测通过家宽 SOCKS5 代理访问 `chatgpt.com`：冷建连耗时 `~1,846 ms`（其中 SOCKS5+TLS 占 `~1,044 ms`），启用 HTTP/2 多路复用 + `PING` 保活后并发与空闲后恢复请求首包响应降至 `~706–781 ms`（单次节省 `~1,065–1,140 ms`）。
  - 内置每 `20s` 自动 `HTTP/2 PING` 保活帧（`8s` 探活超时），在长思考与工具调用空窗期持续保活家宽代理 NAT 与 Cloudflare 隧道；支持活跃窗口（`3min`）内断线主动预热、`5min` 闲置自动回收（`unref` 不阻塞退出）及 `CPH_DISABLE_HTTP2=true` 紧急开关。
  - 自动兼容 HTTP/1.1 上游与异常回退：ALPN 协商非 `h2` 或遇到协议错误时自动写入 `10min` 负缓存并无感回退 HTTP/1.1 Keep-Alive；遇到复用会话 `GOAWAY` / `REFUSED_STREAM` 自动销毁陈旧会话并安全重试一次；完整保持 Fail-Closed 代理阻断与 `407` 检测。
- **生命周期联动与测试覆盖 (`proxy-agent-factory.js`, `account-transport.js`, `tests/core/http2-pool.test.ts`)**：
  - `ProxyAgentFactory` 托管 `http2Pool`，所有账号驱逐（`evictAccount`）、换绑代理、定时 `pruneIdle` 与 `getPoolStats()` 自动同步清理与观测 HTTP/2 会话；`FastSocks5Agent` TLS 会话票据缓存键区分 ALPN 协议防止 H1/H2 恢复冲突。
  - 新增 7 项本地 HTTPS HTTP/2 / HTTP/1.1 / SOCKS5 / HTTP CONNECT 回归测试（并发单飞多路复用、跨账号隔离、gzip 解压、SSE 流透传、`AbortSignal` 取消、`PING` 保活与闲置回收、ALPN 自动降级、GOAWAY 恢复、代理 407 阻断）。

---

## [v1.39.5] — 2027-01-01

### 401 自动隔断手动开关（全局监控栏 + 系统设置）

- **新增独立 `auth401Enabled` 配置项 (`account-quarantine.js`, `channel-scheduler.js`, `admin-global-resources.js`)**：
  - `normalizeQuarantineConfig` 新增 `auth401Enabled`（默认 `true`，与总开关 `enabled` 联动生效），并在 `recordLiveGatewayFailure`、`recordActivityFailure`、`confirmAndQuarantine`（开始与落库前双校验）、`adoptExistingDisabledAccounts` 与 `_recordPermanentRefreshStrike` 全链路严格遵循。
  - 手动关闭 `auth401Enabled` 或 `enabled` 时立即清空对应待计数 `liveStrikes`，避免重开时触发陈旧计数。
- **双入口前端手动开关 (`cph-pro-views.js`)**：
  - `#credits/quota` 的「风控 / 401 隔断池与异常账号监控」条改为常驻展示（即使隔断池与异常数为 0 仍可直接操作），新增「401 自动隔断」「自动隔断」复选框与关闭状态徽标，切换配置时保留已有 `issueSummary` 与 `allFlaggedAccounts`。
  - `#settings` 的「全局重试策略、超时阈值与冷却容灾中心」新增「启用 401 自动隔断」「启用风控/封禁自动隔断与到期自动试探」与「自动试探周期」即时保存控件。

---

## [v1.39.4] — 2027-01-01

### 401 隔断二次确认门禁与防无差别隔离修复

- **收紧 401/风控判定规则 (`account-diagnosis.js`, `account-quarantine.js`, `channel-scheduler.js`)**：
  - 禁止将通用 HTTP `403`（WAF、Cloudflare 质询、区域/模型权限拒绝等，即使渠道分类器返回 `token_expired`）或非 401 的 `400`/`404`/`5xx` 归为 `auth_401` 隔断候选；仅认实际 HTTP `401` 或显式上游吊销/无效令牌错误码（`STS5.1804/1806`、`APIG.0301/0602`、`10112`、`12153`、`200003`、`710012001`、`1001`、`1006`、`TOKEN_INVALID`、`invalid_grant`、`expiredrefreshtoken` 等）。
  - 修复正则误判：`RISK_OR_BAN_PATTERN` 增加单词边界并收紧 `风控`（不再误伤 Qoder Free 的「缺少 UMID 设备风控组件」与请求 ID 中的 `111409`）；`AUTH_401_PATTERN` / `STRICT_AUTH_401_PATTERN` 移除裸 `\b401\b`（不再误伤请求 ID 或 Token 数）；`isActivityAuthFailure` 移除裸 `\b403\b` 与裸「已失效/已过期」（不再误标「活动已过期」「礼包已失效」）。
- **强制实测二次确认门禁（「必须确定才可以」）(`account-quarantine.js`, `proxy-gateway.js`, `global-smart-router.js`, `channel-scheduler.js`, `admin-channel-activities.js`)**：
  - 所有 `auth_401` 候选路径（实时网关 `live_gateway`、`session_revoked`、核心活动 `activity_failure`、主动续期 `proactive_refresh`）均禁止直接停用账号；必须先经过单飞 `confirmAndQuarantine()` 门禁：重读数据库最新凭据（跳过过期租约快照与多 Key 仍有健康 Key 的 `custom-api` 账号）→ 并发突发去重（默认 `15s` 窗口内多次并发 401 仅计 1 次）→ 优先尝试 `refreshCredentials()` 续期恢复 → 只读配额/会话探活 → 最小实时推理探活。
  - 续期成功、推理仍返回 200、或遇到网络超时/代理异常/5xx/429/403/404/无 JSON 明确报错的 openresty HTML 401（非续期吊销且未过期）时，一律判定为未确认，**保持账号启用**并设置 10 分钟确认退避；仅当明确确认 HTTP 401/吊销且无法自动续期恢复时才写入 `confirmed: true` 及 `confirmationMethod` / `confirmationDetail` 后隔断停用。
  - 非核心营销/成长/推广活动（如 `growth_tasks`、`cat_travel`、`school_activity`、`promotion_probe`、`claim_rewards` 等）报错不再触发账号级 401 隔断，防止副接口波动误杀正常对话。
  - `proxy-gateway.js` 仅在真实 HTTP `401` 或显式吊销码时设置 `authFailure: true` / `accountWide: true` 及写入「令牌失效」`lastError`；`probeAccount()` 在配额接口返回非明确鉴权错误时仍回退执行轻量推理探活，避免正常账号卡在隔断池。
- **前端透明标注与测试**：
  - `cph-pro-views.js` 与 `index-BFEKiyvp.js` 区分显示「已确认 401 隔断」与「待复核 401 隔断」（历史停用纳管账号），并展示 `pendingVerification` 计数与确认方式 tooltip。
  - 新增 `tests/core/account-quarantine-confirmation.test.ts` 与冒烟 `Test 124`，并更新 `account-quarantine.test.ts` / `account-diagnosis-and-fixes.test.ts` 覆盖全链路确认门禁。

---

## [v1.39.3] — 2027-01-01

### Codex 0.180.0 全链路协议保真修复（`encrypted_content` / `x-codex-turn-state` / `additional_tools` / 上下文目录）

- **全链路透传 `reasoning.encrypted_content`、`message.phase` 与工具 `namespace` (`stream-translator.js`)**：
  - 修复 `parseOpenAiResponsesSseStream` / `formatCanonicalToResponsesSse` / `aggregateCanonicalStreamToJson` 此前丢弃 `reasoning` 项 `encrypted_content`（以及当 `summary: []` 时整条 `reasoning` 项被丢弃）的问题，恢复 Codex CLI 多轮工具调用间的加密推理连续性与前缀缓存命中。
  - 同步透传 `message.phase`（`commentary` / `final_answer`）与 `function_call` / `custom_tool_call` 的 `namespace` 字段，并支持 `openGatedCanonicalStream` 识别纯加密推理事件。
- **透传 `x-codex-turn-state` 轮次粘性与 `reasoning.context` / `parallel_tool_calls` (`proxy-gateway.js`, `codex/index.js`, `codex/body.js`)**：
  - 双向透传 `X-Codex-Turn-State` 响应/请求头（跨账号故障转移时自动剥离，避免串号）与 `x-codex-beta-features`，保留 `reasoning.context`（如 `all_turns`）和客户端显式 `parallel_tool_calls: false`。
  - 修复 Cloudflare 403 质询页被误判为 `fatal` 永久封禁账号的问题，改为 `transient` 允许重试。
- **兼容 Codex 0.180.0 `additional_tools` 与 `namespace` 工具转译 (`canonical.js`)**：
  - `extractResponsesCustomToolNames` 与 `responsesBodyToOpenAiChat` 支持递归解析 `input` 中的 `additional_tools` 项及嵌套 `namespace` 工具，修复 Codex CLI 访问非 Codex 聊天模型时工具与 MCP 被静默丢弃的问题。
- **补全 Codex 模型目录与 `syncModels` 上下文元数据 (`codex/index.js`)**：
  - `normalizeRemoteModel` 正确保留上游返回的 `context_window`（`272000` / `500000`）、`max_output_tokens` 及 `persistent` 档位；内置目录补充 `gpt-6.3-astra`、`gpt-6.2-astra`、`gpt-6.2-sol` 与 `max` 档位。

---

## [v1.39.2] — 2027-01-01

### Codex / Responses 深度流式加速、保留 `max` 思考档位与精准解码速率统计

- **消除 Codex `openai-responses` 流式推理前 6–15s 无响应头阻塞 (`stream-translator.js`, `proxy-gateway.js`)**：
  - `parseOpenAiResponsesSse` 识别 `response.created` / `response.in_progress` 并发出 `upstream_accepted` 信号；对 `codex` 原生流式 `responses` 请求启用 `openGatedCanonicalStream(..., { releaseOnUpstreamAccepted: true })`，在 ~0.75s 上游确认后立即下发 HTTP 200 SSE 响应头并激活 15s 心跳保活，不再在 `xhigh`/`max` 隐式推理期间卡住客户端连接，同时保持其他渠道首包容错故障转移门禁不变。
- **保留 `max` / `persistent` 思考档位并透传 `service_tier` (`codex/body.js`, `codex/index.js`, `custom-api/index.js`, `phanthy-work/index.js`)**：
  - Codex `toCodexBackendBody` 不再丢弃 `service_tier`（支持透传 `priority` / `default` / `auto` / `flex`，并将 `fast` 规范化为 `priority`），支持 `persistent` 档位并保留客户端合法的 `reasoning.summary`。
  - 修复 `custom-api`（`max -> xhigh`）与 `phanthy-work`（`max -> high`）对 OpenAI 思考档位的隐式降级，完整透传 `max`。
- **修复隐式推理导致的 `output_tps` 虚高与延长 SOCKS5 预认证待机池 (`stats-repo.js`, `proxy-agent-factory.js`)**：
  - `computeOutputTps` 增加前置隐式思考防失真保护，避免推理完成后瞬间吐出可见文本导致日志显示 `2000–4000 t/s` 虚高值。
  - 将 SOCKS5 预认证待机连接池 TTL 从 `28s` 提升至 `50s`（活跃窗口 `180s`），覆盖 Agent 工具调用 30–45s 间隙，减少反复握手开销。

---

## [v1.36.0] — 2027-01-01

### 本地内置客户端轻量模式（免反复下载/删除安装包）与解除 AI 加密/鉴权源码改写限制

- **默认启用「本地内置客户端轻量模式」并支持按客户端勾选监控 (`disguise-watch-manager.js`, `cph-pro-views.js`)**：
  - 伪装监控默认 `downloadEnabled: false`：探测到官方新版本时直接基于本地内置客户端热更新并执行实网只读金丝雀探活（配额 + `previewActivities`），不再反复下载和删除几百 MB 官方安装包；如某次金丝雀探活失败，自动回滚并交由 AI 源码改写自愈。
  - 新增 `watchedClients` 配置与前端「本地内置客户端监控范围」勾选区（含「全部内置客户端」「仅选主力」快捷按钮），未勾选的客户端不探测、不下载、不生成待办；`首选分析 / 改写模型` 升级为下拉候选框直接列出本机可用模型。
- **新增无限制 AI 渠道源码改写引擎 (`src/core/disguise/ai-code-patcher.js`, `disguise-ai-analyzer.js`, `app.js`, `admin-global-resources.js`)**：
  - 新增 `allowAiCodePatch`（默认开启）：解除 Tier 3 对修改渠道**加密/签名、鉴权/刷新令牌、协议内核与端点路径**的硬性限制（支持 Tier 3 自动触发、金丝雀失败自愈触发，或在版本卡片上点击「AI源码改写（含加密/鉴权）」随时按需触发）。
  - 每次改写严格限定在目标渠道/协议源码范围内（绝不越界修改管理鉴权/SSRF/数据库），先在临时沙盒执行 `node --check` 语法校验（含 1 轮自动纠错），落盘前自动保存 `0600` 完整原文件备份快照（`data/ai-patch-backups/`），同步更新 `src/` 与 `dist/`，实网探活失败自动回滚，并在「审计与历史」中提供一键「回滚补丁」入口。

---

## [v1.35.0] — 2027-01-01

### 二期深度精简、修复 Qoder 15 分钟循环刷新、清零退役库表残留与 SSRF 收紧

- **根治 Qoder 非 JWT 令牌每 15 分钟循环刷新问题 (`single-flight-refresh.js`, `qoder-shared/core.js`, `codex/auth.js`)**：
  - 在通用单飞刷新落盘层 `refreshCurrentAccount()` 自动补写 `refreshedAt: Date.now()`（同时在 Qoder 与 Codex 刷新器显式写入），彻底消除非 JWT 不透明令牌刷新后因缺少 `refreshedAt` 回退 `createdAt` 导致每 15 分钟重复刷新的风控隐患。
- **彻底清除退役专区库表残留与全局视图泄漏 (`app.js`, `stats-repo.js`, `credit-token-ratios.js`, `admin-global-resources.js`)**：
  - 启动清理器扩展清理已下线 24 渠道的冗余 `channel_configs`、`channel_models` 元数据，并将仍为启用态的退役账号（如 `meoo`）安全置为停用（保留历史凭据行）。
  - 在总览统计、积分/Token 换算与全局代理绑定统计中按活跃 `CHANNEL_IDS` 严格过滤，杜绝退役渠道残余数据污染看板与代理占用计数。
- **二期死代码清除与 SSRF 安全收紧**：
  - 移除 [ssrf-guard.js](src/core/egress/ssrf-guard.js) 中为已删除 `opencode2api` 留存的 `127.0.0.1:18080` 环回豁免。
  - 清除 [remote-login-manager.js](src/core/auth/remote-login-manager.js) 中残留的 `autoclaw-intl`/`loomy`/`codearts`/`antigravity`/`kiro`/`modelscope-intl` 分支（含失效的 `isAutoClawCallbackUrl` 引用）并重命名 `listenLoopbackCallback`；清理 `modelscope-intl` 站点配置与前端 Studio 残余分支；移除 `protocol-sync-manager.js` 冗余 `qoderIntl`/`zcodeIntl` 虚项与 `workbuddy-cn` 硬编码旧版本号文案。

---

## [v1.34.1] — 2027-01-01

### 协议巡检退役渠道日志过滤与 ZCode 4.2.4 残留版本号提示清零

- **`ProtocolWatchManager` 过滤已退役渠道历史日志 (`src/core/disguise/protocol-watch-manager.js`, `src/app.js`)**：接入 `activeChannelIds: CHANNEL_IDS`，巡检 `channel_request_logs` 与 `channel_activity_logs` 时忽略已下线渠道（如 `autoclaw-intl`）的 7 天存量日志并清理其残余观测/告警，杜绝精简后退役渠道复发告警。
- **清理 ZCode 表单标签残留旧版本号 (`src/channels/zcode-cn/index.js`, `src/channels/zcode-intl/index.js`)**：将活动参数提示中的 `如 4.2.1` 更新为 `如 4.2.4`，使线上伪装自检保持 `pass: 35 / fail: 0 / warn: 0`。

---

## [v1.34.0] — 2027-01-01

### 架构精简（41 → 17 核心专区）、Muse / Muse.ai 端到端修复、Token 主动滚动续期与 WorkBuddy / 小浣熊 / ZCode 自动更新加固

- **全栈精简至 17 个核心可用专区，裁撤 24 个不可用或零活跃渠道**：
  - 保留 17 个活跃主力专区：`workbuddy-cn`、`workbuddy-intl`、`zcode-cn`、`zcode-intl`、`raccoon`、`trae`、`modelscope-cn`、`qoder-cn`、`qoder-intl`、`doubao`、`doubao-work`、`aws-quick`、`phanthy-work`、`codex`、`muse`、`muse-ai`、`custom-api`。
  - 物理删除 24 个损坏/零使用专区及其共享模块、死协议流解析器（`cloudcode-gemini` / `kiro-native` / `gemini-web`）、冗余登录方法与前端重型工作台（`cph-pod-studios.js` 裁撤 `opencode` / `codearts` 约 2,400 行，净删代码超万行）。
  - 启动时自动幂等清理存量数据库中的退役专区残留：`global_model_routes` 失效目标、`account_quarantine_v1`、`disguise_watch_state_v1`、`protocol_watch_state_v1`、`upgrade_experience_v1` 及 `app_meta` 哨兵（保留原始账号历史表不破坏数据）。
- **Meta Muse Code（`muse`）与 Muse.ai（`muse-ai`）端到端可用性修复**：
  - 修复 `muse` `refreshCredentials()` 缺失 `{ credentials }` 外壳包装导致后台调度误判空令牌触发隔离的致命缺陷；修复 `executeActivity('get_balance')` 字段名错误（`credentialPatch` → `updatedCredentials`）导致新签发 `apiKey` 无法落盘的缺陷。
  - 修复 `muse-ai` 云端浏览器登录误开返回 HTTP 401 JSON 的 `/login` 路径问题，切换至真实入口 `https://muse.ai/`；新增 `refreshCredentials()` 接入调度保活与 401 单飞刷新，自动触发 One-Tap 30/90 天静默续签与 `hatch_sess` Cookie 轮换。
- **根治「号称自动续期实际过期」与 WorkBuddy / 小浣熊更新同步**：
  - 重构 `channel-scheduler.js` 主动滚动续期窗口：WorkBuddy CN/Intl 提前 **5 天**（含 RT 到期前 5 天）或每 **14 天**主动滚动续期；商汤小浣熊提前 **7 天**或每 **10 天**滚动续期（彻底避免 AT/RT 同秒过期）；Qoder 提前 5 天 / 每 14 天；Codex 提前 24h / 每 7 天并修复 `lastRefresh` 缺失回退 `createdAt`；Muse / Muse.ai 每 12h 刷新保活；临期网络波动重试退避由 1 小时缩短至 **10 分钟**（距过期 <2h 时 **2 分钟**）。
  - 修复 `workbuddy-intl` 与 `raccoon` 刷新遇临时 5xx/429 时误返回 `null` 导致误记吊销隔离的缺陷（明确区分临时异常重试 vs 401/403/invalid_grant/12153/200003 吊销，且持久化 `refreshedAt`）。
  - 账号列表如实展示续期能力与真实剩余天数（`滚动续期`、`静态JWT·不自动续`、`Cookie·不自动续`、`自动重签·Muse`、`自动续签·One-Tap`，临期 <=72h 高亮提醒并展示 AT/RT 到期时间）。
- **WorkBuddy / 小浣熊 / ZCode 伪装基线同步与活动接口漂移检测**：
  - 将官方探测客户端精简至 14 个真实活跃探源（0 无效跳过源），同步内置基线至实测最新官版（`raccoon 1.3.9`、`qoder 1.2.9`、`zcode 4.2.4`、`doubao 3.52.2`、`phanthyWork 2.56.4`、`trae 3.6.46`）；WorkBuddy `X-Stainless-Package-Version` 与小浣熊 `Chrome`/`Electron` 运行时版本全部接入动态热覆写。
  - 升级 `disguise-ai-analyzer.js` 与 `canary-verifier.js`：拆包提取与源码上下文新增覆盖活动/营销/礼包/计费端点（`/api/v1/marketing/*`、`/v2/billing/meter/*`、`/api/web/points/*` 等）与 `X-Platform` 等请求头；金丝雀验证在只读额度探活通过后同步校验 `previewActivities()`，第一时间拦截 ZCode 礼包/活动接口退化。

## [v1.33.0] — 2026-12-31

### ZCode 4.2.4 领取礼包全链路重构：修复多窗口锁死、阿里云无痕验证、多号连续补领与奖励中心

- **彻底修复上午空窗锁死晚间放包窗口的根因（`channel-scheduler.js`、`admin-channel-activities.js`、`claims.js`）**：
  - 区分「上游暂未开窗（`windowNotOpen: true`）」与「今日确实已领（`alreadyCompleted` / `code=1003`）」：上午 `10:01` 未开窗探测不再被记为 `alreadyCompleted=1`，确保晚间 `19:01`、`19:31` 等官方放包时段持续真实探测领取（仍保持 `skipped: true` 以确保协议监控 **0 误报**、0 无效重试）；活动矩阵如实显示「暂未开窗」且随时可再次手动探测。
  - 修复 `zcode-intl` 默认探测周期至 `5,35 10,19 * * *`，并为 ZCode 手动批量执行增加温和账号间隔与 2 轮渐进 429 退避，避免 8+ 账号并发触发 `billing/preview` 429；上游限流时明确报错不再伪装为「未开放」。
- **1:1 对齐 ZCode 4.2.4 官方协议与奖励中心（`claims.js`、`captcha-pool.js`、`zcode-{cn,intl}/index.js`、`admin-channel-reports-logs.js`）**：
  - 对齐官方 `GET /api/v1/zcode-plan/billing/preview` 精简请求头与 `billing/current` 回退查询；`marketing/touch` 补齐递增 `seq` 与官方 `banner`/`popup`/`profile_menu` 文本字段解析，并记录 `campaign_id`，礼包领取成功后自动回传 `POST /api/v1/marketing/touch/action`（`action_type: "confirm"`）。
  - 修复 `region: "sgp"` 与 `bucket` 归属隔离；`pendingClaims` 记录来源活动（`daily_claim` / `weekly_claim`）与 `campaignId`，`POST /api/zcode/captcha` 自动按正确活动补领并返回剩余待领数，新增 `DELETE /api/zcode/captcha/pending` 清空接口。
  - 新增 ZCode 4.2.4 奖励中心只读活动 `rewards_summary`（对接 `/api/v1/incentive/referral/summary` 与 `/api/v1/incentive/reward-records`）。
- **阿里云 Captcha 2.0 无痕优先验证 + ZCode 礼包直领面板（`index-BFEKiyvp.js`、`cph-activities-v2.js`、`app.js`）**：
  - `openAliyunCaptcha` 对齐官方 ZCode 4.2.4：补齐 2 秒 SDK 预热窗口、优先调用 `startTracelessVerification()` 无感验证（受挑战时再弹滑块）、兼容 `T006` / `verifyResult=true` 终态放行；CSP 放行 `https://*.alibabacloud.com` 适配新加坡节点（`sgp`）。
  - ZCode「签到与活动」页升级为「ZCode 礼包直领与验证池」面板：支持手动输入官方 `planId` 单号/全号直领、在线探测可领礼包一键全号领取、批量遇 3007 自动触发**多号连续无痕/滑块补领循环**（实时进度 + Esc 随时中止）与一键查奖励中心。

## [v1.32.0] — 2026-12-31

### 风控 / 401 账号隔断机制与每周自动试探解封回池

- **账号风控 / 401 熔断隔断与自动解封回池引擎（`src/core/scheduler/account-quarantine.js`）**：
  - 实时识别上游风控/封禁信号（`risk_blocked`、豆包 `710022004`/`verify_decision`、403 账号封禁/停用/风控拦截等，**首次命中即刻熔断并自动故障转移至同池健康账号**）以及 401 鉴权/刷新令牌失效（`session_revoked` 即刻隔断、普通 401 连续 3 次或后台续期不可逆吊销即自动隔断），停用隔断的同时完整保留账号凭据与剩余积分，清除无效冷却并驱逐连接池，避免无意义的重复 401 告警刷屏。
  - 启动时自动纳管存量因 401/风控停用的账号，同时严格排除代理被删触发 Fail-Closed 停用、声明式限额停用、人工停用与本地引擎不可达账号，确保零误探活、零直连泄漏。
  - 内置非破坏性周期试探调度（默认每 **7 天**自动试探，支持 1–30 天可调；每 6 小时检查到期队列，启动 5 分钟后静默补扫一次已超期存量账号；遇临时代理/网络波动自动 6 小时后重试）：依次执行 `refreshCredentials` 续期、只读额度/会话探活，对风控隔断账号进一步执行极轻量推理验证（绝不轻信静态模型目录，且不写入请求/活动日志，确保协议监控 **0 误报**）；验证解封后自动重新启用账号、落盘新凭据与最新余额、清理缓存并重新投入活跃号池。
- **管理端 API 与原生极简控制台入口（`admin-global-resources.js`、`admin-channels.js`、`index-BFEKiyvp.js`、`cph-pro-views.js`）**：
  - 新增 `GET /api/global/quarantine`、`PUT /api/global/quarantine/config`、`POST /api/global/quarantine/probe` 与单号 `POST /api/channels/:channelId/accounts/:accountId/probe-recovery` 接口，`GET /api/channels/:channelId/accounts` 同步附带 `quarantine` 隔断元数据；人工重登、修改凭据、手动启用或删除账号时自动清除对应隔断记录。
  - 渠道账号列表新增「隔断·试探 MM/DD」状态胶囊与单号「试探解封」按钮；全站积分/账号明细页新增紧凑「风控 / 401 隔断池」控制栏（支持隔断筛选、试探周期切换、试探到期 / 全部试探与自动解封回池计数）。

## [v1.31.0] — 2026-12-31

### Codex 原生 GPT Image 2 生图/改图支持 & `/v1/models` 自动暴露可用图片/视频模型

- **Codex（ChatGPT 订阅）原生生图与改图桥接（`src/channels/codex/index.js`）**：
  - 内置 `gpt-image-2-codex` 模型（别名 `gpt-image-2` / `gpt-image-1` / `codex-image` / `codex/image`），并在 `syncModels()` 同步上游模型列表时持久保留，同时在启动时通过 `media_models_backfill_v1310` 自动为存量数据库补全。
  - `prepareChatRequest` 完整支持 `/v1/images/generations`、`/v1/images/edits` 与 `/v1/images/variations`：自动通过 `chatgpt.com/backend-api/codex/responses` 挂载内置 `image_generation` 工具（自动规范化 `size`/`quality`/`output_format`/`background` 并转换参考图为 `input_image`），经 `stream-to-openai-image` 桥接输出标准 OpenAI `b64_json` PNG。
- **`GET /v1/models` 自动露出已配号渠道的图片 / 视频模型（`src/routes/proxy-gateway.js`）**：
  - 解决配置了全局文本对话路由后外部客户端（Cherry Studio / Open WebUI / LobeChat 等）拉取 `/v1/models` 看不到生图/生视频模型的问题：在保持全局文本路由精简不泛滥的同时，自动追加已配号可用渠道的专用媒体模型（`chat === false` 的生图/改图/生视频模型，仍严格遵循 API Key 渠道/模型白名单及 0 账号隐藏规则）。
- **媒体工坊与细节修复**：
  - 媒体工坊顶部就绪栏（`web/overlays/cph-media-studio.js`）新增 `Codex (GPT Image 2)` 首位入口。
  - 修复 `muse-ai-hatch.js` 读取 `parseBase64DataUrl`（`.data`）与 `multipartParts`（`.buffer`）参考图时的字段映射问题。

## [v1.30.0] — 2026-12-31

### 新增第 41 专区：Meta Muse Web（`muse-ai` — `muse.ai`）纯协议 Noise 生图 / 音画生视频 / 对话

- **纯 Node.js 零依赖 `muse.ai` Hatch Noise 协议引擎（`src/core/protocol/muse-ai-hatch.js`）**：
  - 原生实现 `Noise_XX_25519_AESGCM_SHA256` 握手与传输加密、零依赖 Hatch Protobuf 分片编解码以及严格走账号绑定代理（Fail-Closed HTTP/HTTPS/SOCKS5h）的 RFC 6455 WebSocket 客户端，**无需浏览器进程即可直连 `wss://hatch.metaaivm.com/v1/noise`**。
  - 完整打通纯 HTTP 会话初始化与保活链路：`GET /api/session?vm_state=live`、自动 Cookie 轮换、休眠工作区 `POST /api/hatch/vm/wake` 唤醒、遇 401 且含 `__Host-hatch_one_tap` 时触发 30/90 天静默 **One-Tap 免密续签**（`/api/auth/native/{restart,saved-accounts,one-tap-login}`）以及 `POST /api/hatch/token` 令牌签发。
  - 完整支持三种凭据格式：`hatch_sess=...` Cookie 字符串、浏览器导出的 Cookie JSON 数组、直连 `wss://` 链接（及混合 `wss:// + Cookie` 自动续签）、`__HATCH_GATEWAY_INIT__` JSON。
- **第 41 个一等反代专区 `muse-ai`（与 `muse` Meta Muse Code 独立并存）**：
  - 内置 3 款一等模型：`muse-ai-chat`（流式多模态对话，原生兼容 OpenAI Chat / Anthropic Messages / OpenAI Responses）、`muse-ai-image`（Muse Image 2 文生图与多参考图编辑，经 `/fs/read` 回传 `b64_json`）、`muse-ai-video`（Muse Video 2.0 4-30 秒原生音画同步文生视频/图生视频，别名含 `muse-video` / `muse-video-2` / `muse-video-2.0`，异步返回 `ma_<hex>` 并通过 `/v1/videos/:id` 实时查进度及 `/content` 下载 MP4）。
  - 支持粘贴 Cookie / `wss://` 入库与云端同代理浏览器登录 `https://muse.ai/login`，内置 `keepalive`（会话保活 + VM 唤醒 + One-Tap 续签）与 `check_session` 活动任务，同步接入控制台品牌徽章与媒体工坊顶部「Muse.ai」就绪栏。

## [v1.29.0] — 2026-12-31

### 内置生图与生视频模型全景补全、即梦 AI（第 40 专区）与豆包原生画图/生视频

- **新增第 40 个一等专区：即梦 AI（`jimeng` — `jimeng.jianying.com`）**：
  - 完整实现字节即梦 AI 原生签名协议（`Sign`/`Appid: 513695`），支持 `sessionid` Cookie 粘贴及云端同代理浏览器登录，内置每日免费积分领取（`/commerce/v1/benefits/credit_receive`）与积分余额查询（`/commerce/v1/benefits/user_credit`）。
  - 内置 4 款文生图模型（`jimeng-4.0` / `jimeng-3.1` / `jimeng-3.0` / `jimeng-2.1`）与 3 款文生视频模型（`jimeng-video-3.0` / `jimeng-video-3.0-pro` / `jimeng-video-2.0-pro`），完整打通异步轮询生图（含 `b64_json` 回填与防重复扣积分护栏）及 `/v1/videos`（`jm_<historyId>` 创建、进度轮询、MP4 二进制下载）。
- **既有专区原生补齐生图与生视频模型目录及协议**：
  - **豆包 / 豆包工作（`doubao` / `doubao-work`）**：`parseDoubaoSseStream` 新增解析 `block_type: 2074`（`creation_block` 图片与视频流），内置 `doubao-seedream` / `doubao-work-seedream`（`skill_type: 3` 生图）与 `doubao-seedance` / `doubao-work-seedance`（`skill_type: 17` 生视频）模型并在 `syncModels` 中持久保留。
  - **魔搭 ModelScope（`modelscope-cn` / `modelscope-intl`）**：内置并保留 7 款官方异步 AIGC 生图/改图模型（`Qwen/Qwen-Image`、`Qwen/Qwen-Image-2512`、`Tongyi-MAI/Z-Image-Turbo`、`black-forest-labs/FLUX.1-Krea-dev`、`Qwen/Qwen-Image-Edit` / `2509` / `2511`），修复同步 `/v1/models` 时误删生图模型的问题，并优化未绑定阿里云账号时的中文错误提示。
  - **Meta Muse Code（`muse`）**：新增 `muse-image` 原生生图/改图模型（基于 `/v1/responses` 内置 `image_generation` 工具 + `stream-to-openai-image` 桥接，并支持 `/v1/videos` 透传）；修复 `syncModels` 误过滤非纯文本（`image`/`video` 输出模态）模型的缺陷，并接入媒体工坊就绪栏。
  - **Gemini Web（`gemini`）与书灵墨宝（`mobook`）**：分别内置 `imagen-3`（Nano Banana 生图）与 `mobook-image`（`/v3/images/generations`）默认模型；启动时通过一次性幂等回填哨兵（`media_models_backfill_v1290`）自动为存量数据库补齐内置生图/生视频模型。
  - **控制台鉴权容错加固（`cph-session.js`、`cph-media-studio.js`）**：测试上游模型返回 401 时不再误清管理员会话（由 `/api/auth/status` 二次确认），媒体工坊与视频轮询请求同步携带管理端 Bearer Token。
- **「生图 / 生视频工坊」体验升级与自定义 API 媒体预设**：
  - 媒体工坊顶部新增「支持生图/生视频的渠道」实时就绪栏（展示已启用账号数并支持一键直达登录/配置），严格按当前模式仅展示真实生图/改图/生视频模型并区分「可用 / 待配账号」（不再误退回展示对话模型）。
  - 自定义 API 预设新增 `Gemini 原生 (含 Imagen/Veo)`、`OpenAI 生图/Sora`、`硅基流动 生图/视频`、`火山方舟 Seedream/Seedance`、`智谱 CogView/CogVideoX`。

## [v1.28.0] — 2026-12-31

### 全链路生图 / 改图 / 生视频能力完善与原生媒体工坊

- **Google Gemini Veo 原生视频生成全链路（`multipart.js`、`custom-api/index.js`、`proxy-gateway.js`）**：
  - 完整适配 Google Gemini Veo 异步长任务（`:predictLongRunning` → `GET /v1beta/{operationName}` → 鉴权 MP4 内容流式下载及 302 安全重定向），通过 URL-safe `veo_<base64url>` ID 无缝映射为标准 OpenAI `/v1/videos` 协议，支持文生视频、图生视频（`input_reference` multipart/Base64）、画幅比例、720p/1080p 分辨率、时长、负向提示词与 RAI 安全过滤透传。
  - `custom-api` 在 `upstreamProtocol: 'auto'` 面对 `generativelanguage.googleapis.com` 时自动切换为 `google-gemini` 原生协议；同步完善 Gemini 原生 `images-variations`、`imageSize`（`1K`/`2K`/`4K`）与 `output_format`（`png`/`jpeg`/`webp`）。
- **多协议视频端点、持久化任务亲和与防重复扣费（`proxy-gateway.js`、`app.js`）**：
  - 新增 `/v1/videos/generations`、`/v1/videos/generations/:videoId`、`/v1/videos/generations/:videoId/content`（及 `/:channelId/v1/...`）兼容路由，完整支持 NewAPI / OneAPI / Kling / Seedance / CogVideoX / Wan 等第三方生视频中转。
  - multipart 解析原生保留 `input_reference` 图像帧为可用 `data:` URL 与原始二进制分片；`resourceAffinityMap` 扩展识别 `id` / `video_id` / `task_id` / `data.id` / `data.task_id` 并持久化至 SQLite `app_meta`（`media_resource_affinity_v1`），服务重启后在途视频轮询与下载仍精准命中原账号与 Key；为已发出的计费视频提交增加不确定网络中断防重复扣费护栏。
- **全渠道生图能力增强与模型元数据补齐（`modelscope-shared`、`mobook`、`gemini`、`admin-channels.js`）**：
  - ModelScope 异步生图支持 `response_format: 'b64_json'`（经 SSRF 守卫的受控出站拉取回填），`images-edits` 自动将标准 OpenAI multipart `image` 映射至 `image_url`，并扩展生图/改图模型自动识别。
  - Gemini Web 接入 `/v1/images/generations` 流式转标准 OpenAI Image JSON 桥接；MoBook 生图透传补齐 `rawPassthrough` 与模型目录识别；自定义 API 扩展覆盖 Seedance / Kling / Wan / Hailuo / CogVideoX / Vidu / PixVerse / Grok Imagine / Midjourney / Flux Edit / SeedEdit 等模型能力推断。
  - `/v1/models`、`/:channelId/v1/models` 全部 4 个模型查询端点统一输出 `supports_image_generation`、`supports_image_editing`、`supports_video_generation`；保留用户自定义 `video`/`videoGeneration` 能力配置并避免纯视频模型混入 AI 助手对话模型列表。
- **管理端实测 API 与原生「生图 / 生视频工坊」控制台（`cph-media-studio.js`、`cph-router-pro.js`、`cph-pro-views.js`、`cph-pod-studios.js`）**：
  - `/api/test-model` 扩展支持 `images-edits`、`images-variations`、`videos`、`videos-generations`（自动剥离管理控制字段），新增管理员鉴权保护的 `GET /api/test-video/:videoId` 与 `/content`；自定义 API 单端点诊断弹窗支持生图/生视频实测、内联画廊与视频进度刷新播放。
  - 新增 `web/overlays/cph-media-studio.js`（挂载于「全局智能路由 → 生图 / 生视频工坊」），提供文生图、改图/局部蒙版/变体、文/图生视频、图片一键送入改图或生视频首帧、异步任务自动轮询进度条、原生 `<video>` 播放下载与一键复制 cURL。

## [v1.27.4] — 2026-12-31

### Meta Muse Code 全链路接入自升级、29 路官方探测与协议提取器

- **扩展官方版本探测至 29 路（`version-sync.js`、`disguise-audit.js`、`protocol-sync-manager.js`）**：
  - 将 `muse`（Meta Muse Code）正式加入 `CLIENT_VERSION_DEFAULTS`（基准版本同步自真实线上 `0.1.0` → **`1.5.5`**）并将 `BUILTIN_CLIENT_CATALOG` 切换为 `autoProbe: true`。
  - 优先探测官方清单 `https://api.meta.ai/muse-code/channels/muse-stable`（如 `1.5.5-R11585.1` 提取 `1.5.5` 与 `@muse-code/sdk` 对齐），异常时自动回退 npm 双源 `@muse-code/sdk/latest`（`npmmirror` / `npmjs`）。
  - `resolveArtifactUrl('muse', version)` 解析约 358KB 的同版本 `@muse-code/sdk` tarball（避免拉取 562MB 原始二进制），`CONSTANT_SPECS` 纳入 `MUSE_DEFAULT_VERSION` 审计。
- **Muse 协议热补丁、MSP 指纹提取与 `executeActivity` 契约修复（`src/channels/muse/index.js`、`disguise-ai-analyzer.js`）**：
  - 接入 `getMuseApiVersion()`（`getDynamicRuntimeVersion('muse', 'api_version', MUSE_API_VERSION)`），支持运行时热更新 `muse-build/{{version}}` 与 `x-api-version` 并可原子回滚。
  - 增强 `disguise-ai-analyzer.js` 对 `api.meta.ai`、`muse-build/*`、`x-tbh-*`、`x-meta-ai-*`、`x-api-version` 及 **`STAMPED_SCHEMA_FINGERPRINT`（MSP 协议指纹）** 的识别提取，准确支撑 Tier 1/2/3 分级复审。
  - 修复 `muse` 渠道 `executeActivity` 与调度器/金丝雀调用签名不一致（`(activityId, account)` 与 `{ success, ok }` 双兼容），打通实网只读额度探活。

## [v1.27.2] — 2026-12-31

### 三级协议升级分层门禁（Tier 1 / Tier 2 / Tier 3）与独立只读 AI 复审

- **确定性三级分层分类器（`disguise-ai-analyzer.js`）**：
  - 新增 `classifyProtocolUpgrade`，始终基于原始变更证据重算分级（不轻信模型自报级别）：**Tier 1（声明式配置升级）**、**Tier 2（轻量端点迁移：严格要求 1:1 匹配且非鉴权/非签名同源字面路径重写）**、**Tier 3（协议内核 `Protocol` / 加密签名 `Crypto` / 鉴权 `Auth` / `Schema` / 高风险或未覆盖端点变更）**。
  - `parseUpgradeReport` 扩展支持 `Protocol`、`Crypto`、`Auth` 变更字段，且严禁在提示词与输出中暴露密钥或签名实现。
- **Tier 2 强制实网验证与 Tier 3 独立 AI 复审静默留版（`disguise-watch-manager.js`、`cph-pro-views.js`）**：
  - Tier 2 端点迁移强制经由 AI 升级与实网金丝雀在线验收（未通过立即整包回滚，禁止绕过走纯版本号部署或降级）。
  - Tier 3 变更自动触发独立只读二次复审（`reviewTier3`：`incompatible` / `disputed` / `insufficient`），复审拦截后以 `ai_review_hold` 静默保留当前可用版本、禁止绕过部署/推送（仅在复审服务暂不可用 `unavailable` 时自动退避重试），不制造无意义告警刷屏；前端卡片清晰展示分级标签与复审摘要。

## [v1.27.1] — 2026-12-31

### 零误报静默巡检与永久失效账号自动隔离

- **永久吊销账号自动停用隔离（`channel-scheduler.js`）**：
  - 持久化记录单账号连续刷新令牌吊销次数（`account_refresh_revocation_v1`，凭据变更或续期成功自动清零）；对连续 2 次明确不可逆吊销（`STS5.1806` / `invalid_grant` / `token_revoked` 等）或连续 3 次返回空令牌且近 24 小时无成功对话流量的账号，自动停用隔离（保留全部凭据与余额记录供后续重登恢复），从根源阻断失效账号每日刷屏 401 签到失败与无限期 `auth_expired` 告警。
- **零噪声协议巡检与告警消退（`protocol-watch-manager.js`、`canary-verifier.js`、`cph-router-pro.js`）**：
  - `webhookWarning` 仅在用户主动开启 `alertWebhookEnabled` 且缺少地址时提示，静默模式下不再在控制台常驻红框警告；无开放告警且已有巡检/活动记录时总状态显示健康绿灯。
  - `upstream_down` / `rate_limited` 等瞬态活动异常仅在近 24h 且最新运行仍失败时告警，过时历史超时或已被新主因替代的旧告警自动消退。
  - 已打开的 `no-traffic` 发布锁定在映射渠道全部无启用账号（零线上暴露风险）时自动解除锁定（仍严格保留 `regression` / `degraded` 人工复核门禁）。
  - 多目标故障转移路由在仍有健康可用目标且无失效固定绑定时不再因单个停用备选渠道误报“路由告警”。
- **探测稳定性加固（`version-sync.js`）**：
  - `loomy` 官方版本探测升级为 3 次指数退避重试 + `Connection: close` + 12s 超时，消除并发开机巡检偶发 `fetch failed`。

## [v1.27.0] — 2026-12-31

### 反代协议热补丁引擎、安装包提取精度修复、28 路官方版本探测与多账号金丝雀自愈

- **扩展可热生效的反代协议层（`protocol-sync-manager.js`、`account-transport.js`、`disguise-ai-analyzer.js`、`disguise-watch-manager.js`）**：
  - `applyRuntimeProtocolOverrides` 与 `ProtocolSyncManager` 除版本号 / UA / 请求头外，新增 5 项安全可热更新且可原子回滚的协议配置原语：`runtimeVersions`（`chrome`/`electron`/`bun`/`cli`/`vscode`/`version_code` 动态运行时版本号与 `{{runtime.*}}` 模板插值）、`removeHeaders`（移除弃用非鉴权头）、`pathRewrites`（严格同源路径前缀重写）、`queryParams`（非敏感查询参数）、`bodyDefaults`（非核心 JSON 默认字段）；`AccountTransport` 出站链路同步写回重写后的 `url` / `headers` / `body`。
  - 非高危且附带有效同源 `pathRewrites` 的 `Endpoint` 变更可经主动金丝雀校验热生效，校验失败立即整包原子回滚并降级重试；AI 升级时始终同步最新 `notes`，消除旧分析备注长期残留问题。
  - 将 `getDynamicRuntimeVersion` / `getDynamicClientVersion` 接入 `autoclaw-shared`（Chrome/Electron）、`workbuddy-shared`（CLI）、`opencode`（Bun）、`github-copilot`（VS Code Editor-Version）、`opendesign`、`meoo`（消除硬编码旧 `Chrome/147`）、`mobook`、`bailucode`、`minimax-shared`。
- **修复大体积官方安装包解包提取器（`disguise-ai-analyzer.js`）**：
  - 过滤 VS Code 内置语言语法扩展（`bat`/`cpp` 等），优先提取 `resources/app/product.json`、`extension/package.json` 及品牌扩展核心包（如 `kiro.kiro-agent/dist/extension.js`、`cline`/`copilot-chat`），解决 `kiro` 297MB 归档被误抓为 `bat 10.0.0` 的问题；自动识别并解压 VS Code Marketplace 的 gzip 封装 `.vsix` 扩展包；将单文件扫描上限提升至 12MB；修复 `miniHeaderRe` 逗号数组误配、`opencode-go` 误识别及文档 URL 噪声。
- **扩展官方版本探测至 28 路 + 稳定性修复（`version-sync.js`、`disguise-audit.js`）**：
  - 新增 `githubCopilot`（VS Code Marketplace）、`cline`（VS Code Marketplace）、`factory`（npm `droid`）、`opendesign`（npm `opencode-opendesign-auth`）4 路真实官方版本探测与制品下载地址解析；修复 `kimiCodeCli` 阿里云镜像正则缺少反斜杠缺陷；`loomy` 探测增加自动重试。
- **多账号智能金丝雀与协议告警生命周期自愈（`canary-verifier.js`、`protocol-watch-manager.js`）**：
  - `verifyDeployedClient` 优先选取未冷却、无近期 401 报错且余额更高的启用账号，最多探测 6 个账号并支持 `syncModels` 二级只读探活，解决混合失效/健康账号渠道（如 `raccoon`）金丝雀 `inconclusive` 问题；同时离线校验所有扩展协议覆写字段。
  - 修复 `classifyFailure` 将 `model is not found` 误判为 `endpoint_gone` 及 `classifyActivityFailure` 在 AutoClaw 2.9+ 回退 401 失败时误判为 `endpoint_gone` 的缺陷；无复发过期渠道告警、被新主因替代的旧活动告警与可通过实时金丝雀重验的 `no-traffic` 发布死锁支持自动消退。

## [v1.26.1] — 2026-12-30

### 签到与日常活动全天容错与自动兜底补签引擎

- **修复中文超时与明确上游错误不重试缺陷（`channel-scheduler.js`）**：
  - `isRetryableScheduledFailure` / `isTransientCheckinFailure` / `isDefiniteRetryableFailure` 新增中文 `请求超时` / `超时`、`temporarily unavailable`、`HTTP 5xx`、`429`、`Proxy connection timed out`、`aborted`、`TLS` 等识别，消除因“请求超时 (20000ms)”或“HTTP 503”被直接判死或误归为 `uncertain` 导致全天漏签的问题；同时保留原始未捕获写套接字中断（如 `read ECONNRESET`）的 `uncertain` 防重放保护。
  - 发送前网络/代理连接超时自动驱逐失效代理连接池（`agentFactory.evictAccount`）后立即重试 1 次。
- **7 轮全天递进退避 + 午夜前末次保底**：
  - 退避队列从 3 轮（仅覆盖约 2 小时）升级为 **7 轮递进退避（`5m → 15m → 30m → 1h → 2h → 3h → 4h`，覆盖全天约 10.8 小时）**；长退避跨午夜时自动钳位至北京时间 `23:40` 执行当天最后一次补签，不再过早放弃。
- **每日 4 轮自动兜底补签巡检（`12:30 / 16:30 / 20:30 / 22:30 Asia/Shanghai`）**：
  - 新增 `startDailyCatchupMonitor` / `runDailyCatchupSweep`：对已过当日计划时间仍未签到成功的启用账号自动补签；自动跳过已成功、正在执行、`uncertain`、人机滑块（3007）及未重登的永久失效鉴权，而**当早间 401 失败的账号重新登录/续期后自动清理旧失败状态并补签**。
  - 修复 `recoverMissed` 因常规额度/令牌刷新推进 `account.updatedAt` 而错误跳过重启补签的缺陷，并放宽支持多时段/按周 Cron。
- **新增接口与控制台展示**：
  - 新增 `POST /api/channels/:channelId/activities/catchup` 与 `POST /api/global/activities/catchup`；`cph-activities-v2.js` 展示全天容错策略与最近兜底补签结果。

## [v1.26.0] — 2026-12-30

### 自主迭代升级闭环引擎（智能解包、防误判、主动金丝雀校验、自动回滚降级自愈与经验库）

- **持久化迭代经验库与异常版本隔离（`upgrade-experience.js`）**：
  - 在 SQLite `app_meta`（`upgrade_experience_v1`）中持久化记录每个客户端的成功收敛、失败根因、回滚记录与隔离版本（`quarantined`）；回滚原因自动沉淀为后续 AI 分析的 `historicalExperience` 提示，并在附加头/UA 覆写导致回滚时自动收敛策略为 `version-only-safe`。
  - 同一异常版本在安全降级仍验证失败后自动隔离，避免无限循环回滚；上游发布更新版本后自动解禁。
- **消除 AI 分析误判与多源安装包智能提取（`disguise-ai-analyzer.js`、`disguise-audit.js`）**：
  - 引入 `isMaterialEndpointChange` / `isMaterialSchemaChange`，明确区分“未变更审计说明 / 发布 CDN 域名 / 第三方供应商目录”与真实破坏性接口/契约变更，消除低风险更新被误拦截的死循环；保留真实破坏变更与高风险拦截门禁。
  - 增加 AI 严格 JSON 校验失败后的单次自校正二次重试（回传具体校验错误）。
  - 升级安装包解析器：`kiro` / `trae` 优先拉取官方 Linux `.tar.gz` 归档，`qoder` / `phanthyLauncher` 支持 `npmmirror` + `npmjs` 双源降级，`modelscopeSdk` / `kimiCodeCli` 支持 PyPI + 阿里云镜像降级；大体积 Electron/VSCode `.tar.gz` 启用选择性核心文件解包（跳过数百个 `locales` / 二进制噪声），Windows `.exe` 支持 `innoextract` 与 `strings` 兜底。
- **全自动多轮自愈迭代与主动金丝雀验证（`disguise-watch-manager.js`、`canary-verifier.js`、`protocol-watch-manager.js`）**：
  - 突破“仅首次发现触发一次”的瓶颈：巡检与独立恢复定时器自动覆盖旧待处理版本（保留最早发现时间以准确核算积压）、按指数退避重试下载/分析/部署失败项；部署→金丝雀→回滚临界区通过 `_withDeployLock` 严格串行，避免并发覆盖回滚快照。
  - 新增 `verifyDeployedClient` 主动只读金丝雀探活（优先执行渠道 `quota` 只读活动或 `syncModels`，自动跳过单号过期 401/代理超时并验证次优健康账号，无启用账号时执行离线配置与请求头校验）；验证失败秒级自动回滚并降级为纯版本号安全模式自动二次重试。
  - 解除 `ProtocolWatch` 零流量死锁：通过实网金丝雀或离线校验且无失败请求的发布在 6 小时观察窗结束时正常结案（`canary-verified` / `offline-verified` / `no-enabled-accounts`），不再永久阻塞后续自动迭代；实网流量回归回滚时自动回调经验库与自愈队列。
  - 纯版本号客户端（如 `doubao`）在同主版本升级且通过实网金丝雀验证时可安全收敛，验证失败立即回滚。
- **控制台自主迭代状态与经验库视图（`cph-pro-views.js`、`cph-protocol-watch.js`）**：
  - 新增 `POST /api/system/disguise-watch/recover` 与 `retry` / `clear-quarantine` 操作；版本对照与审计页展示自主收敛统计、逐客户端迭代轮次/策略/金丝雀验证状态、经验库事件及一键解除隔离/立即重试迭代入口。

## [v1.24.3] — 2026-12-28

- **控制台交互与移动端样式精修**：优化积分/Token 换算器自定义进度条滑块与场景预设精确匹配（`cph-ratio-calc.js`）；统一紧凑开关热区与键盘 Esc 关闭侧栏体验、移除重复浮动菜单按钮、优化窄操作列吸顶与高频 Range 拖动防抖（`cph-ux-fix.js`）；收紧控制台卡片、按钮、弹窗与移动端安全区样式（`index-Ceh0eB5Q.css`）。

## [v1.24.2] — 2026-12-28

- 区分客户端最近检测版本、运行版本和历史成功记录；保留逐客户端连续失败数，部分巡检不覆盖未检测的客户端。展示部署阻止原因、状态保存异常及近期回滚记录。
- 系统更新显示本次启动后的自动检测时间、异常次数与预检阻止原因。修复连续异常计数过早清零、停用定时检查后表单保存冲突。
- 新安装保留原有默认值；配置损坏或数据库读取失败时暂停自动操作，拒绝非布尔开关。

## [v1.24.1] — 2026-12-28

### 全自动更新默认开启、官方客户端伪装基线刷新与新渠道协议修复

- **自动更新与伪装监测全链路默认开启**：
  - `DisguiseWatchManager` 默认启用 `enabled: true`、`downloadEnabled: true`、`auditEnabled: true`、`aiAnalyzeEnabled: true`、`autoDeploy: true`、`autoPush: true`、`notifyWebhook: true`（启动 45 秒后首次探测，之后每 60 分钟自动巡检；保留高破坏风险 / Endpoint 变更拦截、ProtocolWatch 升级前后快照与自动回滚保护，且尊重管理员手动关闭配置）。
  - `SystemUpdateManager` 默认启用 `autoInstall: true`（官方 `main` 分支）与 `runSmokeTest: true`（启动 25 秒后首次检查，之后每 360 分钟巡检，空闲且预检/烟雾全绿时自动备份升级），并在巡检回调中实时读取最新配置；前端 `SettingsUpdatePanel` 与 `SettingsDisguiseWatchPanel` 初始表单同步默认开启。
- **刷新 7 项最新官方客户端伪装基线并修复 PhanthyWork 暂停清单误报**：
  - 同步官方源最新实测版本：OpenAI Codex CLI `0.179.0 → 0.180.0`、OpenAI JS SDK `7.81.0 → 7.82.1`、Qoder CLI `1.2.3 → 1.2.6`、AI SDK Provider Utils `5.0.98 → 5.0.99`、WorkBuddy 国际版 `5.12.5 → 5.13.4`、豆包 PC `3.51.0 → 3.51.4`、PhanthyWork `2.56.1 → 2.56.3`。
  - 修复 `version-sync.js`：`sanitizeVersion` 过滤无效 `0.0.0`，`phanthyWork` 在官方更新清单暂停（`version: "0.0.0"`）时自动从安装包 `url` 提取真实版本号。
- **修复 Magpie 新增渠道网关入参协议字段**：
  - 修正 `muse`、`github-copilot`、`minimax-shared`、`mobook`、`bailucode`、`factory`、`nous` 读取网关真实字段 `req.rawProtocol` / `req.protocol`（修复原生 Responses / Messages / Embeddings / Images 透传与 Factory Chat→Responses 非流式参数），并补充对应单元测试与烟雾测试第 109 项。

## [v1.24.0] — 2026-12-28

### Magpie 生态高价值反代全量扩展（新增 11 个纯 HTTP 独立反代分舱，总渠道数 28 → 39）

- **Meta Muse Code（`muse` · Meta One）**：完整适配 Meta OIDC 设备码授权（`auth.meta.com` → `dca:` → `/muse-code/key` 签发 `LLM|` Key）及静态 Key / `auth.json` 直录；原生 OpenAI Responses API（`api.meta.ai/v1/responses`）与 `muse-wonder-1.0` / `muse-spark-1.3`（1M 上下文）动态模型目录；自动 `x-tbh-contributor-mode`、`tool_choice` 与 `custom` 工具转换及 5h/7d 订阅窗口额度查询。
- **GitHub Copilot（`github-copilot`）**：支持 GitHub.com 与 GitHub Enterprise 设备码授权及 OAuth Token 直录，自动换取并续期 Copilot 推理短令牌，支持 OpenAI Chat / Responses 双协议、`X-Initiator` / `Copilot-Vision-Request` 识别、实时 `/models` 与月度 Premium 请求额度查询。
- **MiniMax Code 国内版 & 国际版（`minimax-code-cn` / `minimax-code-intl`）**：支持官方 PKCE OAuth 设备码授权与自动续期、原生 Anthropic Messages 协议（含 `Accept-Encoding: identity` 真流式）、官方 MD5 签名账号接口、**每日签到领免费积分**与积分/M Plan 窗口查询。
- **书灵墨宝（`mobook`）**：支持手机号短信验证码（独立 `deviceToken` 不顶掉网页端）、Cookie（`_tk`/`_uid`）与 `dcg-` Key 登录，覆盖 Qwen4 / Kimi-K3.1 / GLM-5.4 / DeepSeek-V4 / MiniMax-M4，支持原生 `/v1/images/generations` 生图、动态墨滴倍率同步与**每日签到领墨滴**。
- **秒悟（`meoo`）**：支持官方 CLI 设备授权自动复用项目 AK（及个人 AK / Cookie 直录），提供 OpenAI 兼容网关、实时模型目录、积分及 7 天过期批次查询与**每日登录积分签到**。
- **白鹿 BAILU（`bailucode`）**：单 Key 原生支持 Chat / Messages / Responses / Embeddings 四接口，配合白鹿通行证 Cookie 支持自动取 Key、通行证 Token/定向包额度读取与每日签到。
- **Open Design Cloud（`opendesign`）**：支持 CLI 设备码授权自动获取 `controlKey` + `runtimeKey`，接入 Design Plan 实时模型目录（内置输出上限保护）及 5h/7d 信用窗口与美元钱包余额查询。
- **Cline（`cline`）**：支持 WorkOS 设备码授权（自动 `/auth/register` + `/auth/refresh`）与 API Key 直录，接入 `cline-free/*` 免费模型、ClinePass 与按量模型，自动解包非流式 `{ data }` 响应并支持 USD 余额与周期限额查询。
- **Factory Droid（`factory`）**：支持 WorkOS 设备码授权（美/欧区域与 `whoami` 组织自动识别）与 `fk-` Key，按模型族自动分流 `/api/llm/a/v1/messages`（Anthropic）、`/api/llm/o/v1/responses`（OpenAI）与 `/api/llm/o/v1/chat/completions`（Core 开源模型），含 5h/7d/30d Standard/Core 限额追踪。
- **Nous Portal（`nous`）**：支持 Hermes CLI 设备码授权与轮换 Refresh Token 自动续期，直连 `inference-api.nousresearch.com/v1` 并实时同步模型目录。
- **控制台与测试升级**：Web 控制台新增 11 个渠道品牌徽章、通用设备授权码展示与一键复制面板、渠道专属令牌直录表单及全链路规范化前缀同步；新增 `tests/channels/magpie-channels.test.ts` 与烟雾测试第 108 项。

## [v1.23.0] — 2026-12-28

### OpenAI / GPT 多模态与生态接口全量兼容

- **OpenAI Responses 内置工具全链路保留**：`parseOpenAiResponsesSseStream`、`formatCanonicalToResponsesSse` 与 `aggregateCanonicalStreamToJson` 全面支持 `image_generation_call`（含流式 `response.image_generation_call.partial_image`、最终 `result` Base64 与 `revised_prompt`）、`web_search_call`、`code_interpreter_call`、`file_search_call`、`mcp_call` 及 `url_citation` 等 `annotations`；`openGatedCanonicalStream` 放行纯生图/内置工具流，不再误报 `502 上游返回空流`；跨协议调用 Responses 上游生图时自动转出 `message.images`（Chat）或 Markdown 图片（Anthropic）。
- **OpenAI Chat / Gemini 原生多模态输出兼容**：`parseOpenAiSseStream` 支持 `delta.images` / `message.images`、数组形态 `content`（`image_url` / `output_image`）、`delta.audio` 与 `annotations`；`parseGeminiSseStream` 支持 `inlineData` 图像/音频输出；`openAiChatToGeminiBody` 透传 `modalities`（`responseModalities`）、`image_config` 与 `web_search`（`googleSearch`），并对 `gemini-*-image*` / `nano-banana*` 自动开启 `["TEXT","IMAGE"]`。
- **标准 `multipart/form-data` 二进制透传与流式生图**：`src/core/protocol/multipart.js` + `app.js` 保留原始多部分文件二进制流并在转发时安全重写 `model` 字段，彻底修复 `/v1/images/edits` 发往 OpenAI / GPT / NewAPI 反代时的格式不兼容问题（同时完整兼容魔搭 ModelScope 的 JSON 异步生图）；`/v1/images/generations` 支持 `stream: true` SSE 流式出图，并兼容 Google Gemini 原生 `:predict`（Imagen 3/4）与 `:generateContent`（Gemini Image）到标准 OpenAI 图像格式转换。
- **补齐 OpenAI 生态非对话端点（全局 `/v1/*` 与分舱 `/:channelId/v1/*`）**：新增 `/v1/images/variations`、`/v1/audio/speech`（二进制音频流直通）、`/v1/audio/transcriptions`、`/v1/audio/translations`、`/v1/embeddings`、`/v1/moderations`、`/v1/rerank`、`/v1/videos`（含 `/:id`、`/:id/content`、`/:id/remix`）、`/v1/files`（含 `/:id`、`/:id/content`）及 `/v1/responses/:id`（查询/删除/取消/输入项），内置有界 `resourceAffinityMap` 自动把后续 GET/下载固定到创建资源的同一账号与 Key。
- **`custom-api` 全协议自动透传模式 & 控制台升级**：新增 `upstreamProtocol: 'auto'`，单端点按入站协议原样透传 `/chat/completions`、`/responses`、`/messages` 及全部生图/语音/向量/视频/文件接口；更新预设（`OpenAI 全协议`、`NewAPI / OneAPI`）、5 列协议选择卡片与模型能力识别（`/v1/models` 新增 `supports_image_generation`）。
- **`codex`（ChatGPT 订阅）能力修复**：修正默认与远端同步模型 `vision: true`（`/v1/models` 正确暴露 `supports_images: true`），`openAiChatToResponsesBody` 自动映射 `web_search_options` → `{ type: "web_search" }`。
- **测试覆盖**：新增烟雾测试第 107 项，全面覆盖上述流式/非流式、二进制、多部分表单、Gemini 图像适配与资源亲和链路（75 项单测 + 121 项烟雾全绿）。

## [v1.22.0] — 2026-12-24

包含 v1.21.0 网关一致性修复及 v1.22.0 自动更新、活动调度升级。

- 自动安装前检查网关、队列、活动、续期、备份与协议任务；保留未提交改动保护，校验目标版本、提交和服务状态。
- 签到与活动共享执行锁，保存当日重试计划；重启后对符合条件的固定时分签到补跑，结果不明的写操作等待核对。
- 后台显示任务恢复、更新决策和升级前后活动结果；增加按账号恢复判定、余额核对与通知。
- 修复单实例密钥在途预算、跨周期结算、模型别名授权、缓存失效和凭据刷新竞态。JSON 备份导入保留本期用量。
- 默认不自动安装，需管理员明确开启。升级前请备份数据库并确保 Git 工作区干净。详见 `docs/automation-upgrade.md` 和 `docs/gateway-lifecycle.md`。

## [v1.17.3] — 2026-12-19

### 客户端伪装监控 AI 对比分析与一键 AI 升级

- 新增 `src/core/disguise/disguise-ai-analyzer.js`：解包已下载的官方客户端安装包（npm tarball、wheel/zip/vsix、原生可执行文件），提取真实 User-Agent、请求头与 API 端点签名，并与现有通道伪装实现及运行时协议覆写对比。
- 伪装监控新增 `analyze`（仅生成差异结论与风险等级）与 `ai-upgrade`（分析后热部署并按需套用 AI 推荐的 User-Agent / 安全请求头覆写）动作；`/api/system/disguise-watch/action` 支持 `modelKey` 与 `applyOverrides`，配置项新增 `aiAnalyzeEnabled`（默认开启）与 `aiModelKey`。
- 控制台伪装监控面板展示 AI 对比结论（风险等级 / 摘要 / 使用模型），提供「AI分析对比」与「AI分析并升级覆盖」按钮；覆写头经过安全白名单过滤（禁用鉴权、Cookie、代理转发类头）。

## [v1.17.2] — 2026-12-19

### 魔搭工作台云端浏览器登录入口

- ModelScope 分舱工作台新增「云端浏览器登录」按钮与登录标签页，内嵌账号登录组件；CodeArts 授权链接兼容 `authUrl` 字段。

## [v1.17.1] — 2026-12-19

### 云端同代理浏览器登录全覆盖与滑块验证码支持

- 远程登录新增云端隔离浏览器模式：Gemini Web 直接浏览器登录并自动捕获 `__Secure-1PSID` / `__Secure-1PSIDTS`；Codex 与 Antigravity 支持云端浏览器自动拦截 OAuth 回调（`paste_callback`）；Kiro 新增 AWS Builder ID 设备码在线授权（`poll`）；ModelScope 国内/国际版支持浏览器登录自动捕获 `m_session_id`。
- 短信直登新增滑块支持：Loomy 接入官方极验 v4（`web/src/utils/geetest-captcha.ts`），PhanthyWork 接入腾讯防水墙（`web/src/utils/tencent-captcha.ts`）；AutoClaw 国内版新增 `captcha-config` 查询接口。
- OpenCode 新增 `engine` 登录模式与 `engineBaseUrl` 配置；邀请码支持扩展至 `stepcode`、`modelscope-cn`、`modelscope-intl`（共 16 个支持通道）。
- 账号登录表单补齐 `profileArn`、`workToken`、`webRefreshToken`、`quickProvider`、`region`、`tenantUrl`、`brmToken`、`maasBaseUrl`、`orgId`、`customHeaders`、`supportedModels` 等字段。

## [v1.17.0] — 2026-12-19

### 精简为 28 个内置分舱（移除 `magpie`）与 429 容灾 / 控制台运维增强

- **移除 `magpie` 内置分舱**：删除 `src/channels/magpie/*`、`src/routes/admin-magpie*.js`、`src/routes/magpie-embedded.js`、`web/overlays/cph-magpie-*.js`、`deploy/magpie-controller.sh`、`deploy/zyapi-magpie.service`、`docs/magpie-plugin.md`；通道注册表、模型前缀归一化、SSRF 回环白名单、计费档案、续期徽标、活动目录、协议目录、远程登录与旧数据导入同步清理。内置分舱数 29 → 28。
- **全局路由 429 沉降与健康评分**：`apply429SinkSort` 按最近 429 时间排序（最久未 429 优先），429 惩罚按 30 分钟窗口时间衰减（-50 → -20）；`cost-first` / `expiring-then-channel` / `weighted-rr` 优先避开 429 沉降目标；粘性会话在账号沉降或连续错误时自动切换健康备选；绑定 `probeOk === false` 代理的账号降权 120 分；账号连续 ≥3 次 401/403 鉴权失败自动隔离 12 小时并发送告警；冷却时长增加生产环境抖动避免惊群。
- **请求日志瘦身与可观测性**：30 秒滑窗内重复 `router-blocked` 429/503 记录合并计数（`attempts_count`）并提供 `POST /api/logs/deduplicate` 清理；`excludeBlocked429` 过滤开关；HTML 错误页与错误消息清洗为摘要；API Key 24h 统计与即将过期标记；Prometheus 新增 `cph_disk_free_bytes` 与 `cph_channel_sunk429_accounts`；网关响应统一回传 `X-CPH-Request-Id` 并在伪装报告追加 `[req:...]`。
- **控制台运维操作**：全局路由页新增「一键优化全部」（`POST /api/global-router/optimize-all`）、目标顺位上移/下移/启停（`POST /api/global-router/routes/:id/reorder-targets`）、重置动态学习上下文上限（`DELETE /api/global-router/context-limits`）；首页日志新增「已滤 429 排队 / 合并去重」；项目显示管理新增「隐藏无号项」与跨组件即时同步；AI 助手新增 `optimize_all_routes` / `deduplicate_logs` / `clear_cooldowns` / `clear_sticky_sessions` 四个工具（工具数 5 → 9）。
- **协议同步与调度**：新增 `roleMode`（off / receiver / publisher / relay）与仅接收端/仅发送端接口隔离（403）；上游地址自动剥离 `/api/protocol-sync/*` 后缀；级联推送（cascade）与 `autoPushOnDetect`；订阅失败自动降级拉取并提示 `pushWarning`；`onDeployUpdate` 覆盖任意客户端版本。
- **渠道与维护**：CodeArts STS 刷新单飞（`refreshInFlight`）；`aws-quick` 内容策略/自动检查错误映射 400；`bohrium`/`aws-quick` 文案去除 Magpie 引用；代理探测频率提升至每 2 小时；`data/disguise-downloads` 超过 3 天自动清理；夜间热备保留 5 天且 `hub-pre-v*.db` 最多保留 2 份；刷新令牌永久失效（invalid_grant / revoked 等）退避 12 小时并升级为 critical 告警；代理绑定变更时清理残留代理错误；清理冗余 SQLite 索引。
- **文档与测试**：README 更新为 28 分舱 / 109 模块 / 99 项 smoke；smoke 断言同步为 28 通道与 9 个 AI 助手工具。

---

## [v1.16.3] — 2026-12-18

- Gemini Web exposes a per-account (tier-dependent) model list. Its model sync now merges every enabled account instead of pruning the channel catalog down to the first account's list (production had shrunk to one model).

## [v1.16.2] — 2026-12-18

- Global router: canonical model keys now come from the backend for every channel, so newly added channels group correctly in the model matrix; target model dropdowns show readable names instead of internal ids (Gemini Web).

## [v1.16.1] — 2026-12-18

- Manage which projects appear in the pod grid, sidebar and Magpie directory. Browser-local display preferences never disable accounts or change routing, and can be restored even after hiding every project.

## [v1.16.0] — 2026-12-18

- Correct rate windows and Retry-After, keep queue priority through polling, release slots before backoff, enforce configured retry ceilings and expose queue diagnostics.
- Gate AI reports on detected changes and abnormal samples. Persist per-version deduplication and a rolling 24-hour call budget.
- Optional idle automatic installation for newer stable project versions on the default main branch, with mandatory checks, backup and smoke tests. Dependency and service changes require review.

## [v1.15.0] — 2026-12-18

- Magpie: apply a shared proxy to the native gateway with explicit credential confirmation and settings readback. Existing overrides are preserved.
- Optional model-call health reports after version detection, with manual analysis, last-hour comparisons, anonymous aggregate input and read-only recommendations. Off by default.

## [v1.14.1] — 2026-12-18

- Embed the official Magpie Web console as the first tab. Preserve the native page across tab changes and keep the ZYAPI directory, service controls and model sync available.

## [v1.14.0] — 2026-12-18

### Magpie 反代专区每个条目都可直接添加账号

修复「Magpie 插件 → 反代专区」中除 64 个 Key 预设外，订阅、社区插件、非直连预设均无法添加账号的问题。托管网关开启仅回环的网页控制接口，ZYAPI 通过管理员鉴权的白名单代理接管账号流程，页面内即可完成全部接入。

- **托管网关运行方式（`deploy/zyapi-magpie.service`、`deploy/magpie-controller.sh`）**：`magpie serve --web=127.0.0.1:3430`，移除 `MAGPIE_NO_ACCOUNTS=1`，通过 `EnvironmentFile=/opt/zyapi-magpie/web.env` 注入随机 `MAGPIE_WEB_KEY`（0600，控制器 `ensure_runtime` 生成）；控制器补齐 `accounts discovery on`、`/opt/zyapi-magpie/bin/claude -> /usr/bin/claude.orig` 登录 CLI 入口与 3430 `/manifest.json` 就绪检查；内存与任务上限提高到 1536M / 256 以容纳 Bun 插件与 Claude 登录。
- **账号控制台 API（新增 `src/routes/admin-magpie-web.js`，注册于 `admin-magpie.js`）**：`GET /api/magpie/console` 聚合供应商、预设、插件提供者、已安装插件、可迁移项、后台任务与历史并逐字段白名单重建；`POST /api/magpie/console` 支持 `provider.save|toggle|delete|refresh`、`key.add|toggle|remove`、`signin.start|status|callback|cancel`、`signin.claudeToken`、`plugin.prompt|signin|add|remove|toggle`、`account.toggle|forget|switch`。所有写入走固定预设 / 插件包 / 供应商标识校验；`buildProviderSaveBody` 精确构造 Azure、Remote magpie、百炼（7 区域 + 实时预设覆盖）、Cloudflare Jev、Vertex、本地服务等保存体；网页密钥仅保存在服务器端并以 Cookie 发往回环接口，错误文本与日志脱敏所有 Key / Token / `?k=` / 网页密钥；`admin-magpie-service.js` 日志同样脱敏。
- **反代专区 UI（`web/overlays/cph-magpie-directory.js`、`cph-magpie-service.js`）**：191 个非使用端条目全部可添加或管理账号——普通预设填 Key；特殊预设按类型显示端点 / Workspace / 区域 / 项目 / 凭据 / 本地地址表单；内置订阅（Claude、Codex、ChatGPT API、Copilot、Gemini）提供授权链接、设备码、验证码复制、回调粘贴、轮询、取消与 Claude Setup Token；插件型订阅与社区插件支持一键安装（后台任务轮询、告警列表与「仍然安装」确认）、停用 / 启用 / 卸载、按插件声明的登录方式（授权 / 设备码 / API Key / 引导问题）逐步登录；已有账号可启停 Key、添加 Key、移除、切换当前登录、停用、退出登录、刷新模型、移除供应商；Magpie 已撤回的 Antigravity 旧插件自动引导到目录中的 `agy` 插件。目录与账号按显式 ID、预设名与编号后缀统一匹配。
- **测试与文档**：新增 smoke test 96（构造器 / 脱敏器单测 + mock 网页 API 全链路 + 控制器与 UI 标记），更新 `docs/magpie-plugin.md`。

---

## [v1.13.3] — 2026-12-18

- Keep automatic updates, upstream connections and downstream publishing visible on the monitor home screen even when roles are off. Navigation never changes settings.

## [v1.13.2] — 2026-12-18

- Magpie opens on a native pod directory with subscriptions, community providers, vendor presets and separate downstream agents. The server controller and API share the same 64 supported key-only presets, checked by a regression test.

## [v1.13.1] — 2026-12-18

- Repair the monitor's initial configuration load and retain per-field drafts through background refreshes and role changes. Split version comparison, audit history, scheduled settings and synchronization into separate views.
- Fix both OpenCode account dialogs and refresh outdated test fixtures. Add a runtime monitor regression test.

## [v1.13.0] — 2026-12-18

- Optional, independently managed Magpie server gateway. Service controls, API-key providers, usage, catalog and explicit upstream routing; client export remains optional.

## [v1.12.2] — 2026-12-18

- Magpie: install a standalone provider module, discover permitted models dynamically and delegate authenticated transport to Magpie. No placeholder models or synthetic usage errors.

## [v1.12.1] — 2026-12-18

- Standalone Magpie console, legacy link redirect and probe/draft state fixes.

## [v1.12.0] — 2026-12-17

### 新增第 29 个内置分舱 `magpie`：Magpie 本地网关独立插件（usemagpie.ai）

将上游 [`yetone/magpie`](https://github.com/yetone/magpie) 本地 LLM 网关作为**内置插件**直接集成进 ZYAPI：无需额外进程，新增 `magpie` 反代分舱 +「系统设置 → Magpie 插件」插件中心 + 伴随 Magpie 提供者插件源码生成。

- **协议与配置核心（新增 `src/channels/magpie/config.js`）**：默认端口 `3425`（`MAGPIE_GATEWAY_PORT` / `MAGPIE_GATEWAY_URL` 可调）、URL 规范化（去 `/v1/...` 后缀、`localhost` → `127.0.0.1`、拒绝内嵌凭据）、`resolveMagpieProtocol`（`auto` 按客户端协议零翻译，Chat 请求 `anthropic/*`/`claude-*` 自动切原生 Messages）、模型别名（`magpie/<id>` 与裸 id）、导入链接生成（`magpie://import?...`、`https://usemagpie.ai/import#...`、`magpie import '...'`）与伴随提供者插件源码/包元数据生成。
- **分舱 Pod（新增 `src/channels/magpie/index.js`）**：`parseMagpieCredentialsInput` 统一解析对象 / JSON / URL / 纯 Key，自动派生 `magpie-<appId>` 调用名、显式网关 Key 优先、`pin` 校验、生产模式回环仅允许 3425 端口、非回环强制 https + 网关 Key；`prepareMagpieRequest` 支持 OpenAI Chat / Anthropic Messages / OpenAI Responses 原生透传与互转、`/v1/images/generations|edits`，回环目标强制直连；`classifyMagpieUpstreamError` + `magpieCooldownMs`（`X-Magpie-Limit-Reset` RFC3339 优先，429 额度 10 分钟 / 401·403 5 分钟）；`syncModels` 拉取 `/v1/models` 并以 `?kind=all` 合并图像/媒体模型；`magpieQuotaUpdateFromApi` 将 `/v1/magpie/quotas` 窗口映射为 `packages[]`（百分比 / 余额 / unlimited / 文本，`minRemain` → `remainCredits`）并汇总 `accounts`；`executeActivity('get_balance')` 探活 `/api/hello`、统计模型数、读取额度与 `/v1/magpie/usage?period=month` 并回写 `gatewayVersion/gatewayModelsCount/gatewayProbedAt`；局域网未共享导致额度接口 403 时优雅降级为提示信息。
- **插件中心 API（新增 `src/routes/admin-magpie.js`）**：`GET /api/magpie/status`、`GET/PATCH /api/magpie/config`（`app_meta.magpie_plugin_state_v1`）、`POST /api/magpie/probe`、`POST/DELETE /api/magpie/gateway-key`（一键签发/轮换仅允许 `magpie` 或 `*` 的网关 API Key，列表仅返回脱敏值）、`POST /api/magpie/import-link`、`GET /api/magpie/plugin-source`（生成 `index.mjs` + `package.json` 伴随插件与安装提示）。
- **插件中心 UI**：`web/overlays/cph-pro-views.js` 新增 `create_SettingsMagpiePanel()`（网关状态/探活、账号管理、模型目录搜索、网关 Key 与导入链接、伴随插件源码下载），`dist/web/assets/index-BFEKiyvp.js` 注册 `Magpie 插件` 系统设置页签、品牌徽标 `MG`、`magpie` 登录表单分支（`key:795`）与 `magpie/` 模型前缀归一化；`AccountsTab.vue`、`clipboard.ts`、`GlobalRouterView.vue`、`cph-router-pro.js` 同步。
- **管理端 / 登录 / 导入**：`admin-channels.js` 新增 `/api/channels/magpie/runtime`，建号 / PATCH / 导入 / 登录直录全部走 Magpie 凭据解析（PATCH 仅改 `appId` 时自动重派生调用名并清理旧网关探测缓存），模型同步触发列表加入 `magpie`；`legacy-importer.js` 识别 `magpie` / `magpie-gateway` / `127.0.0.1:3425` / `magpieGateway*`；`remote-login-manager.js` 支持 token 直录。
- **安全与调度**：`ssrf-guard.js` 新增 `isMagpieGatewayTarget()` 窄白名单（仅回环 + 配置端口，内网/元数据地址继续拦截）；`proxy-gateway.js` 透传 `X-Magpie-Session` / `X-Magpie-Account`；`credit-token-ratios.js` 新增 `magpie` 计费档案；`account-repo.js` 续期徽标「本地网关」；`activity-catalog.js` 新增 `get_balance`；`protocol-sync-manager.js` 客户端目录加入 `magpie`（`autoProbe: false`）。
- **文档与测试**：新增 `docs/magpie-plugin.md`，更新 `README.md`；新增 test 93 覆盖网关配置/导入链接/伴随插件、凭据解析、三协议原生透传与互转、mock 网关全链路（模型同步、额度、403 降级、Chat/流式/Anthropic/Responses/图像、PATCH、导出导入）、插件中心 API 与 UI 产物标记，全量 **93/93** smoke 通过。

---

## [v1.11.4] — 2026-12-17

### `gemini`（Gemini Web 网页客户端反代）对照成熟开源实现补齐协议细节
参考项目：`HanaokaYuzu/Gemini-API`（gemini-webapi）、`Sophomoresty/gemini-web2api`、`zexadev/gemini-web2api-go`（4.36.0，实网抓包与测试）。本次按实网抓包逐项对齐，保留原有接口与三协议入口。

- **认证与请求头（`core.js`）**：所有 `/app`、StreamGenerate、batchexecute 与上传请求携带 `Authorization: SAPISIDHASH <ts>_<sha1>`；补齐 `X-Goog-AuthUser`、`Referer /app`、`Accept: */*`、`Accept-Language`、`Sec-Fetch-*`；多账号 `authuser` 走 `/u/N` 路径（`geminiWebBaseForCreds`）。新增 `buildGeminiWebSapisidHash` / `geminiWebCookieSubset` / `geminiWebCookieIdentity` / `absorbGeminiWebSetCookies` / `resolveGeminiWebThinkWire` / `detectGeminiWebMime`。
- **初始化与 Cookie 轮换**：`/app` 响应头改为 document/navigation 风格，提取 `Ylro7b`（`X-Client-Pctx`），校验 `cfb2h` 形状（`boq_*_YYYYMMDD.NN_pN`），检测登录态重定向与 200 匿名页（有 Cookie 但无 `SNlM0e` 判 Cookie 失效 401）；`RotateCookies` 仅发送 `__Secure-1PSID`+`__Secure-1PSIDTS` 子集（额外 Cookie 会 401），补齐完整浏览器头与 `Referer`，401/403 判失效、429 解析 `identity.hfcr` 回退秒数（60–3600s）写入 `rotateBackoffUntil`；轮换改为 10 分钟（对应 PSIDTS 约 30 分钟寿命）并保留 60s 最小间隔与退避；Set-Cookie 吸收带身份守卫（`SAPISID`+`__Secure-1PSID` 变化即整包丢弃，防串号）。
- **StreamGenerate（99 槽）**：`inner_req_list` 由 81 扩为 99（`GEMINI_WEB_INNER_SLOTS`）；`inner[6]=[1]`、`inner[79]=mode`、`inner[80]=thinkWire`（1 普通 / 2 扩展 / 4 中等）、`inner[91]=0`、`inner[96]=think!==1?1:0`；无挂起槽 `inner[49]=40`（付费档 mode 1/3/6/8 按档位与思考档填充；Workspace 档（`jSf9Qc` 1007 → `-1`）mode 3/8 置 0；mode 8 补齐 `[6,30,49,68,83,91,96,98]` 抓包槽位）；媒体工具槽 `inner[49]=14/21/2`、`inner[55]=[[toolOption]]` / `[[videoAspect]]`；临时对话 `inner[45]=1` 仅登录态签发；匿名请求按模型 `anonMode` 发送（Flash mode 1 → 匿名 Auto mode 6、Flash-Lite → mode 1）。模型头 `x-goog-ext-525001261-jspb` 下标 14=mode、15=think、16=独立 UUID（不同于 `inner[59]`，后者与 `x-goog-ext-525005358-jspb` 一致）；`XSRF 400` 自愈（`isGeminiWebXsrfError` + 分类为 `token_expired` 触发刷新重试）。
- **上传与长上下文**：`uploadGeminiWebFile()` 改为浏览器抓包的两步 resumable 上传（`push.clients6.google.com/upload/`，`start` 返回 `x-goog-upload-url` → `upload, finalize`，带 `Push-ID`/`X-Client-Pctx`/SAPISIDHASH，`?authuser=N`），保留 `content-push.googleapis.com` 单次 multipart 兜底；`buildGeminiWebAttachmentRefs()` 按浏览器格式 `[[[ref,kind,null,mime], name, null×6, [0]]]`（kind 1 图 / 2 视频 / 3 文件 / 4 音频）；`extractGeminiWebFileData()` 支持 `image_url`/`input_image` 与 `file`/`input_file` 的 data URL，限制 10 个 / 50MiB 总量 / 25MiB 单文件（`GEMINI_WEB_MAX_*`）；提示词超过 128KB 时登录态自动把对话转成 `message.txt` 附件 + 短指令（`buildGeminiWebContextFilePrompt`，最新提问在 4–16KB 内联），匿名直接报 413。
- **用量/配额**：`parseGeminiWebUsageInfo()` 解析 `jSf9Qc` 桶：kind 1=5h、2=weekly、6=AI credits（兼容旧 metric 3）；`parseGeminiWebTier()` 识别 Workspace 1007（`GEMINI_WEB_TIER_WORKSPACE=-1`）；`fetchGeminiWebExtraQuota()`（`aPya6c`：`is_blocked`/usage%/reset）与 `fetchGeminiWebAbuseStatus()`（`GPRiHf`：`is_clean`/`status_code`/`signal`）接入 `get_balance` 活动；`buildGeminiWebQuotaUpdate()` 增加 AI Credits 包与 Workspace 显示。
- **流式解析（`stream-translator.js`）**：`parseGeminiWebStream()` 重写文本管线——`resyncOffset`（公共前缀 → ≤512 码点编辑距离对齐 → 64 字节尾部锚点，字节边界安全）解决上游改写已发正文导致后文丢失；`cleanGeminiText` 剥离代码产物块（整条产物回复降级为普通围栏）、代码围栏外 `[cite*]` 标记、生图/动作卡占位链、流尾闪烁转义；未完成流尾自动扣住半截 URL / Markdown 自动链接 / 引用标记，收尾帧统一 flush；生成式 UI 组件标签（`<Sequence>/<Steps>/<Step>/<Carousel>/<ElicitationsGroup>/<FollowUp>/<TemplateWidget>/<Timeline>/<Image>`）在代码围栏外渲染为 Markdown（流式时扣住未闭合块保证前缀稳定，`component_library` 排行/清单模板转列表）；`inner[31]` 失败话术在吐出正文前转为错误；`BardErrorInfo` 仅按具体码判定（1096 为正常结束帧，不误报），新增 1061/1100/1155 处理；从 `inner[42]`/候选提取服务端自报模型名并通过 `onUpstreamModel` 回调上报。
- **错误与冷却**：`classifyGeminiWebError` 新增 1061 账号不可用（fatal，优先于 403 判定）、1100 附件/内容拒绝（content_blocked）、1155 空响应（transient）、400 XSRF（token_expired），BardErrorInfo 具体码匹配。
- **网关与 pod**：`prepareChatRequest` 改为 async（`proxy-gateway.js` / `admin-channels.js` 调用处已 `await`），负责附件上传、长上下文转附件、档位解析（12h 缓存并持久化到 `_tier/_tierAt`）、思考档线；`absorbUpstreamResponse()` + 网关 `absorbUpstreamCookies()` 在流式与 JSON 响应后吸收 `Set-Cookie`（SIDCC / `__Secure-1PSIDTS`）并写回账号；`syncModels`/`get_balance` 透传吸收后的 Cookie；调度器轮换周期 30→10 分钟并尊重 `rotateBackoffUntil`；种子模型扩为 6 个（新增 `gemini-4-hydrogen` / `gemini-4-carbon`，合并别名）；管理端 PATCH 替换 Cookie 清理新增缓存字段并保留 `uploadStartUrl`。
- **文档与测试**：更新 `docs/gemini-web-protocol.md`、`README.md`；test 91 更新为 99 槽；新增 test 92 覆盖 SAPISIDHASH、子集轮换、XSRF 自愈、99 槽/头双写/无挂起矩阵、两步上传/附件/长上下文、Set-Cookie 吸收回写、用量 kind 6/1007/附加配额/风控、resync/清理/UI 组件渲染/1061/1100/1155/`inner[31]`，全量 **92/92** smoke 通过。

---

## [v1.11.3] — 2026-12-17

### `gemini` 分舱改为 Gemini Web（gemini.google.com 网页客户端）独立反代
- **协议核心（新增 `src/channels/gemini-web-shared/core.js`）**：实现 gemini.google.com 网页客户端协议——Cookie 会话解析（Cookie 字符串 / 浏览器 Cookie JSON 数组 / Cookie 对象 / `sessionJson`，合并 `Set-Cookie` 时保护有效认证 Cookie）、`GET /app` 初始化提取 `SNlM0e`/`cfb2h`/`FdrFJe`/`TuX5cc`/`qKIAYe`（`maxHeaderSize` 提升到 128KB 以容纳约 30KB 响应头）、`POST accounts.google.com/RotateCookies` 轮换 `__Secure-1PSIDTS`、StreamGenerate 请求构造（81 项 `inner_req_list` + 模型头 `x-goog-ext-525001261-jspb` / 会话 UUID）、`batchexecute` RPC（`otAQ7b` GetUserStatus 模型目录与账号状态、`jSf9Qc` GetUsageInfo 5 小时/每周用量、`qpEbW` CheckGeminiQuota、`aPya6c`/`GPRiHf`）、`content-push.googleapis.com/upload` 文件上传、模型容量推导与解析、错误分类与冷却。
- **流式解析（`stream-translator.js`）**：新增 `parseGeminiWebStream()` 与 `upstreamProtocol: 'gemini-web'` 分发，采用括号配对扫描器（字符串/转义感知）提取 `)]}'` 后的帧，不依赖长度标记；支持候选文本 delta 对齐、思考过程（`candidate[37]`）、卡片内容兜底、indicator 完成判定、上游错误码（1013/1037/1050/1052/1060）与工具调用提示词协议（`buildGeminiWebToolTurn`）。
- **分舱 pod（`src/channels/gemini/index.js`）**：`meta` 改为「Gemini Web (gemini.google.com)」，登录方式为粘贴网页 Cookie + 可选 `language`/`endpoint`；`ensureReadyForChat`（30 分钟轮换 / 20 分钟初始化）、`prepareChatRequest`（模型解析 + StreamGenerate）、`refreshCredentials`、`syncModels`（GetUserStatus 动态模型目录，写入 `capabilities.geminiWeb`）、`executeActivity('get_balance')`（状态校验 + 用量/配额）；内置 4 个种子模型（`gemini-auto` / `gemini-flash` / `gemini-flash-lite` / `gemini-pro`）。
- **网关（`proxy-gateway.js`）**：`streamPrepared()` 对字符串/表单体与 `gemini-web` 保留原请求体（不再被 `{ ...body, stream: true }` 破坏）并设置 `Accept: */*`；401 刷新与聊天前 `credentialFingerprint` 纳入 `cookieHeader/at/lastInitAt`；调试日志脱敏 `at=`。
- **传输（`account-transport.js`）**：`sendRawHttp()` 支持 `maxHeaderSize` 选项（8KB–1MB 夹取）。
- **管理端与登录（`admin-channels.js` / `remote-login-manager.js` / `legacy-importer.js`）**：创建/导入/登录直录/PATCH 凭据替换全部走 Gemini Web Cookie 解析；PATCH 替换 Cookie 时保留 `language/endpoint/rotateUrl/uploadUrl/email` 并清理缓存令牌；身份去重键改为 `psid`；旧数据识别 `gemini` / `gemini-web` / `gemini.google.com`。
- **续期与调度（`account-repo.js` / `channel-scheduler.js` / `activity-catalog.js` / `credit-token-ratios.js`）**：续期徽标 `Cookie 会话` / `缺 Cookie`；调度器按 30 分钟轮换 / 20 分钟初始化主动刷新；活动描述与计费档案更新为 Gemini Web。
- **伪装与版本同步（`version-sync.js` / `protocol-sync-manager.js` / `disguise-audit.js` / `cloudcode-shared/core.js`）**：`CLIENT_VERSION_DEFAULTS.gemini` 改为 Gemini Web 手动项（无公开探测源，加入 `NO_PROBE_CLIENT_KEYS`）；新增 `geminiCli`（0.74.0，保留 npm 探测与安装包解析）作为 CloudCode 参考客户端；客户端目录扩为 18 项；UA 动态 Chrome 版本。
- **前端（`web/src/components/AccountsTab.vue` + `dist/web/assets/index-BFEKiyvp.js`）**：Gemini 登录表单改为 Cookie 文本框 + 语言输入，Antigravity 保留 OAuth 表单。
- **文档**：新增 `docs/gemini-web-protocol.md`；更新 `docs/antigravity-gemini-protocol.md`（改为 Antigravity/CloudCode 参考说明）、`README.md` 渠道表与 smoke 数量。
- **测试**：test 88 收敛为 Antigravity + CloudCode 回归；新增 test 91 覆盖 Gemini Web 协议全链路（Cookie 解析、端点白名单、初始化、StreamGenerate 构造、帧解析、流式翻译、模型/配额、错误分类、mock 上游三协议端到端、并发单飞刷新、管理端 PATCH、计费/续期/调度/导入/伪装与前端产物标记），全量 **91/91** smoke 通过。

---

## [v1.11.2] — 2026-12-17

### 深度审计修复：v1.11.0 三分舱并发刷新、额度解析、凭据替换、模型保留、版本探测与安装包解析
- **并发刷新单飞（`proxy-gateway.js`）**：聊天前 `ensureReadyForChat()` 改为在 `refreshMutex.runExclusive(accountId)` 内重新读取最新账号并比对 token 指纹，原子写回 `accountRepo.update` 并清理认证冷却；并发请求只触发一次刷新，Codex 轮换后的 `refresh_token` 不会互相覆盖或造成 `refresh_token_reused`。
- **Codex 官方额度 schema（`src/channels/codex/index.js`）**：`quotaUpdateFromUsage()` 支持官方 `/backend-api/wham/usage` 结构（`rate_limit.primary_window/secondary_window` 的 `used_percent` / `limit_window_seconds` / `reset_at`、`additional_rate_limits`、`credits`、`spend_control.individual_limit`）并兼容旧版 `rate_limits` 形状；输出 `remain = 100 - maxUsed`、`total`、`used` 与分窗口 `packages[]`。
- **Codex 刷新双规则（pod + 调度器）**：`ensureReadyForChat()` 与 `shouldProactivelyRefreshAccount('codex')` 同时实现「access_token 距过期 ≤5 分钟」与「`lastRefresh` 早于 8 天」两条官方刷新规则，并支持从 access JWT `exp` 推导过期时间。
- **CloudCode 过期推导（`cloudcode-shared/core.js`）**：`ensureCloudCodeReady()` 缺 `expiresAt` 时从 access JWT `exp` 推导；`parseCloudCodeAuthInput` 保留 `tierName`。
- **管理端 PATCH 凭据替换（`admin-channels.js`）**：`codex/gemini/antigravity` 更新时只把本次提交的凭据字段（含 `sessionJson`）交给解析器，旧库中的 `accessToken/refreshToken` 不再覆盖新粘贴的 JSON；同时清理 camelCase 旧字段，并保留 `endpoint/tokenUrl/projectId/tier/clientId/clientSecret` 与仅轮换单个 token 时的其余身份字段。
- **手动模型保留**：`POST /api/channels/:channelId/models` 新建模型自动写入 `capabilities.manual: true`，不再被后续远端目录同步误删。
- **版本探测跳过无源客户端**：新增 `NO_PROBE_CLIENT_KEYS` / `isProbeSupportedClient`，`antigravity` 无公开版本源时在 `refreshAllClientVersions` 与伪装监控巡检中记为 `skipped: 'no_probe_source'`（返回 `skippedCount/skippedKeys`），不再每轮显示探测失败；伪装监控面板显示「无公开源」并在巡检通知中提示跳过数量。
- **安装包解析**：`resolveArtifactUrl()` 新增 `codex`（npmmirror → npmjs 的 `@openai/codex@<v>-linux-x64` 平台包 `dist.tarball` + `integrity`）、`gemini`（`@google/gemini-cli@<v>`）与 `antigravity`（明确跳过）；版本号做严格字符校验。
- **端点加固**：`resolveCodexEndpoint/resolveCodexTokenUrl/resolveCloudCodeEndpoint/resolveGoogleTokenUrl` 非测试环境仅接受 `https:` + 官方域名白名单，`NODE_ENV=test` 才允许 `127.0.0.1/localhost`。
- **界面与文档**：`web/src` 补齐 `CHANNEL_BRAND` 全渠道品牌、模型前缀归一化、textarea 凭据字段、codex/gemini/antigravity token 登录表单与 `loginForm` 字段；清理打包产物中重复的死分支；更新 `docs/codex-chatgpt-protocol.md` 与 `docs/antigravity-gemini-protocol.md`（OAuth 默认值加载顺序、额度 schema、探测与安装包解析行为）。
- **测试**：新增第 90 项 v1.11.2 回归测试，全量 90/90 smoke 通过。

---

## [v1.11.1] — 2026-12-17

### 深度审计收尾：协议外接同步、在线热更新、异步热备与监控调度加固
- **协议外接同步（`protocol-sync`）**：
  - 禁止覆写的请求头扩充到代理/转发/鉴权类（`proxy-*`、`x-forwarded-*`、`x-real-*`、`cf-connecting-*`、`api-key`、`x-goog-api-key`、`chatgpt-account-id` 等前缀与精确名单）。
  - 外接发布 Key 只存 SHA-256 摘要与掩码前缀，明文仅签发时返回一次；历史明文 Key 在首次验证成功后自动迁移为摘要。
  - 待确认更新每个客户端 key 只保留最高版本（旧版本不会入队，也不会覆盖更新的待确认项）；应用按 `key@version` 精确选择并按版本从高到低执行，已应用后自动清理同 key 旧条目。
  - `syncFromUpstream` 在接收端/总开关关闭时 fail-closed；生成 `receiveKey` 后写入实时配置对象（不再写进过期引用），并在每次 await 后重新定位上游条目。
  - 推送统计口径修正：`no_matching_clients` 的跳过目标不再计入 `totalTargets`，并透传下游 `pendingCount`。
  - `_doFetch` 定时器 `unref`，支持外部 signal 与关闭时 `abortInFlightFetches()`；内置客户端目录条目的 `revision` 不再误报为全局修订号。
- **在线热更新（`update-manager`）**：
  - 重启后的 `succeeded` 必须等看门狗写入 `healthOk:true`，仅比对 commit SHA 不再直接判成功。
  - 自动检查定时器增加 generation guard，避免并发改配置产生双定时器链。
  - GitHub compare API 提交列表被截断（>250）时改为查询 `/commits/{branch}` 获取真实分支 head。
- **异步 SQLite 热备**：新增共享 `src/core/system/sqlite-backup.js`（better-sqlite3 `backup()` / node:sqlite `backup()`，仅无 API 时回退 `VACUUM INTO`）；`stats-repo.createHotBackup`、OSS 备份、管理端手动快照均改为异步在线备份并做磁盘余量检查；`listHotBackups` 同时识别手工 `hub-pre-vX.Y.Z-*.db` 备份。
- **伪装监控**：`startSchedule` 增加 generation guard；`_saveState` 写失败时记录日志并返回结果；合并重复 import。
- **界面与安全**：`isReceiver`/`isPublisher` 联合判断总开关（关闭时不再误报“已开启”）；`toggleRole` / `addUpstreamSource` 只提交变更字段；待确认更新按钮按 `key@version` 传参；版本对照与探测数量改为按快照动态显示；`autoPushOnDetect` 文案澄清其只作用于自定义探测；管理员密码最小长度提升到 8 位。
- **测试**：新增第 89 项审计回归测试，全量 89/89 smoke 通过。

---

## [v1.11.0] — 2026-12-17

### 新增三大官方订阅/云代码分舱：OpenAI Codex、Gemini CLI、Antigravity（agy），分舱总数 25 → 28
- **OpenAI Codex（`codex`）**：
  - 支持 `~/.codex/auth.json` 全文、纯 `refresh_token` 或 `access_token` 导入；自动从 `id_token` 解析 `chatgpt_account_id` / 套餐 / 邮箱。
  - 1:1 Codex CLI 0.169.0 伪装：`originator: codex_cli_rs`、`codex_cli_rs/<ver> (<os>; <arch>) <terminal>` UA、`session-id` / `thread-id` / `x-client-request-id` / `x-codex-window-id` 稳定 UUID。
  - 请求体按 ChatGPT Codex 后端规范改写：`instructions` → `input[0]` developer 消息、强制 `store:false` / `stream:true` / `tool_choice:auto` / `parallel_tool_calls`、`include:["reasoning.encrypted_content"]`、`reasoning:{effort,summary:"auto"}`、`prompt_cache_key` 与 `client_metadata`。
  - 刷新 `POST auth.openai.com/oauth/token`（`refresh_token` 轮换，网关 `refreshMutex` 单飞原子写回）；Chat/Anthropic/Responses 三协议入口；`GET /models?client_version=` 模型同步；`wham/usage` 用量窗口与 credits 查询。
- **Gemini CLI（`gemini`）与 Antigravity（`antigravity`）**：
  - 共用 `src/channels/cloudcode-shared/`：Google OAuth 凭据解析（`oauth_creds.json` / `antigravity-oauth-token` / 纯 refresh_token）、`oauth2.googleapis.com/token` 刷新（Gemini CLI 与 Antigravity 两套独立 OAuth 客户端，支持 `clientId/clientSecret` 覆盖）、`loadCodeAssist` + `onboardUser` 长任务轮询自动开通、`retrieveUserQuota` 配额桶查询。
  - OAuth 默认客户端不硬编码进仓库：按「账号 `clientId/clientSecret` → 环境变量 `CPH_GEMINI_CLIENT_ID/SECRET`、`CPH_ANTIGRAVITY_CLIENT_ID/SECRET`（或 `CPH_CLOUDCODE_*`）→ `data/oauth-defaults.json`」顺序读取；未配置时刷新会返回可操作的错误提示。
  - 请求信封 `{ model, project, user_prompt_id, request: { contents, systemInstruction, tools, toolConfig, generationConfig, session_id } }`，端点为 `v1internal:streamGenerateContent?alt=sse`；新增 `cloudcode-gemini` 上游协议解析器解包 `{ response, traceId }` 信封并复用 Gemini SSE 解析。
  - `antigravity` 默认 `daily-cloudcode-pa.googleapis.com` 与 `antigravity/<ver> (linux; x64)` UA，内置 23 个模型档位（Gemini 4 Argon/Carbon/Hydrogen/Neon 三档位、Gemini 3.5~3.8 Flash、Claude Opus/Sonnet 5.5）。
- **全链路注册**：`CHANNEL_IDS` / `registry` / 活动目录（`get_balance`）/ 调度器临期主动刷新 / 登录管理器 token 直录 / 管理路由创建·更新·导入解析与模型同步 / 旧数据导入器识别 / 模型前缀剥离 / 账号限流前缀 / 计费档案 / 续期徽标（`可续期·Codex`、`可续期·Google`、`缺RefreshToken`）/ `version-sync`（`codex 0.169.0`、`gemini 0.74.0`、`antigravity 1.5.32` + npm 探测）/ 协议同步目录。
- **前端**：品牌配色（`CX`/`GM`/`AG`）、手动令牌录入表单分支、模型前缀剥离（`codex/`、`chatgpt/`、`gemini/`、`antigravity/`、`agy/`）。
- **测试**：`smoke-test.mjs` 渠道数断言 25 → 28、版本对照行数 14 → 17，新增第 87 项（Codex）与第 88 项（Gemini CLI + Antigravity），共 88/88 通过。
- **文档**：新增 `docs/antigravity-gemini-protocol.md`。

## [v1.10.3] — 2026-12-16

### 深度审计修复：伪装更新下载、协议外接同步、在线热更新与优雅关闭
- **伪装更新（disguise-watch / disguise-audit）**：
  - 安装包下载改为手动跟随重定向（最多 5 跳），每一跳重新做 SSRF 校验；修复 GitHub Releases / VS Marketplace / npm tarball 302 到 CDN 必然失败的问题。
  - 下载增加 60s 停滞超时与 30 分钟总时长上限、写入背压处理、同一文件并发去重、下载前磁盘余量检查（至少保留 2 GiB）。
  - 部署成功后只保留当前版本安装包，旧版本自动清理。
  - 手动操作 / 后台下载 / 定时检查改为合并写回，不再互相覆盖；自动部署补记历史。
  - 已部署且无需再推送（已推送，或没有可推送的下游）的更新立即移出待处理列表，不再等下一轮检查。
  - 探测与下载 UA 跟随运行时 Chrome 伪装版本。
- **协议外接同步**：
  - 4 个公开端点在解析 body 之前按请求头完成鉴权；subscribe/unsubscribe body 上限 64KB，receive 4MB。
  - 外接 Key 只能删除自己注册的订阅；远端推送与手动应用待确认更新一律禁止降级（携带 UA/headers 也不能绕过）。
  - 开启任一角色自动打开总开关，两个角色都关闭时总开关随之关闭。
  - 远端不能把内置/已有客户端改到其它渠道；入站字段截断与版本格式校验；远端新建自定义客户端最多 200 个。
  - 拉取定时器在并发保存配置时不再分裂成多条链；接收端关闭后不再定时拉取。
- **在线热更新**：
  - 看门狗二次 fork 脱离 hub 进程树，`pm2 restart` 不再把它连带杀掉；日志改为追加写入。
  - 联网 git 操作一律隔离全局配置，`url.*.insteadOf` 镜像重写不再生效，credential helper / safe.directory 显式带入。
  - npm ci 中途失败时一定还原 node_modules；进程在更新途中退出后状态标记为中断，UI 不再卡在「进行中」。
  - 检查更新与应用更新互斥；目标提交必须是当前 HEAD 的后续提交，应用后核对 HEAD；diff 使用 `--no-renames`。
  - apply 接口只接受 `targetSha` / `forceReset` / `immediate`。
- **优雅关闭**：开启 `forceCloseConnections`，新增 `preClose` 先停调度器、给在途请求 3 秒后中止，浏览器关闭最多等待 4 秒，修复生产上反复出现的 10s 强制退出。
- **管理接口 CSRF**：非 GET 的管理请求按 `Sec-Fetch-Site` 拒绝跨站（含同站子域）来源。
- **测试**：第 80 项更新为「部署 + 推送后立即解决」语义，全量 86/86 smoke 通过。

## [v1.10.2] — 2026-12-16

### 伪装监控「协议外接同步」界面重做：接收端只负责对接，发送端相关能力默认隐藏
- **角色开关独立控制显示**：
  - 「接收端」与「发送端」两个开关改为即时保存（`toggleRole` 自动调用保存配置）。
  - **接收端（默认形态）**：只显示「对接上游协议源」输入（备注名 / 上游地址 / 对方外接 Key / 客户端范围 + 接入并同步）、已对接上游列表与「立即同步 / 移除」；公网地址、兜底定时拉取、本机接收密钥、自动热生效与待确认列表折叠进「高级设置」，默认收起。
  - **发送端未开启时隐藏**：外接 Key 签发、下游推送目标、发送端设置、全客户端协议目录、待同步卡片上的「仅推送下游 / 部署并推送下游」按钮，以及「自动对接推送给下游」选项全部不显示。
  - 开启发送端后才出现上述发布端模块与推送按钮。
- **接收端对接体验优化**：开启接收端后，若未填写本机公网地址，点击「接入并同步」时自动使用当前控制台访问源（非 localhost）作为回调地址并保存，无需手动配置即可自动注册上游实时推送。
- **测试覆盖**：新增第 86 项界面门禁测试，全量 86/86 smoke 通过。

---

## [v1.10.1] — 2026-12-16

### 伪装监控与外接协议同步「全方位审计」修复：探测改为只读、忽略可持久、对接鉴权与 SSRF 加固
- **探测不再偷偷热应用（核心修复）**：
  - `refreshAllClientVersions` 新增 `apply` 选项。后台调度（`channel-scheduler` 每 12 小时 + 启动探测）与伪装监控 `runCheck` 一律 `apply:false`，只记录官方最新版本，**不再自动改写运行时伪装版本**；新增版本只能通过「热部署」显式动作（或管理员显式调用 `/api/global/client-versions/refresh`）生效。
  - 运行时判定修正：`有更新` 与 `待同步` 均以「运行时生效版本」为基准比较，避免热部署后仍反复提示；`latest[key]` 新增 `runtimeVersion` / `dismissed` 字段。
- **忽略（dismiss）可持久**：
  - 新增 `dismissed` 墓碑记录（`app_meta` 持久化），忽略过的版本不会在下一轮巡检重新出现或再次告警；出现更高版本时仍会正常提示。基线追平后自动清理墓碑。
- **热部署真正落地校验**：
  - `deploy` 现在在注册表写入后**校验运行时版本确实生效**（不再只相信回调）；对低于运行时版本的降级目标给出明确错误。
  - `push` 不再隐式绕过部署：仅推送已生效/待生效版本给下游，部署与推送仍可组合（`pushAfterDeploy`）。
- **外接协议同步鉴权与安全加固**：
  - `/api/protocol-sync/subscribe`：外接 Key 允许范围外的客户端或 `*` 请求**直接 403 拒绝**（原实现会静默扩权至 `*`）。
  - 订阅者归属校验：不同外接 Key 不能接管同一回调地址（409）；同一 Key 重复注册只会收窄、不会放宽客户端范围。
  - 自定义探测 `probeCustomClient` 默认**只探测不写入**（`commit:true` 才热生效），控制台拆分为「探测（只看）」与「探测并热生效」。
  - 推送/上游联邦请求默认 `redirect: 'error'`，推送前重新校验回调 URL（阻断 DNS rebinding / 内网与元数据地址）；单次推送条目上限 500。
  - 外接 Key 使用计数持久化改为 5 秒节流，避免高频 feed 造成 SQLite 写放大。
- **安装包下载加固**：客户端 key/版本号严格校验 + 路径越界检查、1GiB 上限与临时文件清理、下载前 SSRF URL/DNS 校验、禁止跟随重定向。
- **清理**：移除无调用方的 `onVersionsUpdated` / `handleLocalVersionUpdates` 旧自动推送链路；`resetDynamicClientVersions()` 现在同时复位 ZCode 动态版本。
- **测试覆盖**：新增第 85 项审计回归测试，全量 85/85 smoke 通过。

---

## [v1.10.0] — 2026-12-16

### 伪装更新选择性管线：可逐项选择「下载安装包 / 热部署生效 / 推送下游 / 忽略」，并修复外接对接体验
- **逐项选择性操作（默认只探测、不自动执行）**：
  - 新增 `POST /api/system/disguise-watch/action`，支持对单个或批量待同步更新执行 `download` / `deploy` / `push` / `dismiss`。
  - `deploy` 通过 `protocol-sync-manager` 零重启热生效到运行时版本注册表（`setDynamicClientVersion` + 出站协议覆盖），无需修改源码或重启进程；`push` 可单独把版本推送给所有下游节点，也支持 `deploy` 后自动连带推送。
  - 配置新增两个默认关闭的开关：`autoDeploy`（发现新版后自动热部署）与 `autoPush`（发现新版后自动推送给下游），分别独立可选；原有 `downloadEnabled` 保持默认开启，但改为**后台异步下载**，不阻塞巡检响应。
- **修复外接协议同步对接问题**：
  - 上游注册推送回调 `/subscribe` 失败（如对方无法访问本机回调地址、SSRF 拦截或拒绝）时，自动回退到 `GET /feed` 拉取模式（`pull-fallback`），不再整体报错失败。
  - 上游新增/删除后立即重启定时拉取调度，无需手动保存配置触发。
  - 新增 `autoApplyIncoming` 选择性接收：关闭后收到的上游协议更新进入「待确认」列表（`incomingPending`），由管理员逐项「热生效 / 忽略」；新增 `POST /api/system/protocol-sync/incoming/apply`。
- **审计语义修正**：
  - 源码伪装常量 / UA / 旧版本残留改为与**内置基线**比对；运行时热升级（deploy）不再产生误导性 WARN，`versionRows` 新增 `upgraded` 标记。
- **动态伪装 UA 热生效**：
  - WorkBuddy Web UA、ModelScope Web UA、远程浏览器 Chrome 仿真 Profile 改为读取运行时 `chrome` 动态版本（`getWorkBuddyWebUa` / `getModelScopeWebUa` / `getChromeDisguiseVersion`），热部署 Chrome 新版本后出站 UA 立即生效。
- **控制台 UI（`#settings/disguise`）**：
  - 每个待同步更新卡片新增「下载安装包 / 热部署生效 / 部署并推送下游 / 仅推送下游 / 忽略」按钮，展示下载、部署、推送结果与时间。
  - 协议同步卡片新增「接收上游更新时自动热生效」开关与「待确认的上游协议更新」逐项应用区。
- **测试覆盖**：新增第 84 项端到端测试，全量 84/84 smoke 通过。

---

## [v1.9.1] — 2026-12-16

### 全 13 个支持邀请码的通道登录弹窗统一可选填写邀请码（支持直贴完整邀请链接）
- **统一邀请码能力注册与智能提取**（`src/core/auth/remote-login-manager.js`）：
  - 新增 `CHANNEL_INVITE_SUPPORT`、`extractInviteCodeInput` 与 `appendInviteQueryParam`：覆盖全部 13 个支持邀请/推荐码的通道（`phanthy-work`、`bohrium`、`raccoon`、`workbuddy-cn/intl`、`zcode-cn/intl`、`qoder-cn/intl`、`autoclaw-cn/intl`、`trae`、`loomy`）。
  - 支持直接粘贴纯邀请码或完整邀请链接（自动从 `?ref=`、`?inviteCode=`、`?invite_code=`、`?referral_code=`、`?inviter_user_id=`、`/r/<code>`、`/invite/<code>` 提取纯净邀请码）；留空时对原有登录参数与 URL 零改动。
- **全模式后端透传**：
  - 商汤小浣熊 `raccoon` 短信登录打通 `inviter_user_id` 字段及 OAuth `/authorize` 参数；
  - 玻尔科学空间 `bohrium` 云端浏览器模式与 Token 导入模式均支持可选绑定邀请码；
  - PhanthyWork、AutoClaw 国内/国际、Loomy、WorkBuddy 国内/国际、ZCode 国内/国际、Qoder 国内/国际、Trae 全部在短信直登 / OAuth 浏览器登录路径透传选填邀请码。
- **登录弹窗动态展示**：`GET /api/channels/:channelId/login/capabilities` 返回 `inviteSupport`，前端登录弹窗按当前通道与登录模式自动展示可选邀请码输入框。
- **测试覆盖**：新增第 83 项回归测试，全量 83/83 smoke 通过。

---

## [v1.9.0] — 2026-12-16

### 内置可选「协议更新外接 Key 推送与同步中心」& 全客户端可扩展协议目录
- **新增核心模块**：`src/core/disguise/protocol-sync-manager.js`，支持按需启用（默认关闭，不对外暴露），状态持久化于 SQLite `app_meta`（`protocol_sync_state_v1`），随全量备份/恢复迁移。
- **外接 Key 双向推送/拉取联邦同步**：
  - **接收端 / 订阅端（接别人的 Key → 对方更新直接推到本机）**：填写外部协议源地址与对方外接 Key（`cph_ps_...`），本机配置公网地址并开启接收端后，接入时自动调用对方 `POST /api/protocol-sync/subscribe` 注册本机 `POST /api/protocol-sync/receive` 与独立接收密钥（`cph_rx_...`）；上游一旦检测到官方新版本或手动发布协议变更，即刻实时推送到本机并**零重启热生效**；无公网地址的 NAT 机子同时支持可配置的兜底定时拉取（`GET /api/protocol-sync/feed`）。
  - **发布端 / 主控端（对外签发 Key + 主动推送下游机子）**：支持签发多把带备注与客户端白名单的外接 Key（`timingSafeEqual` 校验，免后台密码独立鉴权），自动接收下游订阅或手动登记下游机子，支持一键全量推送与 `DisguiseWatchManager` 检测到官方新版时自动广播推送。
- **全客户端可扩展协议目录（每个客户端均可加入）**：
  - 内置覆盖全部 25 个通道的 26 个客户端条目，并支持在线新增/编辑/删除任意自定义客户端（`key`、`channelId`、版本号、`User-Agent` 模板、附加请求头 JSON、自定义探测源 URL 与 JSON/YAML/NPM/PyPI/GitHub 解析）。
  - 支持 `{{version}}` 占位符实时热注入网关出站请求（严格禁止覆写 `Authorization`/`x-api-key`/`Cookie` 等鉴权头），同时同步更新 `version-sync` 运行时版本号，无需重启进程。
- **控制台 UI（`#settings/disguise`）**：在「伪装监控」设置页新增「协议更新外接 Key 推送与同步」与「全客户端协议目录」两个原生平铺工作区卡片，支持一键签发/复制密钥、接入外部源并注册推送、管理下游目标与可视化编辑任意客户端协议。
- **测试覆盖**：新增第 82 项双节点真机 HTTP 推送/订阅/鉴权/热注入端到端测试，全量 82/82 smoke 通过。

---

## [v1.8.0] — 2026-12-16

### 新增第 25 个独立反代分舱：玻尔·科学空间（`bohrium`）与全套礼包/任务/邀请自动化
- **整合社区最优 Bohrium 模型网关能力（参考 `baijiu666/magpie-bohr`、`sudojia/magpie-plugin-bohrium`、`L0NE-6/Bohrium-Daily`）原生重构入仓**：
  - **新增模块**：`src/channels/bohrium/index.js`（核心协议网关、凭证解析、仅光子 Key 自动创建与 JWT 续期、32 条内置种子目录 + 动态模型与 Sigma 光子倍率同步）与 `src/channels/bohrium/rewards.js`（全套每日任务、一次性礼包、邀请有礼与光子包明细查询）。
  - **三协议原生模型网关 + Sigma 自动兜底**：支持 `https://open.bohrium.com/openapi/model-gateway/v1` 的 `/chat/completions`、`/responses` 与 `/messages`（严格使用 `Authorization: Bearer <cpa_key>` 鉴权、不发 `x-api-key`）；仅持 `brmToken` 无 Key 时自动创建 `payment_method=photon_only` 仅光子 Key（动态携带 `/portal-config` 协议版本），创建前自动兜底 Sigma LLM 通道。
  - **双模式远程登录 & 灵活导入**：支持「云端同代理隔离浏览器登录」（打开玻尔官方桌面登录页，支持手机/微信/邮箱/CARSI 高校/国际 Google，自动捕获 `brmToken` 并自动创建仅光子 Key）与「多格式手动导入」（raw `brmToken` JWT、`Cookie:` 串、Magpie 导出 JSON、桌面 `.cookies` 数组或纯 `cpa_` API Key，支持选填绑定邀请码，**不内置任何第三方邀请码**）。
  - **后台无感 JWT 续期**：到期前 7 天自动调用 `POST /platform-gateway/v1/account/refresh_token` 续期 `brmToken`。
  - **全套 7 项礼包 / 每日任务 / 邀请活动接入 4-Track 调度中心**：
    1. `daily_checkin`：每日 5 项社区任务（Web 端 / 客户端 / 文献阅读 / 学术写作 / App 端）自动领取 + `query-events` 自动点亮 + 客户端通道回退，并顺带检测学术写作升级礼包；
    2. `academic_writing_reward`：学术写作升级礼包 **+20,000 光子**（一次性，新号入库自动触发，幂等跳过）；
    3. `desktop_register_gift`：桌面客户端首登注册礼包 **+10,000 光子**（核验 `client-activity` 后调用 `receive_photon` 并比对光子余额增量）；
    4. `novice_tasks`：新手成长任务礼包（7 项含 **200 光子 + 7 天 Plus 体验会员**，`novice_task/done` 动作上报 + 真实业务接口回退）；
    5. `invite_activity`：受邀账号（`status=bound`）活跃档自动补齐（触发 1 次 / 6 次里程碑 **5,000 + 5,000 光子**）；
    6. `get_invite_info` & `/api/channels/bohrium/referrals` & `/api/channels/bohrium/accounts/:id/referral`：读取并缓存账号专属邀请码与 `/bohrscience/invite` 分享链接，账号卡片支持一键复制；
    7. `get_balance`：聚合本月套餐光子、额外光子、`integral_page` 光子包临期时间（接入 FEFO 与临期预警）、会员等级与邀请进度，补齐 `CHANNEL_BILLING_PROFILES.bohrium` 光子计费画像。
- **控制台 UI 适配**：新增 `BH` 分舱标识、多格式导入与选填邀请码表单、账号行专属邀请码/链接一键复制胶囊与前端模型键前缀规范化。
- **测试覆盖**：新增第 81 项全链路测试（凭证解析、仅光子 Key 自动创建/揭示、JWT 续期、三协议与 Sigma 回退、模型倍率同步、全部 7 项礼包/任务/邀请活动、路由 API 与前端 parity），全量 81/81 smoke 通过。

---

## [v1.7.0] — 2026-12-16

### 内置可选「客户端伪装监控」（合并 dd-disguise-watch 能力）
- **系统设置新增独立「伪装监控」标签页（`#settings/disguise`）**：默认关闭、按需开启，无需额外进程或目录即可在控制台内完成官方客户端版本巡检与请求伪装审计。
- **后台定时巡检**：可选 `5 分钟 ~ 24 小时` 周期，复用主项目 `version-sync` 的 14 路官方探测源（`probeVersion` 已导出），发现高于内置基线的新版本后自动登记「待同步」、可选自动下载官方安装包到 `data/disguise-downloads/<key>/<version>/`。
- **更新去重与 Webhook 告警**：同一 `key + 新版本号` 只记录一次、只告警一次（12 小时去重），不再像外部脚本那样每轮重复刷事件；当内置基线通过发版追平后自动标记「已同步」并移出待同步列表。
- **请求伪装审计**：核对 14 路 `CLIENT_VERSION_DEFAULTS`、11 个通道版本常量、phanthyWork / Chrome fallback 常量、4 组 UA 字符串，并扫描旧版本残留，返回 `PASS / WARN / FAIL` 与逐条 findings。
- **新增 API**：`GET /api/system/disguise-watch/status`、`PATCH /api/system/disguise-watch/config`、`POST /api/system/disguise-watch/check`、`POST /api/system/disguise-watch/audit`；配置与状态持久化在 SQLite `app_meta`（`disguise_watch_config_v1` / `disguise_watch_state_v1`），随全量备份/恢复迁移。
- **新增模块**：`src/core/disguise/disguise-audit.js`（审计 + 安装包地址解析/下载）与 `src/core/disguise/disguise-watch-manager.js`（调度、去重、告警、状态管理）；`version-sync.js` 导出 `probeVersion` 供复用。
- **测试覆盖**：新增第 80 项端到端测试，全量 80/80 smoke 通过。

---

## [v1.6.6] — 2026-12-16

### 修复全局路由模型测试场传参 Bug、Loomy 滑块风控排障提示与 PM2 优雅停机超时
- **修复「全局智能路由 → 模型测试场 (`#router/playground`)」无法选模型/发送的问题**：
  - 修正 `web/overlays/cph-router-pro.js`（同步至 `dist/web/assets/cph-router-pro.js`）向 `ModelPlayground` 传递错误 props（`models`/`modelValue`/`onUpdate:modelValue` → `modelOptions`/`modelId`/`onUpdate:modelId` + `selectedModel`），解决从首页「前往在线实测」或全局路由进入测试场后下拉框消失、一直显示「请先在左侧选择模型」且无法选择新专区（如 PhanthyWork）模型的问题。
  - 模型下拉列表改为按「已启用账号通道优先」排序，并在未建任何全局路由的全新部署下自动选中首个可用专区模型。
- **增强讯飞 Loomy 极验 v4 滑块校验失败排障指引**：
  - 当 `loomy.xunfei.cn/api/auth/desktop/sms-challenges/:id/verify` 返回 `CAPTCHA_REJECTED` 等风控拒绝时，根据当前为直连还是绑定代理模式给出针对性排障提示（提醒避免海外/机房直连 IP、绑定干净国内代理、通过 HTTPS 访问控制台并关闭浏览器代理/广告拦截插件，或改用桌面 OAuth / Cookie 导入）。
- **部署模板加固**：
  - 为 `deploy/ecosystem.config.cjs` 补齐 `kill_timeout: 12000` 与 `merge_logs: true`，匹配服务端 10s 优雅停机窗口，防止 PM2 默认 1.6s 提前强杀在途流式请求。
- **Qoder CLI 1.1.113 伪装基线同步**：包含 `b2384d1` 中对 Qoder CLI `1.1.113` 的同步更新。

---

## [v1.6.5] — 2026-12-15

### Claude Code `/autocompact` & `context_management`、Codex CLI `/v1/responses` 与全 24 渠道深度修复
- **Claude Code `/autocompact` 与 `context_management` 全链路支持**：
  - 原生支持 `compact_20260112` 服务端上下文压缩（兼容 `pause_after_compaction: true` 返回 `compaction` 块 + `stop_reason: "compaction"`，以及 `pause_after_compaction: false` 自动预压缩后无缝续答并在流式/非流式响应中前置 `compaction` 块与 `usage.iterations`）；支持后续轮次 `compaction` 块重放（仅保留最后一次压缩摘要及其后消息）。
  - 支持 `clear_tool_uses_20250919` 与 `clear_thinking_20251015` 服务端预清理并在响应中返回 `context_management.applied_edits`。
  - 新增 `POST /v1/messages/cache_touch` 与 `POST /:channelId/v1/messages/cache_touch`；加固 `/v1/messages/count_tokens` 估算（忽略 base64 图片/签名/`redacted_thinking` 膨胀并按 `compaction` 重放截断）。
  - 统一网关客户端错误信封：对 Claude Code 上下文超限错误统一规范化为 Anthropic `invalid_request_error` / `request_too_large` 与 `prompt is too long: ... maximum` 文本格式，确保触发 Claude Code 反应式自动压缩；当上游遗漏 `usage` 时自动补齐输入/输出 token 回退估算，避免上下文进度条停留在 0。
  - 加固 `sanitizeThirdPartyAnthropicBody`：支持 `thinking.type: "adaptive"` + `output_config.effort` 换算、开启思考时自动剥离 `temperature`/`top_p`/`top_k` 并降级强制 `tool_choice`、剥离无签名 `thinking` 块与服务端专用工具（如 `web_search_*`）、合并相邻同角色消息并将 `cache_control` 断点严格限制在 4 个以内。
- **Codex CLI `/v1/responses` 与 Remote Compaction 完整兼容**：
  - 新增 `POST /v1/responses/compact` 与 `POST /:channelId/v1/responses/compact`，返回标准 `object: "response.compaction"` 压缩胶囊。
  - 支持 Codex `type: "custom"` 工具（如 `apply_patch` / grammar 工具）在跨协议渠道上的无损往返翻译（向 Chat/Anthropic 上游映射为 `{ input: string }` 函数工具，响应侧自动解包并输出标准 `custom_tool_call`、`response.custom_tool_call_input.delta` / `.done` 事件）。
  - Responses SSE 全事件补充单调递增 `sequence_number` 与 `output_tokens_details.reasoning_tokens`，修复文本与工具调用交错时的 `output_item.done` 关闭顺序；流中断错误同时下发 `event: error` 与 `event: response.failed`；上下文超限统一返回 `code: "context_length_exceeded"`；`/v1/models` 补充 `display_name` 与 `context_window`。
  - 移除 `responsesBodyToOpenAiChat` 中泄漏给 Chat 上游的 `body.text` 字段，兼容 `local_shell_call` / `web_search_call` / `tool_search_call` 等条目；原生 Responses 透传自动解包 `cph_cmp_v1:` 胶囊并在切换账号或 `store: false` 时剥离过期 `previous_response_id`。
- **网关与全部 24 个上游渠道深度修复**：
  - 修复 `parseGeminiSseStream` 用量字段名错位（此前恒报 0 token）及 Gemini `:generateContent` 转流式 URL 丢失 `?key=...` 查询参数问题；修复流内退避/续期重试绕过 `pod.executeStream` 与 Custom-API 单 Key 代理的问题；允许 HTTP 400 `token_expired`（如华为码道 `APIG.0602`）触发账号故障转移。
  - 修复生产实测报错：华为码道 `TM.00001050`/`TM.000010051` 积分耗尽归类为 `quota_limited`（并移出模型错误正则）、修正裸 `signature` 误判鉴权失败；商汤小浣熊与多渠道 `kimi-*` 模型强制 `temperature=1` 并移除冲突 `top_p`，`100041` 内容风控归类为 `content_blocked`；`history-sanitizer` 同步清理 `_thinking_blocks`。
  - 修复 PhanthyWork 冷却钩子命名错误（`parseQuotaCooldownMs` → `getUpstreamCooldownMs`）、泛化 400 错标 `upstream_error` 及 Anthropic/Responses 透传清洗；为果办/StepCode/Kimi Work 补齐 `sanitizeToolHistory` 并消除 `"too many tokens"` 误判限流；修复 Kiro 超 64 字符 MCP 工具名往返映射、历史裁剪不残留孤儿 `toolResults` 以及 Kiro/AWS Quick 上下文超限误判 `content_blocked`；修复豆包工具轮次长历史裁剪与 Cookie `Max-Age`/`Expires` 过期正则。
  - 远程登录（含 Loomy/小浣熊/PhanthyWork 等）自动轮询代理在遇到上游按 IP 429 限流或超时时自动推进通道游标，避免连续重试卡死在同一受限出口 IP。
- **客户端伪装版本同步（11 路官方客户端基线刷新）**：
  - 官方源全量探活 14/14 成功，刷新 11 路客户端基线：WorkBuddy 国内 `5.12.3→5.13.1`（内置 CLI `2.181.0→2.185.0`）/ 国际 `5.12.4→5.12.5`、AutoClaw `2.8.0→2.8.1` / `2.7.1→2.8.2`、小浣熊 `1.3.1→1.3.2`、Qoder `1.1.111→1.1.113`、OpenCode `2.4.5→2.5.1`、ZCode `4.2.0→4.2.1`、豆包 `3.48.6→3.50.0`、PhanthyWork `2.55.0→2.56.1`、Chrome `158.0.8127.107→159.0.8154.59`（同步 17 个模块及 `docs/client-fingerprint-audit.md`）。
- **测试覆盖**：新增第 77–79 项端到端与渠道回归测试并同步版本基线断言，全量 79/79 项 smoke 通过。

---

## [v1.6.4] — 2026-12-14

### 控制台首屏加载提速：静态资源压缩缓存、版本化长缓存与 overlay 并行预加载
- **根因定位**：网络带宽正常，慢在前端加载链路上，三个问题叠加：
  1. 每次请求静态资源时，Node 都会把 1.6MB 主包和 680KB `cph-pro-views.js` 实时重新压缩一遍（br q4 / gzip 5），这样既拖高 TTFB，又抢占事件循环；
  2. 5 个 overlay 模块由主包顶层 `await import()` 依次加载（`cph-pro-views` → 其静态依赖 `cph-ratio-calc` / `cph-router-pro` → `cph-pod-studios` → `cph-activities-v2`），形成串行瀑布，每一跳多付一个 RTT；
  3. overlay 与 `sponsor-qr.jpg` 一律返回 `no-cache, must-revalidate`，重复访问时仍要逐个串行发 304 校验。
- **修复**：
  - `/assets/*` 新增内存压缩缓存：每个文件按 mtime 与 size 只压缩一次，使用最高质量的 br q11 / gzip 9，在线程池中异步执行，不阻塞事件循环；缓存上限 64MB，启动后在后台按顺序预热；缓存就绪前自动回退到原来的流式压缩。
  - 带当前版本号 `?v=<APP_VERSION>` 的 `/assets/*` 请求统一返回 `public, max-age=31536000, immutable`；不带版本号或版本号过期的请求，仍保持 `no-cache, must-revalidate`。
  - `index.html` 为 5 个 overlay 加入 `<link rel="modulepreload">`，HTML 解析阶段即并行下载，消除串行瀑布；版本号随 `version:bump` 自动同步。
  - smoke 新增回归断言：版本化资源 immutable、过期版本号仍需校验、br 缓存逐字节还原且体积不大于流式压缩结果、`index.html` 中预加载全部 overlay。

---

## [v1.6.3] — 2026-12-14

### 紧急性能修复：彻底消除高频 429 突发流量导致事件循环假死与数据库膨胀
- **根因定位**：高并发客户端持续以 1,000+ req/min 冲击已占满并发的全局路由模型时，两大瓶颈叠加拖垮单线程事件循环与 SQLite：
  1. `AccountRepo.listByChannel` 原无内存缓存，排队等待队列（最多 256 个并发请求每 250ms 轮询且每轮触发 2 次全渠道可恢复性扫描）导致每秒数万次无缓存 SQLite 查询与 `JSON.parse`，占满单核 CPU 致 `/health` 与静态资源超时；
  2. 本地并发占满直接拒绝的 `router-blocked` `429/503` 请求仍完整深拷贝、脱敏并同步写入 ~27KB 的 `debug_req_json`，数分钟内即可让 `hub.db` 暴涨近 200MB 并频繁触发同步 WAL Checkpoint。
- **彻底修复**：
  - `AccountRepo` 新增写穿式内存缓存（2s TTL 兜底 + 全部增删改与全量恢复即时失效），排队高峰期账户查询耗时降低数千倍。
  - `GlobalSmartRouter.acquireForRoute` 消除同轮重复的 `hasPotentiallyRecoverableAccount` 扫描，并将空闲兜底轮询调整为带抖动的 600ms（释放槽位仍通过 `wakeOneWaiter` 0ms 即时唤醒）。
  - `proxy-gateway.js` 对本地 `router-blocked` `429/503`（未发往任何上游）跳过 `buildRedactedInboundSnapshot` 与 `debug_req_json` 落盘，保留精简统计日志与 `error_msg`，彻底杜绝 429 风暴撑爆数据库。

---

## [v1.6.2] — 2026-12-14

### 深度巡检修复：单 IP 上限交互、批量轮询重均衡 & OSS 异步热备加固
- **修复账号行内代理下拉框在 409 上限拦截时视图不回弹**：`AccountsTab`（全部标准反代专区）、`ModelScopePodView` 与 `CodeArtsPodView` 的行内出口代理下拉框在切换至已满上限 IP 被后端 `409` 拒绝后，自动将 `<select>` 瞬时回滚至原绑定节点并弹出明确报错。
- **修复满容量池下「批量轮询分配代理」误报 409**：`ProxyRepo.planBatchRoundRobinProxies` 在规划批量重分配时排除本次待改绑账号自身占位，以 SQLite 事务原子完成轮询重均衡并推进对应反代游标，解决账号总数等于 `节点数 × 单 IP 上限` 时无法重新分散的边界问题。
- **统一登录/短信接口 409 状态码**：`login/start` 与各渠道短信/滑块接口触发单 IP 账号上限时透传 `409 Conflict` 而非笼统 `400`。
- **补齐 SQLite `.db.gz` 热恢复字段与非阻塞异步压缩**：`OssBackupManager._extractExportFromSqliteBuffer` 补齐还原 `channel_configs.max_accounts_per_proxy`；OSS 备份与恢复改用异步 `zlib.gzip` / `zlib.gunzip`，避免大库压缩期间阻塞在途 AI 流式响应。
- **修复凭证批量导入部分失败静默吞错**：`AccountCredentialModal` 在部分成功、部分因单 IP 上限失败时明确提示失败数量与首条错误原因。

---

## [v1.6.1] — 2026-12-14

### 分渠道独立代理 IP 轮询 & 单 IP 单反代最大账号数限制
- **每个反代专区独立轮询代理 IP（彻底隔离，不再共用游标）**：
  - `ProxyRepo` 轮询游标由地域池键升级为按反代专区隔离的 `channel:<channelId>`（首次从该反代绑定账号最少的可用节点起步），任一反代专区新增/登录/导入账号均只推进自身游标，互不干扰其他反代专区。
- **可配置「每 IP 单反代最多账号数」限制（全局默认 + 单反代独立覆盖）**：
  - **全局设置**：`GlobalSettingsRepo` 新增 `maxAccountsPerProxyPerChannel`（`0` = 不限制，`1~1000` = 每个代理 IP 在同一个反代专区下最多允许绑定的账号数），提供 `PATCH /api/proxies/policy` 并在 **全局代理池 (`#proxies`)** 顶部栏直接可视化配置与保存；`GET /api/proxies` 同步返回每个代理节点的 `channelCounts`（按反代统计）。
  - **单反代独立覆盖**：`channel_configs` 自动迁移新增 `max_accounts_per_proxy` 字段（留空 = 继承全局，`0` = 本专区不限制，`1~1000` = 本专区专属上限），可在任意反代专区的 **同舱策略 (`ChannelPolicyPanel`)** 中单独调整，并纳入全量配置与 OSS 备份导入/导出。
  - **全链路硬门禁（Fail-Closed，绝不静默降级直连）**：自动轮询自动跳过已满 IP，全部可用 IP 均满时返回 `409 Conflict` 明确提示；手动绑定、单账号换绑、批量 `bind-proxy`、凭证导入、Custom-API 批量建端点与 ModelScope 多令牌导入全部强制校验单 IP 上限（修改已绑定账号的名称/权重/启停等非代理字段或重复覆盖更新不受阻塞）。
  - **前端预览优化**：各添加/登录/导入弹窗的「自动轮询代理」选项实时展示当前反代下待选 IP 的容量进度（如 `自动轮询代理 · 腾讯云 (0/2)` 或 `已满 2/2`）。
- **测试覆盖**：新增第 75 项端到端回归测试（验证双国内渠道游标完全独立、全局/单反代上限拦截与跨渠道隔离、批量改绑/导入门禁与 UI 对齐），全量 75/75 项通过。

---

## [v1.6.0] — 2026-12-14

### OSS 对象存储云端备份、全渠道添加账号自动轮询代理 IP & 单账号凭证独立导出/导入
- **系统设置新增「OSS 备份」中心 (`#settings/oss`)**：
  - 零依赖通用对象存储客户端 (`src/core/system/oss-client.js`)：原生实现 **阿里云 OSS HMAC-SHA1 V1** 与 **AWS Signature V4 HMAC-SHA256**，兼容阿里云 OSS、腾讯云 COS、Cloudflare R2、MinIO / RustFS、七牛云 Kodo、AWS S3 及通用 S3；支持可选出站代理（海外 R2/S3 稳定直连），严格拦截云元数据 SSRF 地址。
  - 云端自动/手动备份管理器 (`src/core/system/oss-backup-manager.js`)：支持同步上传 **SQLite `VACUUM INTO` 一致性热备 (`.db.gz`)** 与 **全量便携配置 JSON (`.json.gz`)**，支持每 6h / 12h / 每日 / 每周定时执行与云端滚动保留份数自动清理；Secret 支持静态 AES-256-GCM 加密与脱敏展示，修改其它参数自动保留原 Secret。
  - 云端归档全生命周期管理：支持一键连通性自检（LIST/PUT/GET/DELETE）、云端清单拉取、文件下载（带跨站 CSRF 拦截）、删除与**安全热恢复**（JSON 与 SQLite `.db.gz` 均支持先本地热备再事务级无停机恢复）。
- **全 24 个反代渠道添加账号自动轮询代理 IP**：
  - 代理池持久化轮询分配器 (`ProxyRepo.pickNextRoundRobinProxy` + `GET/POST /api/proxies/next`)：按通道地域自动匹配健康代理池（国内通道优先国内代理、国际通道优先海外代理、全局通道使用全量健康池），首次分配从绑定账号最少的节点起步，之后严格顺序轮询，避免多号扎堆同一出口 IP。
  - 全链路接入 `proxyMode: "auto"`：覆盖手动录入、远程登录（含短信验证码/滑块/OAuth/扫码）、ModelScope 多行批量令牌导入、Custom-API 批量建端点、凭证导入及账号「批量轮询分配代理」，同时保留手动指定单节点与服务器直连选项；前端所有添加/登录/导入弹窗默认选中 **自动轮询代理（实时展示本次将分配的节点）**。
- **全 24 个反代账号支持单独导出与导入便携凭证（可安全交付他人使用）**：
  - 新增 `GET /api/channels/:channelId/accounts/:accountId/export-credential`（支持一键复制 JSON 与下载 `.json` 文件，带跨站 CSRF 拦截）与 `POST /api/channels/:channelId/accounts/import-credential`（支持标准便携凭证包、多账号数组及各渠道原始 `credentials.json`/Session JSON）。
  - **无损且脱敏隔离**：完整保留账号访问令牌、刷新令牌、Ed25519 / DPoP 密钥与绑定设备指纹（确保导入他人实例即可直接稳定使用与自动续期），同时彻底剥离导出方本地代理节点 ID、代理地址与密钥（含 Custom-API 单 Key 绑定的私有代理）。
  - 导入端自动校验渠道归属防误导、支持「新建 / 覆盖更新 / 跳过」三种重复策略，并默认通过**自动轮询代理**为导入账号分配新 IP。
- **测试覆盖**：新增第 72–74 项端到端回归测试（含密码学验签的 Aliyun V1 + AWS SigV4 本地 Mock OSS、CN/Intl/Global 轮询分配、Ed25519/指纹无损导出一键导入），全量 74/74 项通过。

---

## [v1.5.3] — 2026-12-13

### 紧急修复：PhanthyWork 短信直登换证报 `Authorization code is invalid or expired`
- **根因定位**：`phoneLoginAction` 短信登录成功后返回的重定向地址 `/oauth/authorize?code=true&client_id=phanthy-code-cli&response_type=code&...` 中包含布尔查询参数 `code=true`，原 `parsePhanthyCallbackInput` 与 `verifyPhanthyWorkSms` 的 `tryExtractCodeFromUrl` 误把 `code=true` 当成最终 OAuth 授权码直接提交给 `POST /oauth/token`，跳过了携带会话 Cookie 请求 `GET /oauth/authorize` 换取真实授权码的步骤。
- **彻底修复**：
  - `src/channels/phanthy-work/crypto.js`：`parsePhanthyCallbackInput` 显式识别并拒绝 `/oauth/authorize`、`/login`、`response_type=code` 以及布尔字面量 `code=true`/`false`，防止任何授权入口链接被误判为回调授权码。
  - `src/core/auth/remote-login-manager.js`：`verifyPhanthyWorkSms` 过滤授权入口路径后，强制持登录 Cookie 发起 `GET /oauth/authorize` 跟随 307 拿到 `/oauth/code/success?code=<真实授权码>` 再换证入库。
  - 回归测试第 71 项加强：模拟 `/oauth/token` 严格拒绝 `code=true` 并断言真实触发 `GET /oauth/authorize` 与真实授权码换证。

---

## [v1.5.2] — 2026-12-13

### 顶栏「支持作者」赞赏码改为轻量化下拉展示（无遮罩不打断操作）
- 将原有的全屏居中赞赏弹窗重构为锚定在顶栏 **♥ 支持作者 ▾** 按钮正下方的简洁下拉卡片（`.cph-sponsor-popover`，宽 258px），无半透明遮罩、不锁定页面滚动、不遮挡主工作区。
- 桌面端与移动端顶栏复用同一轻量下拉组件，点击按钮切换展开/收起，点击页面空白处或按 `Esc` 即刻收起。

---

## [v1.5.1] — 2026-12-13

### 控制台全局顶栏「支持作者」赞赏码入口 & 腾讯安全滑块 CSP 放行
- **全局顶栏与赞赏弹窗**：
  - 桌面端新增 44px 极简磨砂全局顶栏（`.desktop-topbar`），展示当前页面标识、版本号、一键复制 `/v1` 入口、GitHub 链接与金色胶囊按钮 **♥ 支持作者**；移动端顶栏同步内置紧凑版 **♥ 支持作者** 入口。
  - 点击即可打开居中赞赏弹窗，高清展示作者 **淡墨** 的微信赞赏码（`/assets/sponsor-qr.jpg`），支持点击遮罩或 `Esc` 关闭，并附带 GitHub Star 快捷入口。
- **安全策略修复 (`src/app.js`)**：CSP 白名单补充放行官方腾讯防水墙滑块域名（`turing.captcha.qcloud.com` / `*.captcha.qcloud.com` / `*.captcha.gtimg.com` / `*.captcha.qq.com`），确保 PhanthyWork 手机号短信直登的本机官方滑块正常加载。

---

## [v1.5.0] — 2026-12-13

### PhanthyWork 手机号 + 短信验证码纯 HTTP 直登（对标小浣熊体验，免云端浏览器）
- **新增默认登录方式「手机号 + 短信验证码直登」**：
  - 打开 PhanthyWork「Linux 远程登录」默认直接进入手机号 + 短信验证码模式（体验与商汤小浣熊 / 讯飞 Loomy 一致，无需启动云端浏览器、无需复制回调 URL）。
  - 支持**本机官方腾讯防水墙滑块 (`TJCaptcha.js`)**，由用户在自己浏览器完成安全滑块后，后端全程走所选代理节点发送短信并核验登录。
  - **动态自愈 Next.js Server Action 发现**：自动从 `code.phanthy.com/login` 及其登录 Chunk 解析实时 `captchaAppId`、`sendPhoneLoginCodeAction` 与 `phoneLoginAction` 哈希，并支持 `x-nextjs-action-not-found` 自动刷新重试，无惧上游发版变更。
  - **全自动 OAuth PKCE + Ed25519 桌面核验闭环**：短信核验通过后自动携带会话 Cookie 完成 `/oauth/authorize` → `/oauth/token` PKCE 换证、Ed25519 桌面安装注册（自动激活免费月度 3,000 积分）并签发 `desktop-inference-v2` 推理证明。
  - **新号注册支持选填邀请码**：短信登录表单内置「邀请码（选填）」输入框，可直接粘贴老账号的邀请码，双方各得 3,000 积分。
- **新增管理接口**：
  - `GET / POST /api/channels/phanthy-work/login/captcha-config`
  - `POST /api/channels/phanthy-work/login/sms/send`
  - `POST /api/channels/phanthy-work/login/sms/verify`

---

## [v1.4.2] — 2026-12-13

### 紧急修复：PhanthyWork 远程登录错误跳转至 `opencode.ai` 及 OAuth 回调稳定性加固
- **根因定位与三层彻底修复**：
  1. **前端修复 (`dist/web/assets/index-BFEKiyvp.js`)**：远程登录弹窗初始化表单原本无条件写死 `baseUrl: "https://opencode.ai/zen/v1"`，导致在 PhanthyWork 等非 OpenCode 渠道点击「Linux 远程登录」时会把 `opencode.ai` 拼入登录请求；现已严格限定仅 `opencode` 渠道填充默认 `baseUrl`，其余渠道置空，并同步优化回调粘贴框 `code#state` 提示。
  2. **PhanthyWork 域名白名单校验 (`src/channels/phanthy-work/index.js`)**：加固 `resolvePhanthyBaseUrl`，仅允许官方 `https://*.phanthy.com`（及本地测试 loopback），彻底拒绝对任何外部域名（如 `opencode.ai`）的透传污染。
  3. **远程登录管理器与云端浏览器拦截优化 (`src/core/auth/remote-login-manager.js` / `remote-browser-session.js`)**：新增 `sanitizeForeignBaseUrl` 全局防串味守卫（同步保护 `phanthy-work`/`officeace`/`kiro`/`aws-quick`）；PhanthyWork OAuth 统一采用官方一等回调 `https://code.phanthy.com/oauth/code/success`（规避上游将 `127.0.0.1` 改写为 `localhost` 导致的 PKCE 换证不匹配，云端隔离浏览器自动拦截与本地浏览器复制 `code#state` 双模式均 100% 稳定）。
- **回归门禁加固**：第 71 项回归测试新增模拟携带 `baseUrl: "https://opencode.ai/zen/v1"` 发起 PhanthyWork 远程登录与前端 Bundle 静态隔离断言。

---

## [v1.4.1] — 2026-12-13

### PhanthyWork 专属邀请码获取与一键复制增强
- **官方邀请码生成与查询接口打通**：接入 `POST /api/oauth/referrals/code`（Ed25519 `v1` 签名 + `referral-code:{installationId}` 幂等键）、`GET /api/oauth/referrals/me` 与 `GET /api/oauth/referrals/relations`，支持自动生成/获取专属邀请码、`/r/` 分享链接及已邀请奖励统计（每邀 1 位搭子双方各得 3,000 积分）。
- **新增管理接口与活动**：
  - `POST /api/channels/phanthy-work/accounts/:accountId/referral`（单号一键生成/刷新邀请码并持久化缓存）
  - `GET /api/channels/phanthy-work/referrals`（汇总全部 PhanthyWork 账号邀请码与邀请统计，便于批量提取）
  - 签到与活动新增 `get_referral_code`（支持单号及全量批量提取邀请码）。
- **前端账号卡片一键获取与复制**：PhanthyWork 账号列表行内直接展示 `+ 获取邀请码` 或 `邀 XXXX · 链接 · ↻` 徽章，点击即刻生成/复制邀请码与邀请链接；同步完善 `updatedCredentials` 与 `remainCredits`/`nearestExpiryAt` 调度器落库契约。

---

## [v1.4.0] — 2026-12-13

### 新增第 24 独立反代专区：PhanthyWork (范式工作台) 及完整礼包签到体系
- **1:1 Ed25519 桌面端加密设备证明 (`src/channels/phanthy-work/crypto.js`)**：
  - 逐比特复刻 PhanthyWork 2.55.0 桌面端三密钥 Ed25519 体系：`installationId = "di_" + base64url(sha256(raw32PubKey))`、`desktop-device-v1` 设备绑定签名、`v1` 活动请求签名与 `desktop-inference-v2` 推理证明签名 (`x-phanthy-desktop-session` / `x-phanthy-proof-*`)。
  - `403 request_not_authorized` 或 `desktop_inference_token` 临期时自动续签 OAuth 与桌面会话证明并无感重试。
- **三协议智能推理网关 & 全系 15 模型 (`src/channels/phanthy-work/index.js`)**：
  - 自动按模型分流：`Phana-*` / `claude*` → `/v1/messages`（Anthropic Messages）、`Phano-*` / `gpt*` → `/v1/responses`（OpenAI Responses）、`Phai-A1`（限免 0x）/`glm-5.4`/`deepseek-v4.1-flash-1017`/`kimi-k3.1-pro` 等 → `/v1/chat/completions`（OpenAI Chat）；支持 `/api/phanthy_code/models` 动态同步模型与实时积分倍率。
- **全量礼包与签到活动自动化（4-Track 生命周期纳管）**：
  - `daily_checkin`：**每日开工签到 (+300 积分，30 天有效)**，自动幂等领取并续签桌面证明。
  - `desktop_register`：**桌面端 Ed25519 核验 / 激活免费体验版每月 3,000 积分**。
  - `onboarding_tasks`：**Phanthy Power 新手成长任务礼包**自动启动、动作完成与 `reconcile` 结算。
  - `token_factory_activate`：**Token Factory 挑战赛礼包**周期激活领取。
  - `query_rewards`：**钱包各来源积分池明细**（套餐 / 每日签到 / 活动奖励 / 邀请搭子 / 赠送积分）、临期时间与邀请状态查询。
- **OAuth PKCE 远程登录 & 全站联动**：
  - 支持云端隔离浏览器自动拦截回调、本地浏览器回调 URL 或 `code#state` 粘贴入库（登录即自动执行桌面端核验），以及直接粘贴 `~/.phanthy-code-launcher/credentials.json` 或 `accessToken + refreshToken`。
  - 同步接入 `version-sync`（自动追踪 PhanthyWork `updater-v3` 与 `phanthy-code-launcher` 最新版本）、`CHANNEL_BILLING_PROFILES`（全部 24 通道）、全局路由模型归一化与第 71 项专项回归测试。

---

## [v1.3.0] — 2026-12-13

### 全局智能路由深度优化 & 全 23 通道账号权重体系
- **全通道账号权重 (`channel_accounts.weight`, 1–100)**：
  - SQLite 自动迁移 `weight` 字段（默认 `10`），自动回填历史 `custom-api` 账号权重。
  - 全 23 个通道支持创建/编辑单账号权重、批量设权重 (`POST /api/channels/:id/accounts/batch` `set-weight`)、账号行内可点击权重徽章 (`权50 · 50%`) 及弹窗快捷档位 (`5/10/20/50/100`)。
  - 分舱「同舱策略」面板补齐全部 7 种选号策略（含 `按账号权重分配 (Weighted-RR)`）。
- **全局智能路由引擎升级**：
  - 全局路由进入任意分舱时全面尊重该分舱的 `loadBalanceStrategy` 与每账号权重，并独立拆分 `routeCursors` / `channelCursors` 平滑加权轮询（SWRR）游标。
  - 新增内存实时 EWMA 健康与延迟追踪器，以及 **`smart-health`（智能健康/低延迟）** 与 **`cost-first`（低成本/性价比）** 两种全局策略。
  - 新增零副作用路由仿真 `POST /api/global-router/routes/:id/simulate` 与一键智能优化 `POST /api/global-router/routes/:id/optimize`。
  - 修复 `content_blocked`（HTTP 与流式中断双路径）错误触发 30s 账号冷却引发级联 429 的问题；默认新建路由排队超时提升至 `15000ms`。
- **全局路由工作台重构 & 统一语义化版本号**：
  - 新增未压缩独立视图模块 `web/overlays/cph-router-pro.js`（4 KPI 卡片 + 4 工作台标签：`路由规则` / `路由决策仿真` / `粘性 & 通道权重池` / `模型测试场`）。
  - 统一版本号体系 (`v1.0.0 → v1.1.0 → v1.2.0 → v1.3.0`)：`/health` 与在线更新中心直接展示 SemVer 版本号，CI 与 `build:check` 自动校验源码、Overlay 与版本号一致性；冒烟测试扩展至 **70 项**。

---

## [v1.2.0] — 2026-12-13

### 积分与性价比中心 v2 (`#credits/quota` & `#credits/ratio`)
- 修复积分总览字段对接与布局壳层，彻底拆分三类计量单位池（`纯积分池` / `Token 1:1 池` / `免费次数池`）及分口径 24h/7d 临期预警。
- 补齐全部 23 个通道的 `CHANNEL_BILLING_PROFILES`（新增 `kiro`、`aws-quick`），修复 `zcode-cn` 1:1 规则被过期包污染的问题。
- 新增 14 天多口径 ECharts 趋势图、7 天消耗续航估算、通道资产健康矩阵、可展开套餐包明细与单号刷新、14 天每日签到免费收益统计、SQLite 服务端校准/单价持久化，以及 **同模型跨渠道实时比价雷达**。

---

## [v1.1.0] — 2026-12-13

### GitHub 在线热更新中心 (`#settings/update`)
- 系统设置新增独立 **在线更新** 频道，支持直接从 GitHub 增量检测更新并按变更类型自动执行：
  - 纯前端/文档变更：**零重启**即时生效 + 浏览器新版本漂移一键无缓存刷新。
  - 后端/依赖变更：SQLite `VACUUM INTO` 热备 → `git fetch/merge` → 构建/语法/隔离内存启动预检 → 排空在途流 → 独立看门狗平滑重启 + `/health` 探活，异常自动回滚至上一版本。
- 提供 Hero 状态横幅、4 卡 KPI、环境与网络体检 (`preflight`)、5 阶段可视化流水线、暗色实时终端日志、分类文件 Diff 统计、定时巡检 + Webhook 通知与历史提交/热备快照一键回滚。
- 代理拉取自动屏蔽宿主机 GitHub 镜像重写并对全部日志/状态做凭据脱敏。

---

## [v1.0.0] — 2026-12-13

### 23 通道物理隔离代理网关完整源码版 & 429/并发韧性优化
- 发布完整后端 88 个 ESM 源码模块 (`src/`)、前端 Overlay 源码 (`web/overlays/`)、`build:server` / `build:check` 源码同步门禁与 GitHub Actions CI。
- 完整支持 23 个独立反代通道（含 `workbuddy`、`zcode`、`autoclaw`、`aws-quick`、`kiro`、`qoder`、`codearts`、`opencode`、`doubao`、`officeace`、`stepcode`、`kimi-work`、`loomy`、`raccoon`、`trae`、`modelscope`、`custom-api`）及 OpenAI / Anthropic / Responses / Images 四协议双向转换。
- 深度优化上游 429 与高并发韧性：AIMD 自适应并发控制、ZCode `3008`/`3009`/`529` 冷却保护与按模型额度桶跳过、Custom-API 多 Key 并发均衡与共享池 TPM 饱和快速级联切换、首块门控透明故障转移、100MB 请求体与过期长连接单次自动重试。
