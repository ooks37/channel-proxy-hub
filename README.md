# ZYAPI · Channel Proxy Hub (`v1.12.0`)

<p align="center">
  <strong>29 独立反代分舱 · 物理隔离 · 1:1 原生客户端伪装 · 全局智能路由 · 积分性价比中心 · GitHub 在线热更新</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v1.11.0-blue" alt="Version v1.11.0" />
  <img src="https://img.shields.io/badge/channels-29%20Isolated%20Pods-6366f1" alt="29 Channels" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.0.0-16a34a" alt="Node 22+" />
  <img src="https://img.shields.io/badge/protocols-OpenAI%20%7C%20Anthropic%20%7C%20Responses-0ea5e9" alt="Protocols" />
</p>

**Channel Proxy Hub（ZYAPI）** 是一套面向生产环境的 **Node.js（ESM）+ Vue 3 多渠道 AI 反向代理与智能路由调度中枢**。内置 **29 个物理隔离的独立反代专区**，支持单账号 `socks5h` / HTTP Fail-Closed 强绑代理出口、1:1 原生客户端签名与指纹伪装、纯 HTTP 短信直登与云端隔离浏览器远程登录、三协议双向无损互转（含 **Codex Remote Compaction v2**）、全局多通道智能路由与账号权重轮询（SWRR）、积分与性价比分析中心、4-Track 自动化签到与礼包调度，以及控制台一键 **GitHub 在线热更新**。

