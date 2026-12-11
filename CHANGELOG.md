# @hirasso/esbuild-bundler

## 0.1.1

### Patch Changes

- 2af2dbb: `bundler` (dev mode): Ctrl+C runs the production build again instead of exiting 1. The build now runs in a fresh process, since Ctrl+C also kills esbuild's service
- 96f565f: `watch()`: on Linux, styles changed while loading are reloaded again (file times lag the system clock there)
- 54e4db1: `lanAccess()`: don't forward connection headers (`Connection`, `Keep-Alive`, …) between browser and site. `watch()`: a failed start stops the servers already running

## 0.1.0

### Minor Changes

- 9a580b7: Initial release
