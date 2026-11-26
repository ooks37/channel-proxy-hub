# ZYAPI

多通道物理隔离 AI 反向代理与智能路由网关（13 独立反代分舱 + 自定义 API 三协议池 + 全局智能路由 `/v1`）。

## 核心能力

- **13 通道隔离分舱**：涵盖 WorkBuddy / ZCode / AutoClaw / Qoder（国内与国际双版）、ModelScope（国内与国际双版）、Raccoon、Trae 及自定义 API 直连池，单通道账号、凭据、模型与日志严格隔离。
- **自定义 API 池（`custom-api`）**：支持 OpenAI Chat / Anthropic Messages / OpenAI Responses 三协议互转、单端点多 Key 轮询与单 Key 冷却摘除、并发探活、通配别名映射（如 `claude-*=anthropic/claude-*`）、cURL 一键解析及上线前预检。
- **全局智能路由（`/v1`）**：支持跨通道统一模型路由、FEFO 最临期额度优先、加权/低延迟策略、会话粘性与 Prompt Cache 亲和、故障自动切换与严格 SSRF/Fail-Closed socks5h 出站代理保护。
- **可观测性与控制台**：首页日 / 周 / 月多周期消耗总览、分时与 12 月趋势图表、模型/通道/Key 归因排行、宿主机与 SQLite 状态监控、Webhook 告警及 `/metrics` Prometheus 指标。

## 快速运行

```bash
npm ci
npm run test:smoke
npm start
```

生产环境推荐使用 PM2（`deploy/ecosystem.config.cjs`）或 systemd（`deploy/zyapi.service`），并配置 `ADMIN_PASSWORD` 与网关 `API Key`。
