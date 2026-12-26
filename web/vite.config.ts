import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';

export default defineConfig({
  plugins: [vue()],
  build: {
    outDir: path.resolve(__dirname, './.base-preview'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3070',
      '/v1': 'http://127.0.0.1:3070',
      '/health': 'http://127.0.0.1:3070',
    },
  },
});
