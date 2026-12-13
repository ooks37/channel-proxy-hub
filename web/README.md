# Web Console Source

- `src/`: Vue 3 + TypeScript + Vite console shell (`App.vue`, global views, channel pod views, tabs, API client, Aliyun captcha helper).
- `overlays/`: Standalone unminified Vue 3 runtime overlay modules loaded by `dist/web/assets/` for pro views, bespoke pod studios (23 channels), Activities Workbench v2, and the Credit-to-Token Ratio Calculator:
  - `cph-pro-views.js`
  - `cph-pod-studios.js`
  - `cph-activities-v2.js`
  - `cph-ratio-calc.js`

Build base Vite app:

```bash
npm install
npm run build
```

Note: `dist/web/` is checked into the repository so production servers can run without building the frontend on-box. When editing `overlays/*.js`, sync the updated file into `../dist/web/assets/` and keep cache-buster query versions aligned across `dist/web/index.html`, `dist/web/assets/index-BFEKiyvp.js`, and `dist/web/assets/cph-pro-views.js`.
