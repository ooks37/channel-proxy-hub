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
        HOST: '0.0.0.0',
        PORT: 3070,
        DB_PATH: './data/hub.db',
        // Set ADMIN_PASSWORD in production Linux servers to lock the web panel:
        // ADMIN_PASSWORD: 'change-me-strong-password',
      },
    },
  ],
};
