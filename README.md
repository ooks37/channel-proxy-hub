# Channel Proxy Hub (`v1.5.1`)

24-Channel Physically Isolated Node.js Reverse Proxy Hub with `socks5h` per-account egress binding, 1:1 native client disguise, remote browser/OAuth login, global smart routing (FEFO credit priority, universal per-account SWRR weights, live EWMA health/latency `smart-health` & `cost-first` scheduling, dry-run route simulator, sticky sessions, AIMD adaptive concurrency, per-model quota bucket awareness, multi-channel fast-cascade failover), Credits & Cost-Effectiveness Center v2, GitHub Online Hot-Update Center, bespoke per-channel Pod Studios, 4-track activity & check-in scheduler, bidirectional OpenAI / Anthropic / Responses protocol translation (including **Codex Remote Compaction v2**), Prometheus metrics, and Webhook alerts.

> **Versioning**: Follows Semantic Versioning (`v1.0.0` → `v1.1.0` → `v1.2.0` → `v1.3.0` → `v1.4.0` → `v1.5.0`). See [CHANGELOG.md](./CHANGELOG.md) and [GitHub Releases](https://github.com/ooks37/channel-proxy-hub/releases).

## Repository Structure (Complete Source)

```text
├── src/                  # Complete backend ESM source (all 23 channel pods, core router/egress/protocol, DB repos, routes)
│   ├── app.js            # Fastify app wiring, security headers, compression, static console
│   ├── index.js          # Process entrypoint & graceful shutdown
│   ├── channels/         # 24 isolated channel pods (phanthy-work, aws-quick, kiro, zcode, workbuddy, autoclaw, qoder, codearts, custom-api, doubao, opencode, loomy, officeace, stepcode, kimi-work, raccoon, trae, modelscope)
│   ├── core/             # Router (AIMD/pacing/model-bucket/context-window), Fail-Closed egress transport, protocol translators, disguise, remote login, scheduler, alerts
│   ├── db/               # SQLite schema & repositories (accounts, cooldowns, proxies, models, routes, stats, API keys)
│   ├── routes/           # Proxy gateway (/v1/* & /:channelId/v1/*), admin APIs, AI assistant, Prometheus metrics
│   └── types/            # Channel registry identifiers & metadata types
├── web/
│   ├── src/              # Vue 3 + Vite console base source (views, components, API client, Aliyun captcha)
│   └── overlays/         # Unminified runtime Vue 3 overlay modules (cph-pro-views, cph-router-pro, cph-pod-studios, cph-activities-v2, cph-ratio-calc)
├── dist/                 # Ready-to-run build output synced from src/ + compiled web console assets
├── tests/                # Unit & integration test suite (Vitest)
├── scripts/
│   ├── build-server.mjs  # Validates syntax & syncs src/ -> dist/ (--check verifies src/dist, overlays & version parity)
│   ├── bump-version.mjs  # Bumps & verifies unified SemVer across package.json, web/package.json & web assets
│   └── smoke-test.mjs    # Full end-to-end smoke & regression suite (71 tests)
├── CHANGELOG.md          # Release history (v1.0.0 -> v1.1.0 -> v1.2.0 -> v1.3.0 -> v1.4.0)
├── deploy/               # PM2 ecosystem & systemd unit templates
└── docs/                 # Client fingerprint & protocol alignment notes
```

## Features

- **24 Isolated Channel Pods & Bespoke Pod Studios**:
  - `phanthy-work` — 4Paradigm PhanthyWork / PhanthyCode with 1:1 Ed25519 desktop attestation (`desktop-device-v1` + `desktop-inference-v2`), OpenAI/Anthropic/Responses auto-routing, OAuth PKCE login, daily check-in (+300 pts), monthly 3,000-pt free pack registration, onboarding task gifts & Token Factory activation
  - `workbuddy-cn` / `workbuddy-intl` — Tencent WorkBuddy/CodeBuddy matrix, quota sync & growth tasks
  - `zcode-cn` / `zcode-intl` — Z.AI/BigModel dual-plan (`coding-plan` / `start-plan`), 4-track claiming, Aliyun captcha pool, per-model bucket awareness, post-release pacing & `3008`/`3009`/`529` concurrency protection
  - `autoclaw-cn` / `autoclaw-intl` — AutoClaw multi-gateway cluster, signed headers, `tool_stream`, `810000`/`810001` quota classification
  - `aws-quick` — Amazon Quick / QuickWork OAuth PKCE + AIDP/Gateway WebSocket framing, QBS usage & tool bridge
  - `kiro` — AWS Q Developer / CodeWhisperer native event-stream parser & OIDC refresh
  - `qoder-cn` / `qoder-intl` — PKCE OAuth + PAT auto-refresh & multi-campaign check-in
  - `codearts` — Huawei Cloud CodeArts Doer SDK-HMAC-SHA256 signing & DPoP ES256
  - `opencode` — OpenCode Zen / `opencode2api` proxy-pool rotation studio
  - `doubao` / `doubao-work` — Doubao native SSE (`thinking` / `tool_calls`) & QR login
  - `officeace` / `stepcode` / `kimi-work` / `loomy` / `raccoon` / `trae` / `modelscope-cn` / `modelscope-intl`
  - `custom-api` — OpenAI Chat / Anthropic Messages / OpenAI Responses / Google Gemini multi-key pool with per-key isolated proxies, per-key in-flight balancing, per-model key cooldowns, pool-saturation fast failover & thinking-budget sanitization
- **Full Protocol Compatibility (`/v1/*` & `/:channelId/v1/*`)**:
  - OpenAI Chat Completions (`/v1/chat/completions`)
  - Anthropic Messages (`/v1/messages`, `/v1/messages/count_tokens`)
  - OpenAI Responses API (`/v1/responses`) with **Codex Remote Compaction v2**
  - OpenAI Images (`/v1/images/generations`, `/v1/images/edits`)
- **429 Resilience, Reliability & Security**:
  - First-Chunk Gate (transparent upstream failover before HTTP 200 SSE commit)
  - AIMD adaptive concurrency limiting, ZCode post-release lock spacing, per-model quota bucket skipping & multi-channel per-channel failure cascade caps
  - Stale keep-alive socket detection & single-shot fresh-connection retry (Fail-Closed proxy preserved)
  - Per-chunk Idle Stall Guard, SSE keepalive heartbeat, 100MB request body limit
  - Strict Fail-Closed `socks5h` / HTTP proxy egress pool + SSRF guard
  - Scrypt admin password auth, multi-API-key allowlists & rate limiting, automatic secret redaction in debug captures
  - Multi-period analytics dashboard, Prometheus `/metrics`, and Feishu/generic Webhook alerts

## Quick Start

Requires **Node.js 22+**.

```bash
npm install
npm run build:server
ADMIN_PASSWORD="change-me-strong-password" PORT=3065 npm start
```

Development mode (watches `src/` directly):

```bash
ADMIN_PASSWORD="dev-password" PORT=3065 npm run dev
```

Verify source/overlay/version parity and run the full 71-test smoke & regression suite:

```bash
npm run build:check
npm run test:smoke
```

Bump release version cleanly (`v1.3.0` → `v1.4.0` or patch `v1.3.1`):

```bash
npm run version:bump minor   # or: patch / 1.4.0
```

## Production Deployment

### PM2

```bash
# Edit deploy/ecosystem.config.cjs to set ADMIN_PASSWORD / GLOBAL_GATEWAY_KEY
pm2 start deploy/ecosystem.config.cjs
pm2 save
```

### systemd

```bash
sudo cp deploy/channel-proxy-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now channel-proxy-hub
```

### Docker

```bash
docker build -t channel-proxy-hub .
docker run -d --name channel-proxy-hub --restart unless-stopped \
  -p 3065:3065 -v "$(pwd)/data:/app/data" \
  -e ADMIN_PASSWORD="change-me-strong-password" \
  channel-proxy-hub
```

## Gateway Endpoints

- **Admin Console**: `http://<host>:3065/`
- **Global Smart Router**: `http://<host>:3065/v1`
- **Channel-Specific Endpoints**: `http://<host>:3065/<channelId>/v1`
- **Health Check**: `GET /health`
- **Prometheus Metrics**: `GET /metrics` (optional `METRICS_TOKEN`)
