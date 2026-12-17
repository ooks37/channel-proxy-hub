# 官方客户端伪装指纹核对记录

本文件记录 2026-12-09/10 对 `dist/channels/*` 各反向代理通道官方客户端伪装的核对与同步结果。
所有基础协议字段与请求头均来自官方客户端安装包解包与官方发布接口核验。

## 官方客户端核对来源

| 通道 | 官方来源 | 基线版本 | 关键核对点 |
|---|---|---|---|
| raccoon | `商汤小浣熊-1.3.0-x64.exe` (NSIS) | 1.3.0 | `resources/app.asar`、内置 Python Box Agent (`openai-python 2.8.0` + `httpx 0.28.1`) |
| workbuddy-cn | `WorkBuddy-win32-x64-user-5.12.3.45538627` | 5.12.3 | `app.asar` + 内置 CLI `@genie/agent-cli` 2.181.0 |
| workbuddy-intl | `WorkBuddy-darwin-arm64-5.12.4.46031840` | 5.12.4 | `WorkBuddy AI.app` + 内置 CLI 2.181.0 |
| codearts | `codearts-agent-linux-x64-26.11.400-6a3edb4.deb` | 26.11.400 | `extensions/huaweicloud.codearts-snap` (VSCode 1.109.5) |
| qoder (CLI) | npm `@qoder-ai/qodercli` 1.1.109 | 1.1.109 | `bundle/qodercli.js` (`Cosy-ClientType: 13` + `Cosy-MachineOS`) |
| autoclaw | AutoClaw 2.x 官方包 & `latest.yml` | 2.7.0 / 2.7.1 | 2.x 已彻底移除 `X-Harness-Type` |
| zcode | `ZCode-4.2.0` 官方包 & electron manifest | 4.2.0 | `ai-sdk/anthropic/3.0.81` + `ai-sdk/openai-compatible/2.0.60` |
| loomy | `Loomy-Setup-2.0.0.exe` | 2.0.0 | Electron 40.8.2 / Chrome 144.0.7559.236，移除旧 `loomy-version` 头 |
| opencode | GitHub `anomalyco/opencode` releases | 2.4.5 | `opencode/<ver> ai-sdk/provider-utils/<sdk> runtime/bun/<bun>` |
| modelscope | OpenAI 兼容推理接口 + PyPI SDK | OpenAI/JS 7.72.0 | 推理端统一使用真实 `OpenAI/JS 7.72.0`（不再发送伪造混合 UA） |
| custom-api | 官方 SDK 直连协议 | OpenAI/JS 7.72.0 / Anthropic/JS 1.19.0 / google-genai-sdk 3.7.0 | 流式请求自动设置 `Accept: text/event-stream` |

## 各通道关键更新摘要

- **raccoon**：聊天流量切换为官方 Box Agent 指纹（`AsyncOpenAI/Python 2.8.0` + `X-Stainless-*` + `@raccoon/office-desktop` `v1.3.0`）；Web/设置/账单使用渲染层 Electron 41 / Chrome 146 含 UTF-8→Latin1 编码 UA（`商汤小浣熊/1.3.0`）并升级 `/api/web/points/v2/bills`；刷新令牌使用 `python-httpx/0.28.1`；目录拉取与授权码交换使用主进程 `node` fetch 指纹；桌面授权入口对齐 `/authorize?login_source=desktop&appname=办公小浣熊客户端`（不带 `state`）。
- **workbuddy-cn / workbuddy-intl**：CN `5.12.3` / Intl `5.12.4` + `CLI/2.181.0`，补齐 `X-Agent-Runtime: local-agent`、`X-Agent-Core: agent-cli`、`x-codebuddy-request: 1`、完整 B3 四段追踪与 `X-B3-ParentSpanId`，以及 `openai 6.25.0` 的 `X-Stainless-*` 请求头。
- **codearts**：更新为 `plugin-name: snap_vscode`、`ide-name: codearts-agent`、`ide-version: 1.109.5`、`Agent-Type: ChatAgent`、`client_version: Vscode_26.11.400`、`heartbeat-enable: true`。
- **qoder-cn / qoder-intl**：对齐 CLI 路径 `Cosy-ClientType: 13`、`Cosy-Version: 1.1.109`，并新增 `Cosy-MachineOS`。
- **autoclaw-cn / autoclaw-intl**：保留动态版本同步基线（`2.7.0` / `2.7.1`），移除已废弃的 `X-Harness-Type`，非流式清理 `stream_options`。
- **zcode-cn / zcode-intl**：默认基线升级至官方 `4.2.0`，`start-plan` 使用 `ai-sdk/anthropic/3.0.81` 并透传客户端 `x-session-id`，`coding-plan` 使用 `ai-sdk/openai-compatible/2.0.60`。
- **loomy**：对齐 Electron `40.8.2` / Chrome `144.0.7559.236`，移除已废弃的 `loomy-version` 请求头。
- **modelscope / custom-api**：推理端统一采用真实 SDK UA（`OpenAI/JS 7.72.0` / `Anthropic/JS 1.19.0` / `google-genai-sdk/3.7.0`），非流式清理 `stream_options`。

