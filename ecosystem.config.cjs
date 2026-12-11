// PM2 config for channel-proxy-hub. kill_timeout (12s) > CLOSE_TIMEOUT_MS (10s) so graceful close finishes before SIGKILL.
module.exports = {
  "apps": [
    {
      "name": "channel-proxy-hub",
      "script": "dist/index.js",
      "cwd": "/opt/channel-proxy-hub",
      "exec_mode": "fork",
      "instances": 1,
      "autorestart": true,
      "max_memory_restart": 1073741824,
      "kill_timeout": 12000,
      "merge_logs": true,
      "out_file": "/root/.pm2/logs/channel-proxy-hub-out-3.log",
      "error_file": "/root/.pm2/logs/channel-proxy-hub-error-3.log",
      "env": {
        "NODE_ENV": "production",
        "HOST": "127.0.0.1",
        "PORT": "3065",
        "DB_PATH": "/opt/channel-proxy-hub/data/hub.db"
      }
    }
  ]
};
