const path = require('node:path');
const rootDir = path.resolve(__dirname, '..');
const defaultAppName = path.basename(rootDir) === 'channel-proxy-hub' ? 'channel-proxy-hub' : 'zyapi';

module.exports = {
  apps: [
    {
      name: process.env.PM2_APP_NAME || defaultAppName,
      script: 'dist/index.js',
      cwd: rootDir,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '1G',
      kill_timeout: 12000,
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 3065,
        DB_PATH: process.env.DB_PATH || path.join(rootDir, 'data', 'hub.db'),
        // 公网 Linux 部署建议同时设置管理员密码与全局网关 Key（设置 ADMIN_PASSWORD 后默认强制校验 Key）：
        // ADMIN_PASSWORD: 'change-me-strong-password',
        // GLOBAL_GATEWAY_KEY: 'sk-global-change-me',
        // REQUIRE_CHANNEL_API_KEY: 'true',
        // METRICS_TOKEN: 'metrics-secret-token',
        // ALLOW_LOCAL_PROXY: 'false',
      },
    },
  ],
};
