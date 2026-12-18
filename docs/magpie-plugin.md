# Magpie 本地网关内置插件（`magpie` 分舱）

> 对应上游项目：[`yetone/magpie`](https://github.com/yetone/magpie)（[usemagpie.ai](https://usemagpie.ai)）—— 一个把本机已登录的订阅账号（Codex、Claude、Gemini…）与 API Key 统一暴露为 OpenAI Chat / Anthropic Messages / OpenAI Responses 三协议的本地 LLM 网关，默认监听 `http://127.0.0.1:3425`。

ZYAPI 从 **v1.12.0** 起将 Magpie 作为第 **29** 个内置反代分舱（`magpie`）与「侧栏 → Magpie 插件（`#magpie`）」插件中心一起内置，网关由 Magpie 独立进程提供。

v1.14.1 默认显示服务器上运行的 Magpie Web 原版网页，直接打开供应商页。管理路径 `/api/magpie/web/` 需要登录 ZYAPI 且管理密码已启用；仅将此管理权限授予可信管理员，原生界面提供 Magpie 自身的完整管理权限。Web 端口仅监听本机。

「反代专区」展示目录，账号和模型状态来自当前托管网关。目录基于 [Magpie 0.1.6651](https://github.com/yetone/magpie/tree/v0.1.6651) 的 `presets`、`agents` 和 GUI `SUBS`，以及 [社区提供者注册表快照](https://github.com/magpie-community/plugins/blob/020ecc61a5e47439c06957cbaba7ebad77ab86c6/registry.json)。同一平台可能对应多种接入方式。目录不是已安装清单，更新网关不会自动更换目录快照。自 v1.14.0 起，目录中每个上游条目（API 预设、本地/远程服务、订阅、社区插件）都可以在页面内直接添加或管理账号：Key 预设填写 Key（Azure / 远程 Magpie / 百炼 / Cloudflare Jev / Vertex / 本地服务提供各自所需字段），内置订阅走官方授权流程，插件型订阅与社区插件可一键安装后按插件提供的登录方式授权。使用端不是上游。

---

## 1. 能力总览

| 模块 | 位置 | 说明 |
| :--- | :--- | :--- |
| 协议与配置核心 | `src/channels/magpie/config.js` | 默认端口 / 地址解析、URL 规范化、协议推断、别名生成、导入链接 `magpie://import?...` / `https://usemagpie.ai/import#...`、伴随提供者插件源码生成 |
| 分舱 Pod | `src/channels/magpie/index.js` | 凭据解析、请求准备（三协议原生透传 + 互转 + 图像）、错误分类与冷却、模型同步、额度/用量映射、网关探活 |
| 插件中心 API | `src/routes/admin-magpie.js`、`admin-magpie-service.js`、`admin-magpie-web.js` | `/api/magpie/*` 状态、配置、探活、网关 Key 签发、导入链接、插件源码、托管服务与账号控制台 |
| 插件中心 UI | `web/overlays/cph-pro-views.js` → `create_SettingsMagpiePanel()` | 侧栏 → Magpie 插件（`#magpie`） |
| 出站 SSRF 白名单 | `src/core/egress/ssrf-guard.js` | `isMagpieGatewayTarget()`：仅放行回环地址 + 端口 `MAGPIE_GATEWAY_PORT`（默认 3425） |
| 计费 / 续期 / 活动 / 导入 | `credit-token-ratios.js`、`account-repo.js`、`activity-catalog.js`、`legacy-importer.js`、`remote-login-manager.js`、`protocol-sync-manager.js` | 计费档案 `credits_tiered`、续期徽标「本地网关」、`get_balance` 活动、旧数据识别与直录 |

---

## 2. 网关契约（已对接）

| 端点 | 用途 |
| :--- | :--- |
| `GET /api/hello` | 探活，返回 `{ name: "magpie", version }` |
| `GET /v1/models` / `GET /v1/models?kind=all` | 模型目录（`id` / `display_name` / `owned_by` / `reasoning` / `supported_reasoning_levels` / `reasoning_levels` / `context_window` / `max_output_tokens` / `modalities` / `kind`） |
| `POST /v1/chat/completions` | OpenAI Chat（含流式、工具调用、推理档位） |
| `POST /v1/messages` | Anthropic Messages 原生透传（`x-api-key` + `anthropic-version`） |
| `POST /v1/responses` | OpenAI Responses 原生透传 |
| `POST /v1/images/generations` / `/v1/images/edits` | 图像生成与编辑 |
| `GET /v1/magpie/quotas` | 订阅 / 套餐 / 余额窗口（`windows[]`、`balance`、`error`、`alias`、`pin`…） |
| `GET /v1/magpie/accounts?models=1` | 网关内已配置账户与启用状态 |
| `GET /v1/magpie/usage?period=month` | 本月调用量 / Token / 费用 |

### 认证与请求头

- 本机回环：Key 可留空，自动记为 `magpie-zyapi`；填写 `appId` 时发送 `Authorization: Bearer magpie-<appId>`（Magpie Usage 中以此名计数）。
- 显式网关 Key 优先，绝不被 `appId` 覆盖。
- 可选 `X-Magpie-Session`（会话路由跟踪）与 `X-Magpie-Account: <pin>`（固定账户），既可在账号凭据中配置，也可由客户端请求头透传（`proxy-gateway.js` 白名单已放行）。
- 非本机（局域网共享）网关：必须使用 `https://` 并填写 Magpie「网络与共享」生成的网关 Key；回环地址仅允许端口 `MAGPIE_GATEWAY_PORT`（默认 3425），其余端口在生产环境一律拒绝（`assertSafeMagpieBaseUrl` / `parseMagpieCredentialsInput`）。
- 本机回环目标在传输层强制 `proxyMode: 'direct'`，即使账号误绑了远程代理也不会把 `127.0.0.1` 请求绕到代理出口。

### 三协议策略

| 账号 `upstreamProtocol` | 行为 |
| :--- | :--- |
| `auto`（默认） | **零翻译**：Anthropic 客户端走 `/v1/messages`、Responses 客户端走 `/v1/responses`、OpenAI Chat 客户端走 `/v1/chat/completions`；OpenAI Chat 客户端请求 `anthropic/*` 或 `claude-*` 模型时自动切原生 Messages |
| `openai-chat` | 固定 `/v1/chat/completions`（跨协议由 hub 互转） |
| `anthropic-messages` | 固定 `/v1/messages`（原生请求体透传，必要时转换） |
| `openai-responses` | 固定 `/v1/responses`（原生请求体透传，必要时转换） |

### 错误分类与冷却

- `401` → `token_expired`；`402` / `403`（局域网共享限制 / 网关 Key 超限）→ `quota_limited`；`408` / `504` → `transient`；`529` → `concurrency_limited`；`429` 区分额度 vs 并发；内容策略 → `content_blocked`；上下文超限 / `400` / `404` / `413` / `422` → `fatal`；`5xx` → `upstream_error`。
- 冷却：优先解析 `X-Magpie-Limit-Reset`（RFC3339），否则 `429` 默认 10 分钟、`401/403` 5 分钟、其余 30 秒。

### 额度映射

- `/v1/magpie/quotas` 的百分比窗口 → `packages[]`（`unit: '%'`，`remain/total/used`），`minRemain` 作为账号 `remainCredits`；`balance` 数值 → 余额包；`unlimited` / `text` / `display` → 文本包；`planName` 形如 `Magpie 网关 · N 提供商 · M 账户（K 启用）`。
- 本机访问但 Magpie 未开启「在局域网共享」时 `/v1/magpie/quotas` 会返回 `403`：活动返回成功并给出中文提示（不编造额度数字）。
- 活动 `get_balance` 同时探活 `/api/hello`、统计 `/v1/models` 数量并把 `gatewayVersion / gatewayModelsCount / gatewayProbedAt` 写回账号凭据。

---

## 托管官方网关（v1.13.0）

「服务管理」负责网关进程。此模式无需桌面客户端。面向启用管理密码、以 root 运行 ZYAPI 的 Debian x86-64 / systemd 主机；未配置控制器时仍可连接独立网关。系统管理员首次部署时需创建独立系统账号和 0700 数据目录 `/var/lib/zyapi-magpie`，将 `deploy/zyapi-magpie.service` 安装到 `/etc/systemd/system/`，将 `deploy/magpie-controller.sh` 安装为 `/opt/zyapi-magpie/controller`（root 所有、0700），重载 systemd 后在页面安装。控制器仅执行固定子命令，安装时校验官方 CLI 摘要，更新时从官方 GitHub Release 获取新版本和摘要，保留上一版程序和数据快照。

托管网关同时开启仅监听回环地址的网页控制接口（`127.0.0.1:3430`），网页密钥由控制器在首次启动前生成到 `/opt/zyapi-magpie/web.env`（`MAGPIE_WEB_KEY`，0600、root 所有）。服务单元通过 `EnvironmentFile` 读取该密钥，不再设置 `MAGPIE_NO_ACCOUNTS`，并执行 `accounts discovery on`；`/opt/zyapi-magpie/bin/claude` 指向系统 `claude.orig` 作为登录用 CLI 入口。ZYAPI 的 `/api/magpie/console` 使用该密钥在服务器本机调用 Magpie 网页 API，浏览器只与本机 ZYAPI 交互，永远拿不到网页密钥或供应商密钥。

在「反代专区」选择任一上游条目添加账号（Key、授权或安装插件），点击「服务管理 → 接入本机网关」，确认可用模型后同步到分舱，按需配置全局路由。停用服务保留数据，不会修改已有全局路由。不要将请求转回本机的同一网关。服务日志仅展示系统生命周期和近期操作，不展示供应商密钥。独立目录不包含在 ZYAPI 数据库备份内。

### 账号控制台（v1.14.0）

- **API / 本地 / 远程预设**：页面按预设类型显示表单——普通预设只需 API Key；Azure 填资源端点（短名称自动补全 `https://<name>.openai.azure.com`）；Remote magpie 填局域网地址与网关 Key；百炼填区域（7 个区域含 Token Plan）与 Workspace；Cloudflare Jev 可覆盖地址；Google Vertex 支持项目 ID + 区域、凭据文件绝对路径或 API Key；Ollama / LM Studio / oMLX / MLX-Serve / llama.cpp / GPUStack 可改本机地址，Key 可留空。保存后同一供应商可继续追加 / 启停 / 移除多个 Key，或停用、刷新模型、移除供应商。
- **内置订阅**：Claude Code、Codex / ChatGPT、ChatGPT API、GitHub Copilot、Gemini 使用官方授权流程。登录以 `linkOnly` 方式启动，服务器不会自动打开浏览器：页面展示授权链接、设备码或一次性验证码，支持粘贴回调地址或授权码、轮询状态、取消登录；Claude 另支持直接保存 Setup Token。
- **插件型订阅与社区插件**：安装目录内的固定 npm 包（`@magpie-community/...`，不执行任意地址代码），安装为后台任务并轮询进度。若 Magpie 技能检查返回告警（`held`），页面列出告警摘要，确认后带 `seen` 重新提交。已安装插件可停用、启用、卸载；插件提供的每种登录方式（浏览器授权、设备码、API Key、引导问题）都可从页面发起，按提示逐步回答后轮询完成。Magpie 已撤回的订阅插件（如 Antigravity）自动引导到目录中对应的 `agy` 插件。
- **账号管理**：对已有 Key 或订阅登录执行启用 / 停用 / 设为当前 / 移除 / 退出登录。

### 账号控制台 API

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/api/magpie/console` | 重建并返回脱敏后的控制台状态（供应商、预设、插件提供者、已安装插件、可迁移项、后台任务与历史） |
| POST | `/api/magpie/console` | 固定白名单动作代理到 Magpie 网页 API，需管理员登录且主机已安装控制器（测试可通过 `CPH_MAGPIE_WEB_URL` / `CPH_MAGPIE_WEB_KEY` 覆盖回环地址与密钥） |

`POST /api/magpie/console` 支持的 `action`：

| action | 参数 | 说明 |
| :--- | :--- | :--- |
| `provider.save` | `preset`、`apiKey`、`endpoint`、`workspace`、`region`、`project`、`location`、`credentials`、`decide`、`address`、`name` | 校验并构造 Magpie `POST /api/provider/save` 请求体 |
| `provider.toggle` / `provider.delete` | `provider`、`on`（toggle） | 启停 / 移除供应商 |
| `provider.refresh` | `provider` | 后台任务刷新该供应商模型 |
| `key.add` / `key.toggle` / `key.remove` | `provider`、`apiKey`、`name`；`ref`、`on` | 多 Key 管理（`/api/keys/*`） |
| `signin.start` / `signin.status` / `signin.callback` / `signin.cancel` | `agent`、`site`（codex `device` 等）；`id`；`url` | 内置订阅授权流程（仅 claude / codex / chatgpt-api / copilot / gemini） |
| `signin.claudeToken` | `token` | 保存 Claude Setup Token |
| `plugin.prompt` / `plugin.signin` | `pid`、`method`、`inputs`、`key`、`value` | 插件登录引导问题与登录执行 |
| `plugin.add` / `plugin.remove` / `plugin.toggle` | `spec`、`seen`；`off` | 安装（支持告警确认）、卸载、启停插件 |
| `account.toggle` / `account.forget` / `account.switch` | `agent`、`user`、`on`（toggle） | 订阅 / 插件账号管理（`/api/login/*`） |

所有响应在服务端按白名单重建：`keyList`、`account.logins`、插件方法、授权状态等字段逐项截取，绝不回传密钥、Token 或网页 Cookie；错误文本会脱敏 `MAGPIE_WEB_KEY=`、`magpie_web_<port>=`、`sk-/mgw-/cf-/fk-` 前缀与 `?k=` 参数。

## 3. 插件中心（侧栏 → Magpie 插件（`#magpie`））

- **网关状态**：在线/离线、版本、模型数、订阅账户数、额度读取、本月用量、最近探测时间，支持一键「保存并探测」。
- **账号**：一键添加本机账号（默认 `http://127.0.0.1:3425`）、同步模型、逐号查询网关额度。
- **模型目录**：展示已同步的 Magpie 模型（提供商、kind、推理档位、上下文窗口），支持搜索与「查看全部网关模型」。
- **ZYAPI 作为 Magpie 提供者**：
  - 一键签发 / 轮换仅允许 `magpie` 分舱（或 `*`）的网关 API Key（`POST /api/magpie/gateway-key`），列表与状态接口只返回脱敏后的 Key。
  - 生成 `magpie://import?...` 协议链接、`https://usemagpie.ai/import#...` 网页链接与 `magpie import '...'` CLI 命令。
  - 推荐下载 `zyapi.mjs`，无需服务器运行 Magpie。将文件保存在客户端固定目录，在该目录按顺序运行：

```sh
magpie plugin add ./zyapi.mjs
magpie plugin login zyapi
magpie provider refresh zyapi
magpie models
```

登录时使用有目标路由权限的网关密钥。请勿使用只授权 `magpie` 分舱的密钥将流量发回同一个网关。插件按 `/v1/models` 和可选白名单取交集，不编造模型；更改白名单后重新下载并刷新。普通 API 兼容接入可改用原生导入，无需同时安装。参考 [Magpie 宿主](https://github.com/yetone/magpie/blob/2cf5f35ef09add4d86eb5d5bdf613897b12688be/internal/plugin/host.js) 和 [原生导入](https://github.com/yetone/magpie/blob/2cf5f35ef09add4d86eb5d5bdf613897b12688be/internal/provider/importurl.go)。

### 插件中心 API

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/api/magpie/status?probe=0` | 插件状态（配置、网关探活、账号、模型、已关联全局路由、Key 脱敏摘要） |
| GET / PATCH | `/api/magpie/config` | 读取 / 保存插件全局配置（端口、地址、appId、默认协议、导入模型、提供者名、Key 名称与允许通道） |
| POST | `/api/magpie/probe` | 按给定地址探活网关（不跟随重定向，超时受控） |
| POST / DELETE | `/api/magpie/gateway-key` | 签发 / 轮换（`rotate: true`）/ 删除专用网关 Key |
| POST | `/api/magpie/import-link` | 生成导入链接（`withKey` 默认 true，缺 Key 时自动签发） |
| GET | `/api/magpie/plugin-source` | 生成伴随提供者插件源码与安装提示（`?hubUrl=` 指定回指地址） |

---

## 4. 账号接入方式

1. 控制台 → 反代专区 → **Magpie 本地网关插件** → 新建账号，填写网关地址（默认 `http://127.0.0.1:3425`），本机 Key 可留空；可填 `appId`、`pin`、`upstreamProtocol`、`session`。
2. 粘贴 JSON / URL / 纯 Key：`parseMagpieCredentialsInput` 统一规范化（自动去掉 `/v1/...` 后缀、`Bearer ` 前缀，`localhost` → `127.0.0.1`）。
3. 旧数据导入：`provider` 为 `magpie` / `magpie-gateway`、端点指向 `127.0.0.1:3425`、或凭据含 `magpieGateway` / `magpieGatewayKey` 时自动归入 `magpie` 分舱。
4. 远程登录（token 模式）：`/api/channels/magpie/login/start` 直录网关凭据。

---

## 5. 安全要点

- **窄白名单**：出站 SSRF 仅放行回环地址上的 `MAGPIE_GATEWAY_PORT`（默认 3425）；`10.0.0.0/8`、`169.254.169.254` 等内网/元数据地址仍被拦截。端口可通过 `MAGPIE_GATEWAY_PORT` 或 `MAGPIE_GATEWAY_URL` 调整。
- **凭据不落日志**：状态接口与账号摘要只输出脱敏 Key（`xxxx****xxxx`）；网关 Key 仅在签发响应中返回一次完整值。
- **HTTPS 强制**：非回环地址必须 `https://`，拒绝 URL 内嵌账号密码。
- **不跟随重定向**：探活与额度请求均 `redirect: 'error'`，避免被诱导到任意主机。

---

## 6. 配置项（环境变量）

| 变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `MAGPIE_GATEWAY_PORT` | `3425` | 本机 Magpie 网关端口（SSRF 白名单与账号校验共用） |
| `MAGPIE_GATEWAY_URL` | `http://127.0.0.1:3425` | 默认网关地址（端口优先） |
| `ALLOW_LOCAL_UPSTREAM=true` | 关闭 | 显式放开本机上游端口限制（仅测试/调试用，生产不要设置） |

---

## 7. 测试覆盖

`scripts/smoke-test.mjs` test **93** 覆盖：

- 网关配置、URL 规范化、导入链接与伴随插件源码生成；
- 凭据解析（对象 / JSON / URL / 纯 Key、`appId` 派生、pin 校验、生产模式端口与 https 限制）；
- 三协议请求头 / URL / 原生透传与互转、图像端点、回环直连强制；
- 错误分类与 `X-Magpie-Limit-Reset` 冷却；
- 生产模式 SSRF 窄白名单（3425 放行、3426 / 内网 / 元数据拦截）；
- 模型规范化（推理档位合并、别名、媒体 kind）；
- 额度映射（百分比窗口、余额、pin 过滤、空额度）；
- mock Magpie 网关全链路：管理端建号、模型同步（含 `kind=all`）、`get_balance`、局域网 403 优雅降级、全局路由 + Chat/流式 / Anthropic / Responses / 图像端到端、PATCH 凭据替换、导出导入；
- 插件中心 API 与 UI 产物标记（品牌、登录表单、设置页签、面板、overlay 一致性）。

`scripts/smoke-test.mjs` test **96** 覆盖账号控制台：

- `buildProviderSaveBody` 对全部非直连预设（Azure、Remote magpie、百炼各区域与实时预设覆盖、Cloudflare Jev、Vertex、本地服务）的请求体与非法输入拒绝；
- 脱敏器：供应商 Key / Key 列表 / 账号登录 / 插件方法 / 授权状态 / 告警报告 / 错误文本；
- mock Magpie 网页服务器强制 Cookie 契约，验证管理员鉴权、`GET /api/magpie/console` 状态重建、供应商保存/启停/删除/刷新、多 Key 管理、内置订阅登录全流程、插件引导问题与登录、插件安装告警确认与 `seen` 重试、账号切换/停用/退出、未知动作与越界参数拒绝；
- 控制器与服务单元文本（`--web=127.0.0.1:3430`、`EnvironmentFile`、`ensure_runtime`、`accounts discovery on`、`claude.orig` 链接、无 `MAGPIE_NO_ACCOUNTS`）以及目录 UI 可添加账号标记。
