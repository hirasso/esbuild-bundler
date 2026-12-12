---
'@hirasso/esbuild-bundler': patch
---

Breaking: config closer to Vite. `tailwind()` → `tailwindcss()`, `entries` → `input`. Also new: `({ command, mode })` in the config function, falsy and nested `plugins` (`[isProduction && favicons(…)]`), `import.meta.env.MODE`/`DEV`/`PROD` in bundled code, `.env.local`, `.env.[mode]` and `.env.[mode].local` next to `.env`
