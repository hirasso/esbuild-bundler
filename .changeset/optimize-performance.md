---
'@hirasso/esbuild-bundler': patch
---

Optimize performance: `refresh` watches only the glob bases and never descends into `node_modules`, `vendor`, `.git` or `outDir` (Linux/DDEV start 12s → 2s); `favicons()` generates in parallel with the first build
