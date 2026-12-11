---
'@hirasso/esbuild-bundler': patch
---

`watch()`: on Linux, styles changed while loading are reloaded again (file times lag the system clock there)
