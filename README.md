# Channel Proxy Hub

8 大反代渠道物理隔离 + `socks5h` 单账号全链路强绑代理 + 1:1 原生客户端深度伪装 + Linux 远程无桌面登录 + 全局智能路由（异名同模、快过期积分优先 FEFO、会话粘性、单号并发水位）。

## 快速启动（本地 / Linux 服务器）

```bash
npm install
npm --prefix web install
npm run build

# 启动服务（默认监听 0.0.0.0:3070）
PORT=3070 ADMIN_PASSWORD="your-strong-password" npm start
```

## Linux 生产部署

### 方式一：PM2
```bash
pm2 start deploy/ecosystem.config.cjs
pm2 save
```

### 方式二：systemd
```bash
sudo cp deploy/channel-proxy-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now channel-proxy-hub
```

### 方式三：Docker
```bash
npm run build
docker build -t channel-proxy-hub .
docker run -d --name channel-proxy-hub --restart unless-stopped \
  -p 3070:3070 -v $(pwd)/data:/app/data \
  -e ADMIN_PASSWORD="your-strong-password" \
  channel-proxy-hub
```

## 接口说明
- **管理控制台**: `http://<server-ip>:3070/`
- **全局智能路由统一入口**: `http://<server-ip>:3070/v1` (OpenAI Chat / Anthropic Messages / Images)
- **8 大专区独立反代入口**:
  - `http://<server-ip>:3070/workbuddy-cn/v1`
  - `http://<server-ip>:3070/workbuddy-intl/v1`
  - `http://<server-ip>:3070/zcode-cn/v1`
  - `http://<server-ip>:3070/zcode-intl/v1`
  - `http://<server-ip>:3070/raccoon/v1`
  - `http://<server-ip>:3070/trae/v1`
  - `http://<server-ip>:3070/modelscope-cn/v1`
  - `http://<server-ip>:3070/modelscope-intl/v1`