---

## 2026-12-15 客户端版本同步与全面请求伪装审计

`refreshAllClientVersions({ force: true })` 全量探活 14/14 成功（failCount 0），`updatedCount: 11`。逐路核对官方发布接口与安装包后，同步以下 11 路客户端基线：

| 通道 | 旧基线 | 新基线 | 核对依据 |
|---|---|---|---|
| workbuddy-cn | 5.12.3 | 5.13.1 | workbuddy.cn /v2/update；NSIS 安装包内 @genie/agent-cli 2.185.0 |
| workbuddy-intl | 5.12.4 | 5.12.5 | workbuddy.ai /v2/update；内置 CLI 2.181.0 未变 |
| autoclaw-cn | 2.8.0 | 2.8.1 | autoglm.aminer.cn latest.yml |
| autoclaw-intl | 2.7.1 | 2.8.2 | autoglm-public-oss.z.ai latest.yml |
| raccoon | 1.3.1 | 1.3.2 | xiaohuanxiong.com download/catalog 302 → 商汤小浣熊-1.3.2-x64.exe |
| qoder | 1.1.111 | 1.1.113 | npmmirror @qoder-ai/qodercli/latest（1.1.112 当日再追 1.1.113） |
| opencode | 2.4.5 | 2.5.1 | github.com/anomalyco/opencode releases/latest redirect |
| zcode | 4.2.0 | 4.2.1 | zcode.z.ai electron manifest |
| doubao | 3.48.6 | 3.50.0 | www.doubao.com/chat/ _ROUTER_DATA pc_version |
| phanthyWork | 2.55.0 | 2.56.1 | updater-v3 windows-x86_64.json |
| chrome | 158.0.8127.107 | 159.0.8154.59 | chrome-for-testing last-known-good-versions |

未变：codearts 26.11.400、modelscopeSdk 1.40.3、phanthyLauncher 0.4.4。

### 同步范围（17 个 src 文件 + dist 镜像）

- `src/core/disguise/version-sync.js`：CLIENT_VERSION_DEFAULTS 的 11 个键基线 + probeVersion 的 Chrome UA 常量。
- `src/channels/workbuddy-shared/disguise.js`：WB_CN_IDE_VERSION 5.13.1、WB_INTL_IDE_VERSION 5.12.5、CN CHAT UA 改为 `WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0`、Intl 改为 `WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0`、WB_WEB_UA Chrome 159、`getWorkBuddyChatUa` CN 分支 CLI/2.185.0；workbuddy-cn / workbuddy-intl 的说明文案同步。
- `src/channels/autoclaw-shared/core.js`：AUTOCLAW_CN_VERSION 2.8.1、AUTOCLAW_INTL_VERSION 2.8.2（运行时 Chrome/Electron 常量不动）。
- `src/channels/qoder-shared/core.js`：QODER_COSY_VERSION_CN/INTL 1.1.113。
- `src/channels/raccoon/index.js`：RACCOON_CLIENT_VERSION 1.3.2、渲染层 UA 商汤小浣熊/1.3.2。
- `src/channels/opencode/index.js`：OPENCODE_V1_CLIENT_VERSION 2.5.1。
- `src/channels/zcode-shared/disguise.js` + zcode-cn / zcode-intl：ZCODE_APP_VERSION 4.2.1。
- `src/channels/doubao-shared/index.js`：DOUBAO_DEFAULT_PC_VERSION 3.50.0、Chrome fallback 159。
- `src/channels/phanthy-work/crypto.js`：phanthyWork fallback 2.56.1。
- `src/channels/modelscope-shared/core.js` / `src/channels/officeace/index.js`：Chrome 159 UA。
- `src/core/auth/remote-browser-session.js` / `remote-login-manager.js`：CHROME_DISGUISE_MAJOR 158→159、Chrome/159.0.0.0 UA 全链路。
- `scripts/smoke-test.mjs`：所有硬编码版本断言同步至新基线。


