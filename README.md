# Channel Proxy Hub

13-Channel Physically Isolated Node.js Reverse Proxy Hub with `socks5h` per-account egress binding, 1:1 native client disguise, remote browser/OAuth login, global smart routing (FEFO credit priority, sticky sessions, concurrency limiter), bidirectional OpenAI / Anthropic / Responses protocol translation (including **Codex Remote Compaction v2**), Prometheus metrics, and Webhook alerts.

## Features

- **13 Isolated Channel Pods**:
  - `workbuddy-cn` / `workbuddy-intl`
  - `zcode-cn` / `zcode-intl`
  - `autoclaw-cn` / `autoclaw-intl`
  - `qoder-cn` / `qoder-intl` (PKCE OAuth + PAT auto-refresh)
  - `raccoon`
  - `trae`
  - `modelscope-cn` / `modelscope-intl` (including async image generation/edits)
  - `custom-api` (OpenAI Chat / Anthropic Messages / OpenAI Responses multi-key pool, wildcard model mapping, balance probe)
- **Full Protocol Compatibility (`/v1/*` & `/:channelId/v1/*`)**:
  - OpenAI Chat Completions (`/v1/chat/completions`)
  - Anthropic Messages (`/v1/messages`, `/v1/messages/count_tokens`)
  - OpenAI Responses API (`/v1/responses`) with **Codex Remote Compaction v2** (`compaction_trigger` → single `type: "compaction"` output item + cross-turn replay capsule decoding)
  - OpenAI Images (`/v1/images/generations`, `/v1/images/edits`)
- **Reliability & Security**:
  - First-Chunk Gate (transparent upstream failover before HTTP 200 SSE commit)
  - Per-chunk Idle Stall Guard & SSE keepalive heartbeat
  - Strict Fail-Closed `socks5h` / HTTP proxy egress pool + SSRF guard
  - Scrypt admin password auth, multi-API-key allowlists & rate limiting, automatic secret redaction in debug captures
  - Multi-period analytics dashboard (today / yesterday / week / month / 12-month rollups), Prometheus `/metrics`, and Feishu/generic Webhook alerts

## Quick Start

Requires **Node.js 22+**.

```bash
npm install
ADMIN_PASSWORD="change-me-strong-password" PORT=3065 npm start
```

Run the built-in smoke & regression test suite:

```bash
npm run test:smoke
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
