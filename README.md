# browser-ephemeral-vm

Standalone browser sandbox prototype demonstrating deterministic fuel-metered WebAssembly execution inside a Dedicated Web Worker paired with binary snapshot checkpoints and millisecond rollback via Origin Private File System (OPFS).

Motivating essays:
- [wat-the-heck](https://aifoc.us/wat-the-heck/)
- [the-browser-is-the-sandbox](https://aifoc.us/the-browser-is-the-sandbox/)

Primary specifications:
- [`WebAssembly.Memory`](https://developer.mozilla.org/en-US/docs/WebAssembly/JavaScript_interface/Memory)
- [Origin Private File System (OPFS)](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)

## Architecture

1. **`public/lib/vm-snapshots.js` (`+ .d.ts`)**
   - `buildFuelWasmModule()`: generates a compact valid `.wasm` binary exporting a bounded 1-page `memory` (65,536 bytes), `run_steps(steps, fuel_limit, offset)`, and `mutate_cell(offset, val)`. Each iteration of `run_steps` decrements the fuel counter and executes `unreachable` when `fuel <= 0`, trapping deterministically with `WebAssembly.RuntimeError`.
   - `captureMemoryBytes()`, `computeMemoryDiff()`, `restoreMemoryBytes()`, `hashMemoryBytes()`, and `VM_PRESETS`.
2. **`public/vm-worker.js`**
   - Dedicated Web Worker that instantiates the `.wasm` kernel off the main thread, runs workloads, catches deterministic `WebAssembly.RuntimeError` traps without crashing the host tab, persists `vm-ckpt-*.bin` snapshots in OPFS (`FileSystemSyncAccessHandle` / `createWritable()`, with automatic in-Worker `Map` fallback if OPFS is restricted inside third-party iframes), and reports `memHash`, `elapsedMs`, and `persistenceMode` over `postMessage`.
3. **`src/worker.ts`**
   - Cloudflare Worker serving static assets via `env.ASSETS` (`run_worker_first: ["/", "/api/*"]`), emitting an explicit `Content-Security-Policy` header (`'wasm-unsafe-eval'`, `worker-src 'self' blob:`, `frame-ancestors` allowlist for `aifoc.us`), and exposing `GET /api/presets` and `GET /api/health`.
4. **`public/index.html`, `public/styles.css`, `public/app.js`**
   - Interactive workbench featuring a 3-card problem/goal/mechanism summary, inline SVG boundary diagram, guided `3 Things To Try` sequence, live 256-byte linear memory matrix, checkpoint manager, and dark Hex Diff & Wire Inspector (`<details name="wire" open>`). Built without `innerHTML`.

## Local Checks

```sh
npm install
npm run types
npm run check
```

`npm run check` runs TypeScript type checking (`tsc --noEmit`), Node unit tests (`node --test tests/*.test.mjs`), and `npx wrangler deploy --dry-run`.