---

## 2026-12-16 内置可选客户端伪装监控（v1.7.0）

- 原 `dd-disguise-watch` 附属项目的「官方版本巡检 → 下载安装包 → 请求伪装审计 → 告警」流程已作为**可选内置模块**合并进主项目：`src/core/disguise/disguise-audit.js` + `src/core/disguise/disguise-watch-manager.js`，控制台入口 `系统设置 → 伪装监控`（`#settings/disguise`），默认关闭。
- 14 路版本探测复用 `src/core/disguise/version-sync.js` 的 `probeVersion`（已导出），不再维护第二份探测实现；审计覆盖全部 `CLIENT_VERSION_DEFAULTS`（当前 17 项）、11 个通道版本常量、4 个 fallback 常量（含 phanthyLauncher）与 4 组 UA 字符串，并扫描旧版本残留。
- 状态/配置存于 SQLite `app_meta`（`disguise_watch_config_v1` / `disguise_watch_state_v1`），同一 `key@version` 更新只告警一次（12 小时去重），基线追平后自动移出待同步列表。
- 新增 API：`GET /api/system/disguise-watch/status`、`PATCH /api/system/disguise-watch/config`、`POST /api/system/disguise-watch/check`、`POST /api/system/disguise-watch/audit`。


---

## 2026-12-16 伪装更新选择性管线（v1.10.0）

- 新增 `POST /api/system/disguise-watch/action`：对单个/批量待同步更新执行 `download` / `deploy` / `push` / `dismiss`；`deploy` 零重启热生效到运行时版本注册表并登记协议覆盖，`push` 单独推送给下游或随部署连带推送。
- 新增配置开关 `autoDeploy` / `autoPush`（均默认关闭，保持「只探测、由管理员选择性执行」）；自动下载改为后台异步任务，不阻塞巡检。
- 审计语义改为对照内置基线，运行时热升级不再产生 WARN；`versionRows` 新增 `upgraded`。
- 外接协议同步：`/subscribe` 失败自动回退 `/feed`（`pull-fallback`）；新增 `autoApplyIncoming` 与 `incomingPending` 待确认列表、`POST /api/system/protocol-sync/incoming/apply`；上游增删立即重启拉取调度。
- WorkBuddy Web UA / ModelScope Web UA / 远程浏览器 Chrome Profile 改为动态读取运行时 `chrome` 版本。


---

## 2026-12-16 伪装监控与外接同步全方位审计修复（v1.10.1）

- **探测与执行彻底分离**：`refreshAllClientVersions({ apply:false })` 用于后台调度与伪装监控巡检，只记录官方版本；运行时伪装版本仅通过显式「热部署」（`/api/system/disguise-watch/action` action=deploy）或管理员显式 `POST /api/global/client-versions/refresh` 修改。
- **忽略持久化**：`dismissed` 墓碑存于 `disguise_watch_state_v1`，同版本不再重复提示/告警；新版本仍正常提示。
- **部署校验**：deploy 写入后读取运行时版本确认生效；对降级目标报错。
- **外接同步安全**：subscribe 越权请求 403；不同 Key 不可接管回调（409）且重复注册只收窄；probe 默认只读（commit 才写入）；push 前重校验回调 URL + `redirect:error`；单次推送 ≤500 条；Key 使用计数 5s 节流。
- **下载加固**：key/version 白名单、路径越界检查、1GiB 上限、SSRF URL/DNS 校验、禁跟随重定向。
- **清理**：移除未使用的 `onVersionsUpdated`/`handleLocalVersionUpdates`；`resetDynamicClientVersions()` 同步复位 ZCode 动态版本。
