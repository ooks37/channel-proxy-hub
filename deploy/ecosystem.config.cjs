module.exports = {
  apps: [
    {
      name: 'channel-proxy-hub',
      script: 'dist/index.js',
      cwd: __dirname + '/..',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 3065,
        DB_PATH: '/opt/channel-proxy-hub/data/hub.db',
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
