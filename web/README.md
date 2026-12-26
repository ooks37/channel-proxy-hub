# Console build

`npm run build:web` (repository root) or `npm run build` (here) assembles the release console without installing Vite. Run it in a build workspace, not on a live server. It validates module syntax and versioned references before replacing `dist/web`. Unknown output files halt the replacement. `npm run build:check` compares a fresh assembly with the tracked output without replacing it.

- `release/` is the customized legacy shell (HTML template and precompiled JS/CSS). The version placeholder is filled from the root package. This is **not** a source rebuild of the shell.
- `overlays/` contains the runtime modules, including the login gate. `public/` contains static assets. Edit these inputs, then assemble and test. Use the repository version bump script before releasing changed assets.
- `src/` and `index.html` are the older Vue base. For preview only, run `npm ci --include=dev` and `npm run build:base` here. Its output goes to `.base-preview/`, never to `dist/web`.