> **版本与更新日志**：严格遵循 [Semantic Versioning](https://semver.org/)（`v1.0.0` → ... → `v1.8.0` → `v1.9.0`）。完整演进记录见 [CHANGELOG.md](./CHANGELOG.md) 与 [GitHub Releases](https://github.com/ooks37/channel-proxy-hub/releases)。

---

## 核心特性

### 1. 29 个物理隔离反代分舱 & 1:1 原生客户端伪装
- **单号独立出口强绑定（Fail-Closed）**：每个账号可绑定独立的 `socks5h` / HTTP(S) 住宅代理与固定设备指纹，登录第 0 步起与后续推理/签到/续期全程走同一出口，代理不可达时严禁回退裸连。
- **原生级加密签名与设备证明**：覆盖 Ed25519 桌面证明（`desktop-device-v1` / `desktop-inference-v2`）、华为云 `SDK-HMAC-SHA256` + `DPoP ES256`、AWS 原生 `event-stream` 二进制帧与 WebSocket 桥接、AES-128-CFB 加密登录、自动客户端版本同步（`version-sync`）等。
- **专属分舱工作台（Pod Studios）**：为 OpenCode 代理池轮询、ModelScope 魔搭、华为云码道 CodeArts 等提供定制化交互工作台。

### 2. 全协议无损互转（统一入口 `/v1/*` 与分舱直连 `/:channelId/v1/*`）
- **OpenAI Chat Completions**：`/v1/chat/completions`（含流式 SSE、多模态图像、并行 Tool Calls、推理思考内容）
- **Anthropic Messages**：`/v1/messages`、`/v1/messages/count_tokens`（完美适配 Claude Code / Cline / Roo Code，自动清理第三方不支持字段与 `thinking.budget_tokens` 越界）
- **OpenAI Responses API**：`/v1/responses`（支持 **Codex Remote Compaction v2**、多模态 `function_call_output` 图像提取）
- **图像生成与编辑**：`/v1/images/generations`、`/v1/images/edits`

### 3. 全局智能路由 & 全 29 通道账号权重体系
- **全通道账号权重（`weight: 1–100`）**：29 个分舱均支持单号权重与批量设权重，分舱内与全局路由跨舱调度全面采用独立游标的平滑加权轮询（SWRR）。
- **多维智能调度策略**：支持 `expiring-then-channel`（优先消耗临期免费/每日积分）、`smart-health`（基于实时 EWMA 延迟与健康度动态打分）、`cost-first`（按性价比成本优先）、`priority`、`weighted`、`round-robin` 与上下文窗口智能路由（300K 免费 → 1M 溢出自动切档）。
- **干跑决策仿真器 & 智能顺位优化**：内置无副作用路由仿真器（`POST /api/global-router/routes/:id/simulate`）与 24 小时遥测一键顺位优化（`/optimize`），并提供独立在线模型实测台。

### 4. 防风控远程登录体系（纯 HTTP 短信直登 + 云端同代理隔离浏览器）
- **纯 HTTP 短信验证码直登**：PhanthyWork（本机官方腾讯防水墙滑块 `TJCaptcha.js` + 动态 Server Action 发现 + 选填邀请码）、商汤小浣熊（本机官方阿里云滑块）、讯飞 Loomy（本机官方极验 v4 滑块）、AutoClaw 国内版等均可免浏览器秒级发码入库。
- **云端同代理隔离浏览器**：在 Linux 无头环境下通过 Xvfb + Chromium + CDP 实时推流，自动拦截 OAuth PKCE 回调换证并自动注册桌面设备。
- **灵活凭据导入与自动续期**：支持 JSON / Refresh Token / PAT / Cookie 导入及后台无感续期。

### 5. 积分与性价比中心 v2 & 4-Track 自动化签到礼包
- **多量纲资产隔离视图**：将纯积分池、1:1 Token 池（ZCode）、免费次数池（魔搭）分轨统计，支持 14 天趋势图、单号分包明细（`packages[]`）、临期预警与单号一键探活。
- **同模型跨渠道实时比价雷达**：内置全部 29 通道计费模型，支持服务端 SQLite 持久化的自定义校准与单价配置。
- **4-Track 活动调度工作台**：按「每日签到 / 周期窗口 / 一次性礼包 / 余额查询」四轨独立排程，内置自动 cron、一键全量补签与邀请码提取。

### 6. 高可用 429 容灾、安全护栏与 GitHub 在线热更新
- **全链路 429 & 并发容灾**：First-Chunk Gate（首包前无感故障转移）、AIMD 自适应并发控流、ZCode 释放锁冷却间距与按模型独立额度桶（`hasDepletedModelBucket`）、多 Key 池饱和秒切备用通道、失效 Keep-Alive 连接单次无感重试、SSE 心跳保活与空闲流断连保护。
- **内置可选客户端伪装监控与外接 Key 协议推送同步（`系统设置 → 伪装监控`）**：默认关闭、按需开启；支持定时探测官方客户端版本源与全量请求伪装审计，发现新版本后可**逐项选择**下载安装包 / 零重启热部署生效 / 推送下游 / 忽略（`autoDeploy`、`autoPush` 均为可选开关，默认关闭）；并内置**外接 Key 联邦同步中心**（接入他人外接 Key 自动注册推送回调，注册失败自动回退拉取；可选择性确认上游更新，或对外签发 Key 主动推送给下游机子）与**全客户端可扩展协议目录**（覆盖全部 29 个通道并支持任意新增客户端版本/UA/请求头热覆写）。
- **GitHub 在线热更新中心（`系统设置 → 在线更新`）**：支持一键检测 GitHub 新版本、5 阶段可视化升级流水线与实时终端日志；纯前端/文档变更**零重启即时生效**，后端变更自动执行 SQLite `VACUUM INTO` 热备份 → 语法与隔离干跑预检 → 流式请求优雅排空 → 独立 Watchdog 监控重启，健康检查失败自动 `git reset` 回滚。
- **安全与观测**：Scrypt 管理员密码认证、多 API Key 模型/通道白名单与限流、可选 AES-256-GCM 凭据加密、SSRF 防护、敏感字段自动脱敏、Prometheus `/metrics` 指标与飞书/通用 Webhook 告警。

---

## 29 个独立反代专区一览

| 分类 | 通道 ID | 平台名称 | 登录与鉴权方式 | 特色能力 |
| :--- | :--- | :--- | :--- | :--- |
| **国产编程 / 工作台** | `bohrium` | **Bohrium（玻尔·科学空间）** | 云端同代理浏览器（手机/微信/邮箱/CARSI/Google） / `brmToken` / Cookie / JSON / `cpa_` Key | 原生 Chat/Responses/Messages 三协议网关（自动创建仅光子 Key + Sigma 兜底）、JWT 自动续期、**每日 5 项任务自动点亮、学术写作 +20,000 光子、桌面首登 +10,000 光子、新手 7 项礼包、邀请活跃档补齐与专属邀请码一键复制** |
| | `phanthy-work` | **PhanthyWork（范式工作台）** | 手机号 + 短信验证码直登（腾讯滑块 + 选填邀请码） / OAuth PKCE / JSON 导入 | 1:1 Ed25519 桌面证明、三协议自动分流、每日签到 +300、免费月度 3,000 积分核验、成长任务/Token Factory 礼包、**专属邀请码一键生成复制** |
| | `zcode-cn` / `zcode-intl` | **智谱 ZCode（国内 / 国际）** | OAuth 浏览器 / 令牌导入 | Coding-Plan / Start-Plan 双套餐、按模型额度桶避让、`3008`/`3009`/`529` 自适应并发控制、4-Track 自动领包 |
| | `workbuddy-cn` / `workbuddy-intl` | **腾讯 WorkBuddy（国内 / 国际）** | 云端浏览器 / 凭据导入 | 腾讯系编程工作台矩阵、额度同步与成长任务自动领取 |
| | `autoclaw-cn` / `autoclaw-intl` | **AutoClaw（国内 / 国际）** | 短信直登（国内） / 滑块 OAuth（国际） / JWT | 多网关集群、请求签名、`tool_stream` 工具流支持、自动签到 |
| | `qoder-cn` / `qoder-intl` | **阿里 Qoder（国内 / 国际）** | PKCE OAuth / PAT | 1:1 Responses 伪装、PAT 自动续期、多活动自动签到 |
| | `codearts` | **华为云码道 CodeArts** | DPoP ES256 + PKCE OAuth | 黄金向量 `SDK-HMAC-SHA256` 签名、STS 续签、1M 上下文、专属工作台 |
| | `raccoon` | **商汤小浣熊 Raccoon** | 手机号 + 短信验证码直登（阿里云滑块） / 密文密码 / OAuth | 1:1 客户端伪装、每日签到与积分同步 |
| | `loomy` | **讯飞 Loomy** | 手机号 + 短信验证码直登（极验 v4 滑块） / 桌面 OAuth | 1:1 桌面伪装、每日签到与免费奖励领取 |
| | `officeace` | **果办 OfficeAce** | OAuth / ModelAppKey | 华为云签名体系、额度与活动同步 |
| | `doubao` / `doubao-work` | **豆包 / 豆包桌面端** | 官方扫码二维码 / Cookie / 云端浏览器 | 豆包原生 SSE 解析（`thinking` / `tool_calls`）、防冻结轮询 |
| | `stepcode` | **阶跃星辰 StepCode** | CLI 扫码 / API Key / `auth.json` | Step Plan 适配与多模型路由 |
| | `kimi-work` | **Kimi Work（桌面端）** | 桌面 `config.json` / Work Token | Kimi 桌面端协议伪装与自动续期 |
| | `modelscope-cn` / `modelscope-intl` | **魔搭 ModelScope（国内 / 国际）** | SDK Token / Cookie 批量导入 | 免费额度池管理、专属工作台与单日次数追踪 |
| **国际 AI 官方订阅** | `codex` | **OpenAI Codex（ChatGPT 订阅）** | `auth.json` / Refresh Token / Access Token | 1:1 Codex CLI 0.169.0 伪装（`codex_cli_rs` UA / `session-id` / `thread-id` / `prompt_cache_key`）、Responses 原生流、Chat/Anthropic/Responses 三协议入口、`refresh_token` 轮换原子持久化、ChatGPT 用量窗口查询 |
| | `gemini` | **Gemini Web（gemini.google.com 网页客户端）** | 网页 Cookie（`__Secure-1PSID` / `__Secure-1PSIDTS`，支持 Cookie 字符串 / JSON 数组 / 会话 JSON） | StreamGenerate 原生流式解析（99 项 `f.req` + 模型/思考双写头伪装、无挂起槽位、SAPISIDHASH 认证、XSRF 自愈）、`batchexecute` RPC（GetUserStatus 动态模型目录 / 5 小时与每周用量 / AI credits / 附加配额 / 风控状态）、`RotateCookies` 子集轮换（10 分钟 + 429 退避）、Set-Cookie 吸收回写、两步上传与 `message.txt` 长上下文附件、缺失重同步（resync）与 UI 组件 Markdown 渲染、三协议入口、工具调用提示词协议 |
| | `antigravity` | **Antigravity（agy CLI）** | `antigravity-oauth-token` / Refresh Token | 独立 Antigravity OAuth 客户端与 `daily-cloudcode-pa` 端点、Gemini 4 三档位 + Claude 5.5 模型目录、三协议入口、配额桶查询 |
| **国际 IDE / 云开发** | `trae` | **Trae（字节国际 IDE）** | 云端浏览器 / 回调粘贴 | 原生设备证明、积分同步与自动签到 |
| | `kiro` | **Kiro（AWS Q Developer）** | Refresh Token / 凭据 JSON | 原生 AWS `event-stream` 二进制帧解析、OIDC 自动续期 |
| | `aws-quick` | **Amazon Quick / QuickWork** | OAuth PKCE / Refresh Token / JSON | AIDP/Gateway WebSocket 帧桥接、QBS 用量与工具调用 |
| | `opencode` | **OpenCode Zen** | 官方 Console API Key / `opencode2api` 引擎 | 4 协议自动适配（含 Gemini SSE）、专属代理池轮询工作台 |
| **通用聚合** | `magpie` | **Magpie 本地网关（usemagpie.ai 内置插件）** | 本机回环 `http://127.0.0.1:3425`（Key 可留空，自动记为 `magpie-zyapi` / `magpie-<appId>`）/ 局域网共享 https + 网关 Key | 第 29 个内置插件分舱：OpenAI Chat / Anthropic Messages / OpenAI Responses 三协议原生透传 + 图像接口、`/v1/models`（含 `kind=all`）模型同步、`/v1/magpie/quotas` + `accounts` 订阅窗口与余额映射、`/v1/magpie/usage` 用量、`X-Magpie-Session` / `X-Magpie-Account` 路由头、局域网 403 优雅降级、SSRF 回环端口窄白名单；**侧栏 → Magpie 插件（`#magpie`）**内置状态/探活、一键签发网关 Key、`magpie://import?...` 导入链接与伴随提供者插件源码生成（详见 [docs/magpie-plugin.md](./docs/magpie-plugin.md)） |
| | `custom-api` | **自定义 API 端点池** | 多 Key 批量导入（每行一个，支持独立代理） | 支持 OpenAI Chat / Anthropic / Responses / Gemini、通配符模型映射、单 Key 并发均衡与失效自动剔除 |

---

## 仓库源码结构（完整前后端源码）

```text
├── src/                  # 完整后端 ESM 源码（98 个模块，唯一真相源）
│   ├── app.js            # Fastify 应用装配、CSP 安全头、压缩与静态控制台托管
│   ├── index.js          # 进程入口与优雅停机
│   ├── channels/         # 29 个物理隔离反代分舱实现（含加密签名、协议适配与活动签到）
│   ├── core/             # 智能路由（AIMD/SWRR/EWMA/模型桶/上下文窗口）、Fail-Closed 代理传输、协议互转、远程登录、热更新、调度器与告警
│   ├── db/               # SQLite 架构迁移与仓储层（账号、冷却、代理、模型、路由、统计、API Keys）
│   ├── routes/           # 代理网关（/v1/* & /:channelId/v1/*）、管理 API、AI 助手与 Prometheus 指标
│   └── types/            # 通道 ID 注册表与元数据定义
├── web/
│   ├── src/              # Vue 3 + TypeScript + Vite 控制台基础源码
│   ├── overlays/         # 未压缩 Vue 3 运行时扩展模块（总览/积分/路由/专属工作台/活动/比价计算器）
│   └── public/assets/    # 静态资源（含作者赞赏码）
├── dist/                 # 开箱即用的构建产物（由 npm run build:server 从 src/ 同步，含前端编译产物）
├── scripts/
│   ├── build-server.mjs  # 语法校验并同步 src/ -> dist/（--check 校验源码/产物/扩展/版本四维一致）
│   ├── bump-version.mjs  # 统一升级并校验 package.json、web/package.json 与前端缓存版本号
│   └── smoke-test.mjs    # 93 项全链路端到端冒烟与回归测试门禁
├── tests/                # Vitest 单元测试与集成测试
├── deploy/               # PM2 与 systemd 生产部署模板
├── docs/                 # 客户端指纹与协议对齐技术文档
└── CHANGELOG.md          # 完整版本变更记录
```

---

## 快速开始

运行环境要求：**Node.js 22+**（如使用云端隔离浏览器远程登录，建议 Linux 服务器安装 Chromium 与 `xvfb`）。

### 本地 / 源码启动

```bash
git clone https://github.com/ooks37/channel-proxy-hub.git
cd channel-proxy-hub
npm install
npm run build:server

# 启动控制台与反代网关（默认端口 3065）
ADMIN_PASSWORD="change-me-strong-password" PORT=3065 npm start
```

开发模式（热监听 `src/`）：

```bash
ADMIN_PASSWORD="dev-password" PORT=3065 npm run dev
```

### 校验与 93 项回归测试

```bash
npm run build:check   # 校验 src/dist 一致性、web/overlays 一致性与版本号统一
npm run test:smoke    # 运行 93 项端到端回归测试门禁
```

---

## 生产环境部署

### 方式一：PM2（推荐，支持控制台 GitHub 一键热更新）

```bash
# 编辑 deploy/ecosystem.config.cjs 配置 ADMIN_PASSWORD / GLOBAL_GATEWAY_KEY 等环境变量
pm2 start deploy/ecosystem.config.cjs
pm2 save
```

后续升级**无需手动重新部署**：登录控制台进入 **系统设置 → GitHub 在线更新**，点击 **检查更新 → 一键热更新** 即可自动完成备份、拉取、预检与平滑重启（异常自动回滚）。

### 方式二：systemd

```bash
sudo cp deploy/channel-proxy-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now channel-proxy-hub
```

### 方式三：Docker

```bash
docker build -t channel-proxy-hub .
docker run -d --name channel-proxy-hub --restart unless-stopped \
  -p 3065:3065 \
  -v "$(pwd)/data:/app/data" \
  -e ADMIN_PASSWORD="change-me-strong-password" \
  channel-proxy-hub
```

---

## 常用网关地址

| 入口 | 地址 | 说明 |
| :--- | :--- | :--- |
| **管理控制台** | `http://<host>:3065/` | Vue 3 可视化运维控制台 |
| **全局智能路由入口** | `http://<host>:3065/v1` | 统一 OpenAI / Anthropic / Responses 聚合入口 |
| **指定分舱直连入口** | `http://<host>:3065/<channelId>/v1` | 直连指定反代分舱（如 `/phanthy-work/v1`、`/zcode-intl/v1`） |
| **健康检查** | `GET /health` | 返回服务状态、版本号、已加载通道数与运行时长 |
| **Prometheus 指标** | `GET /metrics` | 监控指标采集（支持可选 `METRICS_TOKEN` 鉴权） |

---

## 版本发布规范

```bash
npm run version:bump patch   # 补丁版本：v1.5.1 -> v1.5.2
npm run version:bump minor   # 功能里程碑：v1.5.1 -> v1.6.0
```

命令会自动同步更新 `package.json`、`package-lock.json`、`web/package.json` 及前端静态资源缓存后缀（`?v=X.Y.Z`）。

---

## 支持作者 · 淡墨

如果 **ZYAPI（Channel Proxy Hub）** 帮你节省了时间或提升了多渠道聚合效率，欢迎点一个免费的 **Star ⭐**，或者微信扫描下方赞赏码请作者喝杯咖啡 ☕，你的支持是项目持续维护和适配新渠道的最大动力！

<p align="center">
  <img src="./dist/web/assets/sponsor-qr.jpg" alt="淡墨的微信赞赏码" width="260" />
</p>
