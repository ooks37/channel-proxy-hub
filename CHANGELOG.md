# Changelog

All notable releases of **Channel Proxy Hub** follow [Semantic Versioning](https://semver.org/) (`vMAJOR.MINOR.PATCH`):
- **Minor (`v1.0` → `v1.1` → `v1.2` → `v1.3` → ...)** for feature milestones and module upgrades.
- **Patch (`v1.3.1`, `v1.3.2`, ...)** for backwards-compatible bug fixes and client disguise refreshes.
- Use `npm run version:bump <minor|patch|X.Y.Z>` to keep `package.json`, `package-lock.json`, `web/package.json`, and web asset cache-busters (`?v=X.Y.Z`) strictly in sync.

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
