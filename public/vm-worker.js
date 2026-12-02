import {
  WASM_PAGE_SIZE,
  buildFuelWasmModule,
  buildHostImportWasmModule,
  captureMemoryBytes,
  compileGuestProgramToWasm,
  computeMemoryDiff,
  describeWasmKernel,
  formatMemoryHexWindow,
  hashMemoryBytes,
  restoreMemoryBytes,
} from "./lib/vm-snapshots.js";

/**
 * Dedicated Worker hosting the fuel-metered WebAssembly VM instance and
 * OPFS binary snapshot persistence (with automatic in-Worker Map fallback).
 */

const CHECKPOINT_PREFIX = "vm-ckpt-";
const CHECKPOINT_SUFFIX = ".bin";
const WINDOW_SIZE = 256;

let wasmBytes = null;
let kernelDesc = null;
let instance = null;
let memory = null;
let checkpointSeq = 1;
let serialQueue = Promise.resolve();

/**
 * Serializes all Worker RPC commands so rapid clicks never overlap
 * OPFS createSyncAccessHandle() locks.
 * @param {() => Promise<void>} task
 */
function runSerialized(task) {
  const next = serialQueue.then(task, task);
  serialQueue = next.catch(() => {});
  return next;
}

/** @type {Map<string, { filename: string, label: string, byteLength: number, memHash: string, createdAt: string, bytes: Uint8Array | null, backend: string }>} */
const memoryCheckpointMap = new Map();

let opfsState = {
  checked: false,
  mode: "uninitialized",
  rootDir: null,
  detail: "Not yet initialized.",
};

/**
 * Ensures the WebAssembly kernel is compiled and instantiated once inside the Worker.
 */
async function ensureVmInstance() {
  if (instance && memory) {
    return;
  }
  wasmBytes = buildFuelWasmModule();
  kernelDesc = describeWasmKernel(wasmBytes);
  const compiled = await WebAssembly.instantiate(wasmBytes);
  instance = compiled.instance;
  memory = /** @type {WebAssembly.Memory} */ (instance.exports.memory);
}

/**
 * Detects whether Origin Private File System (OPFS) is writable in this Worker context.
 * Falls back cleanly to an in-Worker Map when blocked inside restricted third-party iframes.
 */
async function ensurePersistenceBackend() {
  if (opfsState.checked) {
    return opfsState;
  }

  try {
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      opfsState = {
        checked: true,
        mode: "memory-map",
        rootDir: null,
        detail:
          "navigator.storage.getDirectory() is not exposed in this Worker; using in-Worker Map fallback.",
      };
      return opfsState;
    }

    const rootDir = await navigator.storage.getDirectory();
    const probeName = ".vm-opfs-probe.tmp";
    const probeHandle = await rootDir.getFileHandle(probeName, { create: true });

    if (typeof probeHandle.createSyncAccessHandle === "function") {
      const syncHandle = await probeHandle.createSyncAccessHandle();
      try {
        syncHandle.truncate(0);
        syncHandle.flush();
      } finally {
        syncHandle.close();
      }
      await rootDir.removeEntry(probeName).catch(() => {});
      opfsState = {
        checked: true,
        mode: "opfs-sync",
        rootDir,
        detail: "OPFS active via FileSystemSyncAccessHandle (Dedicated Worker fast path).",
      };
      return opfsState;
    }

    if (typeof probeHandle.createWritable === "function") {
      const writable = await probeHandle.createWritable();
      await writable.close();
      await rootDir.removeEntry(probeName).catch(() => {});
      opfsState = {
        checked: true,
        mode: "opfs-writable",
        rootDir,
        detail: "OPFS active via FileSystemWritableFileStream.",
      };
      return opfsState;
    }

    await rootDir.removeEntry(probeName).catch(() => {});
    opfsState = {
      checked: true,
      mode: "memory-map",
      rootDir: null,
      detail:
        "OPFS directory returned without SyncAccessHandle or WritableStream; using in-Worker Map fallback.",
    };
    return opfsState;
  } catch (err) {
    const name = err instanceof Error ? err.name : "Error";
    const msg = err instanceof Error ? err.message : String(err);
    opfsState = {
      checked: true,
      mode: "memory-map",
      rootDir: null,
      detail: `OPFS blocked (${name}: ${msg}); using in-Worker Map fallback.`,
    };
    return opfsState;
  }
}

