---
'@hirasso/esbuild-bundler': patch
---

`bundler` (dev mode): Ctrl+C runs the production build again instead of exiting 1. The build now runs in a fresh process, since Ctrl+C also kills esbuild's service
