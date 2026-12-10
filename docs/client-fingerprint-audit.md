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