/**
 * Reads raw snapshot bytes from OPFS or fallback Map.
 * @param {string} filename
 * @returns {Promise<{ bytes: Uint8Array, backend: string } | null>}
 */
async function readSnapshotBinary(filename) {
  const cached = memoryCheckpointMap.get(filename);
  const backend = await ensurePersistenceBackend();

  if (backend.rootDir) {
    try {
      const handle = await backend.rootDir.getFileHandle(filename, { create: false });
      if (backend.mode === "opfs-sync" && typeof handle.createSyncAccessHandle === "function") {
        const access = await handle.createSyncAccessHandle();
        try {
          const size = access.getSize();
          const out = new Uint8Array(size);
          access.read(out, { at: 0 });
          return { bytes: out, backend: "opfs-sync" };
        } finally {
          access.close();
        }
      }
      const file = await handle.getFile();
      const buf = await file.arrayBuffer();
      return { bytes: new Uint8Array(buf), backend: backend.mode };
    } catch {
      if (cached && cached.bytes) {
        return { bytes: cached.bytes.slice(), backend: "memory-map" };
      }
      return null;
    }
  }

  return cached && cached.bytes ? { bytes: cached.bytes.slice(), backend: "memory-map" } : null;
}

/**
 * Persists a binary memory snapshot under `vm-ckpt-*.bin` in OPFS or Map fallback.
 * @param {string} filename
 * @param {string} label
 * @param {Uint8Array} bytes
 * @param {string} memHash
 */
