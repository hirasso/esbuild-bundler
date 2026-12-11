---
'@hirasso/esbuild-bundler': patch
---

Config files must be `.ts` or `.mts` (default: `bundler.config.ts` or `bundler.config.mts`, also for `--config`). TypeScript syntax Node can't strip (enums, namespaces) gets an explanatory error