async function writeSnapshotBinary(filename, label, bytes, memHash) {
  const backend = await ensurePersistenceBackend();
  let actualBackend = backend.mode;

  if (backend.rootDir) {
    try {
      const handle = await backend.rootDir.getFileHandle(filename, { create: true });
      if (backend.mode === "opfs-sync" && typeof handle.createSyncAccessHandle === "function") {
        const access = await handle.createSyncAccessHandle();
        try {
          access.truncate(0);
          access.write(bytes, { at: 0 });
          access.flush();
          actualBackend = "opfs-sync";
        } finally {
          access.close();
        }
      } else if (typeof handle.createWritable === "function") {
        const writable = await handle.createWritable();
        await writable.write(bytes);
        await writable.close();
        actualBackend = "opfs-writable";
      } else {
        actualBackend = "memory-map";
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : "Error";
      const msg = err instanceof Error ? err.message : String(err);
      opfsState = {
        checked: true,
        mode: "memory-map",
        rootDir: null,
        detail: `OPFS write failed (${name}: ${msg}); switched to in-Worker Map fallback.`,
      };
      actualBackend = "memory-map";
    }
  }

  const record = {
    filename,
    label,
    byteLength: bytes.byteLength,
    memHash,
    createdAt: new Date().toISOString(),
    bytes: actualBackend === "memory-map" ? bytes.slice() : null,
    backend: actualBackend,
  };
  memoryCheckpointMap.set(filename, record);
  return record;
}

/**
 * Discovers previously persisted `vm-ckpt-*.bin` snapshots from OPFS if available.
 */
async function hydrateCheckpointsFromOpfs() {
  const backend = await ensurePersistenceBackend();
  if (!backend.rootDir) {
    return;
  }

  try {
    for await (const [name, handle] of backend.rootDir.entries()) {
      if (
        handle.kind !== "file" ||
        !name.startsWith(CHECKPOINT_PREFIX) ||
        !name.endsWith(CHECKPOINT_SUFFIX)
      ) {
        continue;
      }
      if (memoryCheckpointMap.has(name)) {
        continue;
      }
      const loaded = await readSnapshotBinary(name);
      if (!loaded) continue;
      const memHash = await hashMemoryBytes(loaded.bytes);
      let createdAt = new Date().toISOString();
      if (typeof handle.getFile === "function") {
        try {
          const f = await handle.getFile();
          if (typeof f.lastModified === "number" && f.lastModified > 0) {
            createdAt = new Date(f.lastModified).toISOString();
          }
        } catch {}
      }
      const match = /^vm-ckpt-(\d+)-/.exec(name);
      if (match) {
        const seqNum = Number.parseInt(match[1], 10);
        if (Number.isFinite(seqNum) && seqNum >= checkpointSeq) {
          checkpointSeq = seqNum + 1;
        }
      }
      memoryCheckpointMap.set(name, {
        filename: name,
        label: name.replace(/^vm-ckpt-\d+-/, "").replace(/\.bin$/, "").replaceAll("-", " "),
        byteLength: loaded.bytes.byteLength,
        memHash,
        createdAt,
        bytes: loaded.backend === "memory-map" ? loaded.bytes : null,
        backend: loaded.backend,
      });
    }
  } catch {
    // Directory iteration is optional; ignore if unsupported in restricted sandbox.
  }
}

/**
 * Summarizes stored checkpoints without transferring full 64 KiB buffers on every status update.
 */
function listCheckpointSummaries() {
  return Array.from(memoryCheckpointMap.values())
    .map((item) => ({
      filename: item.filename,
      label: item.label,
      byteLength: item.byteLength,
      memHash: item.memHash,
      createdAt: item.createdAt,
      backend: item.backend,
    }))
    .reverse();
}

/**
 * Sanitizes checkpoint tag into safe filename characters.
 * @param {string} tag
 */
function sanitizeTag(tag) {
  const cleaned = String(tag || "snapshot")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return cleaned || "snapshot";
}

/**
 * Builds common inspection payload for the current VM memory.
 * @param {Uint8Array} currentBytes
 * @param {number} windowStart
 * @param {string | null} checkpointFilename
 */
async function buildInspectionState(currentBytes, windowStart, checkpointFilename) {
  const safeStart = Math.max(
    0,
    Math.min(WASM_PAGE_SIZE - WINDOW_SIZE, Math.floor((Number(windowStart) || 0) / 16) * 16)
  );
  let diffFromCheckpoint = null;
  if (checkpointFilename && memoryCheckpointMap.has(checkpointFilename)) {
    const ckpt = memoryCheckpointMap.get(checkpointFilename);
    let baseBytes = ckpt?.bytes ?? null;
    if (!baseBytes && ckpt) {
      const loaded = await readSnapshotBinary(checkpointFilename);
      baseBytes = loaded?.bytes ?? null;
    }
    if (baseBytes) {
      diffFromCheckpoint = computeMemoryDiff(baseBytes, currentBytes);
    }
  }
  return {
    windowStart: safeStart,
    windowBytes: Array.from(currentBytes.slice(safeStart, safeStart + WINDOW_SIZE)),
    windowHex: formatMemoryHexWindow(currentBytes, safeStart, WINDOW_SIZE),
    diffFromCheckpoint,
  };
}

/**
 * Benchmarks multi-MB WebAssembly.Memory allocation and OPFS checkpoint/restore latency
 * (full linear memory dump vs. single 64 KiB dirty page write).
 * @param {number[]} sizesMb
 */
async function runScalingBenchmark(sizesMb) {
  const backend = await ensurePersistenceBackend();
  const validSizes = (Array.isArray(sizesMb) && sizesMb.length > 0 ? sizesMb : [1, 8, 32])
    .map((n) => Math.max(1, Math.min(64, Math.floor(Number(n) || 1))));
  const rows = [];

  for (const sizeMb of validSizes) {
    const pages = sizeMb * 16; // 16 x 64 KiB = 1 MiB
    const byteLength = pages * WASM_PAGE_SIZE;
    const tAlloc0 = performance.now();
    const benchMem = new WebAssembly.Memory({ initial: pages, maximum: pages });
    const view = new Uint8Array(benchMem.buffer);
    // Touch one byte per page to commit physical backing pages
    for (let off = 0; off < byteLength; off += WASM_PAGE_SIZE) {
      view[off] = (off >>> 16) & 0xff;
    }
    const allocMs = Number((performance.now() - tAlloc0).toFixed(3));

    const dirtyPage = view.subarray(0, WASM_PAGE_SIZE);
    const benchFile = `.vm-bench-${sizeMb}mb.bin`;
    let fullWriteMs = 0;
    let fullReadMs = 0;
    let dirtyPageWriteMs = 0;
    let storeMode = backend.mode;

    if (backend.rootDir) {
      try {
        const handle = await backend.rootDir.getFileHandle(benchFile, { create: true });
        if (backend.mode === "opfs-sync" && typeof handle.createSyncAccessHandle === "function") {
          const access = await handle.createSyncAccessHandle();
          try {
            const tw0 = performance.now();
            access.truncate(0);
            access.write(view, { at: 0 });
            access.flush();
            fullWriteMs = Number((performance.now() - tw0).toFixed(3));

            const tr0 = performance.now();
            const readBuf = new Uint8Array(byteLength);
            access.read(readBuf, { at: 0 });
            view.set(readBuf, 0);
            fullReadMs = Number((performance.now() - tr0).toFixed(3));

            const td0 = performance.now();
            access.write(dirtyPage, { at: 0 });
            access.flush();
            dirtyPageWriteMs = Number((performance.now() - td0).toFixed(3));
            storeMode = "opfs-sync";
          } finally {
            access.close();
          }
        } else if (typeof handle.createWritable === "function") {
          const tw0 = performance.now();
          const w = await handle.createWritable();
          await w.write(view);
          await w.close();
          fullWriteMs = Number((performance.now() - tw0).toFixed(3));

          const tr0 = performance.now();
          const file = await handle.getFile();
          view.set(new Uint8Array(await file.arrayBuffer()), 0);
          fullReadMs = Number((performance.now() - tr0).toFixed(3));

          const td0 = performance.now();
          const wDirty = await handle.createWritable({ keepExistingData: true });
          await wDirty.write({ type: "write", position: 0, data: dirtyPage });
          await wDirty.close();
          dirtyPageWriteMs = Number((performance.now() - td0).toFixed(3));
          storeMode = "opfs-writable";
        }
        await backend.rootDir.removeEntry(benchFile).catch(() => {});
      } catch {
        storeMode = "memory-map";
      }
    }

    if (storeMode === "memory-map") {
      const tw0 = performance.now();
      const copy = view.slice();
      fullWriteMs = Number((performance.now() - tw0).toFixed(3));

      const tr0 = performance.now();
      view.set(copy, 0);
      fullReadMs = Number((performance.now() - tr0).toFixed(3));

      const td0 = performance.now();
      copy.set(dirtyPage, 0);
      dirtyPageWriteMs = Number((performance.now() - td0).toFixed(3));
    }

    const throughputMbPerSec =
      fullWriteMs > 0 ? Number((sizeMb / (fullWriteMs / 1000)).toFixed(1)) : 0;

    rows.push({
      sizeMb,
      pages,
      byteLength,
      storeMode,
      allocMs,
      fullWriteMs,
      fullReadMs,
      dirtyPageWriteMs,
      throughputMbPerSec,
    });
  }

  return rows;
}

/**
 * Executes a real WebAssembly module importing `env.host_tick(i32)` to demonstrate
 * how synchronous host-import stalls block the Worker thread prior to fuel traps.
 * @param {{ steps?: number, fuelLimit?: number, stallMs?: number, infiniteStall?: boolean }} opts
 */
async function executeHostImportProbe(opts) {
  const steps = Math.max(1, Math.min(1000, Number(opts.steps ?? 20)));
  const fuelLimit = Math.max(1, Math.min(1000, Number(opts.fuelLimit ?? 5)));
  const stallMs = Math.max(0, Math.min(2000, Number(opts.stallMs ?? 120)));
  const infiniteStall = Boolean(opts.infiniteStall);
  const hostWasmBytes = buildHostImportWasmModule();

  let hostCalls = 0;
  let totalHostStallMs = 0;
  const imports = {
    env: {
      host_tick(/** @type {number} */ iter) {
        hostCalls += 1;
        if (infiniteStall && iter === 0) {
          // Intentional uninterruptible host-import spin loop; only Worker.terminate() can preempt this.
          const spinStart = performance.now();
          while (performance.now() - spinStart < 60000) {
            // busy wait until terminated by host watchdog
          }
        } else if (stallMs > 0 && iter === 0) {
          const s0 = performance.now();
          while (performance.now() - s0 < stallMs) {
            // synchronous blocking host import stall
          }
          totalHostStallMs += performance.now() - s0;
        }
        return iter;
      },
    },
  };

  const t0 = performance.now();
  const compiled = await WebAssembly.instantiate(hostWasmBytes, imports);
  const runWithHost = /** @type {(steps: number, fuel: number) => number} */ (
    compiled.instance.exports.run_with_host
  );

  let trapped = false;
  let errorName = null;
  let errorMessage = null;
  let remainingFuel = fuelLimit;

  try {
    remainingFuel = runWithHost(steps, fuelLimit);
  } catch (err) {
    trapped = err instanceof WebAssembly.RuntimeError;
    errorName = err instanceof Error ? err.name : "Error";
    errorMessage = err instanceof Error ? err.message : String(err);
    remainingFuel = 0;
  }

  const elapsedMs = Number((performance.now() - t0).toFixed(3));
  return {
    wasmBytes: hostWasmBytes.byteLength,
    steps,
    fuelLimit,
    requestedStallMs: stallMs,
    observedHostStallMs: Number(totalHostStallMs.toFixed(2)),
    hostCalls,
    trapped,
    errorName,
    errorMessage,
    remainingFuel,
    elapsedMs,
  };
}

/**
 * Handles structured messages from the host page inside a serialized command queue.
 * @param {MessageEvent} event
 */
async function handleWorkerMessage(event) {
  const payload = event.data ?? {};
  const { requestId, action } = payload;
  const windowStart = Number(payload.windowStart ?? 0);
  const checkpointFilename = payload.checkpointFilename ?? null;

  try {
    await ensureVmInstance();
    const t0 = performance.now();

    if (action === "init") {
      await ensurePersistenceBackend();
      await hydrateCheckpointsFromOpfs();
      const currentBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(currentBytes);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const inspection = await buildInspectionState(currentBytes, windowStart, checkpointFilename);

      self.postMessage({
        requestId,
        action,
        ok: true,
        kernelDesc,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        memHash,
        elapsedMs,
        checkpoints: listCheckpointSummaries(),
        ...inspection,
      });
      return;
    }

    if (action === "saveCheckpoint") {
      const label = String(payload.label || "Clean Snapshot");
      const tag = sanitizeTag(payload.tag || label);
      const filename = `${CHECKPOINT_PREFIX}${String(checkpointSeq++).padStart(3, "0")}-${tag}${CHECKPOINT_SUFFIX}`;
      const currentBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(currentBytes);
      const saved = await writeSnapshotBinary(filename, label, currentBytes, memHash);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const inspection = await buildInspectionState(currentBytes, windowStart, saved.filename);

      self.postMessage({
        requestId,
        action,
        ok: true,
        checkpoint: {
          filename: saved.filename,
          label: saved.label,
          byteLength: saved.byteLength,
          memHash: saved.memHash,
          createdAt: saved.createdAt,
          backend: saved.backend,
        },
        checkpoints: listCheckpointSummaries(),
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        memHash,
        elapsedMs,
        ...inspection,
      });
      return;
    }

    if (action === "runWorkload") {
      const kind = payload.kind === "patch_bytes" ? "patch_bytes" : "run_steps";
      const steps = Math.max(0, Math.min(1000000, Number.parseInt(payload.steps ?? 0, 10) || 0));
      const fuelLimit = Math.max(
        0,
        Math.min(1000000, Number.parseInt(payload.fuelLimit ?? 0, 10) || 0)
      );
      const offset = Math.max(
        0,
        Math.min(WASM_PAGE_SIZE - 1, Number.parseInt(payload.offset ?? 0, 10) || 0)
      );
      const payloadText = String(payload.payloadText ?? "");

      const beforeBytes = captureMemoryBytes(memory);
      const runStepsFn = /** @type {(steps: number, fuel: number, offset: number) => number} */ (
        instance.exports.run_steps
      );
      const mutateCellFn = /** @type {(offset: number, val: number) => number} */ (
        instance.exports.mutate_cell
      );

      let remainingFuel = fuelLimit;
      let trapped = false;
      let errorName = null;
      let errorMessage = null;

      try {
        if (kind === "patch_bytes") {
          const encoded = new TextEncoder().encode(payloadText);
          let fuel = fuelLimit;
          for (let i = 0; i < encoded.length; i++) {
            if (fuel <= 0) {
              // Trigger the exact deterministic Wasm unreachable trap when fuel hits 0
              runStepsFn(1, 0, offset + i);
            }
            fuel -= 1;
            mutateCellFn(offset + i, encoded[i]);
          }
          remainingFuel = fuel;
        } else {
          remainingFuel = runStepsFn(steps, fuelLimit, offset);
        }
      } catch (err) {
        trapped = err instanceof WebAssembly.RuntimeError;
        errorName = err instanceof Error ? err.name : "Error";
        errorMessage = err instanceof Error ? err.message : String(err);
        remainingFuel = 0;
      }

      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const afterBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(afterBytes);
      const diff = computeMemoryDiff(beforeBytes, afterBytes);
      const inspection = await buildInspectionState(afterBytes, windowStart, checkpointFilename);

      self.postMessage({
        requestId,
        action,
        ok: !errorName,
        trapped,
        errorName,
        errorMessage,
        kind,
        steps,
        fuelLimit,
        offset,
        remainingFuel,
        elapsedMs,
        memHash,
        diff,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        checkpoints: listCheckpointSummaries(),
        ...inspection,
      });
      return;
    }

    if (action === "restoreCheckpoint") {
      const filename = String(payload.filename || "");
      const loaded = await readSnapshotBinary(filename);
      if (!loaded) {
        self.postMessage({
          requestId,
          action,
          ok: false,
          errorName: "NotFoundError",
          errorMessage: `Snapshot ${filename} not found in OPFS or Map fallback.`,
          persistenceMode: opfsState.mode,
          persistenceDetail: opfsState.detail,
        });
        return;
      }

      const beforeBytes = captureMemoryBytes(memory);
      const restoreInfo = restoreMemoryBytes(memory, loaded.bytes);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const afterBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(afterBytes);
      const diff = computeMemoryDiff(beforeBytes, afterBytes);
      const inspection = await buildInspectionState(afterBytes, windowStart, filename);

      self.postMessage({
        requestId,
        action,
        ok: true,
        restored: true,
        filename,
        restoredBackend: loaded.backend,
        restoredBytes: restoreInfo.restoredBytes,
        elapsedMs,
        memHash,
        diff,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        checkpoints: listCheckpointSummaries(),
        ...inspection,
      });
      return;
    }

    if (action === "deleteCheckpoint") {
      const filename = String(payload.filename || "");
      memoryCheckpointMap.delete(filename);
      const backend = await ensurePersistenceBackend();
      if (backend.rootDir && filename) {
        await backend.rootDir.removeEntry(filename).catch(() => {});
      }
      const currentBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(currentBytes);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const inspection = await buildInspectionState(currentBytes, windowStart, null);

      self.postMessage({
        requestId,
        action,
        ok: true,
        deletedFilename: filename,
        checkpoints: listCheckpointSummaries(),
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        memHash,
        elapsedMs,
        ...inspection,
      });
      return;
    }

    if (action === "inspectMemory") {
      const currentBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(currentBytes);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const inspection = await buildInspectionState(currentBytes, windowStart, checkpointFilename);

      self.postMessage({
        requestId,
        action,
        ok: true,
        memHash,
        elapsedMs,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        checkpoints: listCheckpointSummaries(),
        ...inspection,
      });
      return;
    }

    if (action === "benchmarkScaling") {
      const rows = await runScalingBenchmark(payload.sizesMb ?? [1, 8, 32]);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      self.postMessage({
        requestId,
        action,
        ok: true,
        rows,
        elapsedMs,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
      });
      return;
    }

    if (action === "runGuestProgram") {
      const programText = String(payload.programText || "");
      const fuelLimit = Math.max(0, Math.min(250000, Math.floor(Number(payload.fuelLimit) || 0)));
      const beforeBytes = captureMemoryBytes(memory);

      let compiled;
      try {
        compiled = compileGuestProgramToWasm(programText);
      } catch (compileErr) {
        self.postMessage({
          requestId,
          action,
          ok: false,
          errorName: "GuestCompileError",
          errorMessage: compileErr instanceof Error ? compileErr.message : String(compileErr),
          persistenceMode: opfsState.mode,
          persistenceDetail: opfsState.detail,
        });
        return;
      }

      const tCompileEnd = performance.now();
      const guestInst = await WebAssembly.instantiate(compiled.wasmBytes, {
        env: { memory },
      });
      const mainFn = /** @type {(fuel: number) => number} */ (guestInst.instance.exports.main);

      let trapped = false;
      let errorName = null;
      let errorMessage = null;
      let remainingFuel = 0;

      try {
        remainingFuel = mainFn(fuelLimit);
      } catch (err) {
        trapped = true;
        errorName = err instanceof Error ? err.name : "Error";
        errorMessage = err instanceof Error ? err.message : String(err);
        remainingFuel = 0;
      }

      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const compileMs = Number((tCompileEnd - t0).toFixed(3));
      const afterBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(afterBytes);
      const diff = computeMemoryDiff(beforeBytes, afterBytes);
      const inspection = await buildInspectionState(afterBytes, windowStart, checkpointFilename);

      self.postMessage({
        requestId,
        action,
        ok: true,
        trapped,
        errorName,
        errorMessage,
        fuelLimit,
        remainingFuel,
        fuelConsumed: Math.max(0, fuelLimit - remainingFuel),
        compiledByteLength: compiled.byteLength,
        opCount: compiled.opCount,
        estimatedFuelCost: compiled.estimatedFuelCost,
        watPreview: compiled.watPreview,
        compileMs,
        elapsedMs,
        memHash,
        diff,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        checkpoints: listCheckpointSummaries(),
        ...inspection,
      });
      return;
    }

    if (action === "runHostImportProbe") {
      const probe = await executeHostImportProbe({
        steps: payload.steps,
        fuelLimit: payload.fuelLimit,
        stallMs: payload.stallMs,
        infiniteStall: payload.infiniteStall,
      });
      self.postMessage({
        requestId,
        action,
        ok: true,
        probe,
        elapsedMs: probe.elapsedMs,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
      });
      return;
    }

    if (action === "resetVm") {
      const beforeBytes = captureMemoryBytes(memory);
      new Uint8Array(memory.buffer).fill(0);
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const afterBytes = captureMemoryBytes(memory);
      const memHash = await hashMemoryBytes(afterBytes);
      const diff = computeMemoryDiff(beforeBytes, afterBytes);
      const inspection = await buildInspectionState(afterBytes, windowStart, checkpointFilename);

      self.postMessage({
        requestId,
        action,
        ok: true,
        reset: true,
        elapsedMs,
        memHash,
        diff,
        persistenceMode: opfsState.mode,
        persistenceDetail: opfsState.detail,
        checkpoints: listCheckpointSummaries(),
        ...inspection,
      });
      return;
    }

    self.postMessage({
      requestId,
      action,
      ok: false,
      errorName: "UnsupportedAction",
      errorMessage: `Unknown worker action: ${String(action)}`,
    });
  } catch (err) {
    self.postMessage({
      requestId,
      action,
      ok: false,
      errorName: err instanceof Error ? err.name : "WorkerError",
      errorMessage: err instanceof Error ? err.message : String(err),
      persistenceMode: opfsState.mode,
      persistenceDetail: opfsState.detail,
    });
  }
}

self.onmessage = (event) => {
  void runSerialized(() => handleWorkerMessage(event));
};
