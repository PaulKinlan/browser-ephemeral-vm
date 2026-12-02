import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  WASM_PAGE_SIZE,
  VM_PRESETS,
  buildFuelWasmModule,
  buildHostImportWasmModule,
  captureMemoryBytes,
  computeMemoryDiff,
  restoreMemoryBytes,
  hashMemoryBytes,
  formatMemoryHexWindow,
  describeWasmKernel,
} from "../public/lib/vm-snapshots.js";

describe("fuel-metered Wasm kernel and snapshot diff library", () => {
  it("buildFuelWasmModule() validates, compiles, and instantiates with expected exports", async () => {
    const wasmBytes = buildFuelWasmModule();
    assert.ok(wasmBytes instanceof Uint8Array);
    assert.ok(wasmBytes.byteLength > 32 && wasmBytes.byteLength < 512);
    assert.equal(WebAssembly.validate(wasmBytes), true);

    const { instance } = await WebAssembly.instantiate(wasmBytes);
    assert.ok(instance.exports.memory instanceof WebAssembly.Memory);
    assert.equal(instance.exports.memory.buffer.byteLength, WASM_PAGE_SIZE);
    assert.equal(typeof instance.exports.run_steps, "function");
    assert.equal(typeof instance.exports.mutate_cell, "function");

    const desc = describeWasmKernel(wasmBytes);
    assert.equal(desc.byteLength, wasmBytes.byteLength);
    assert.equal(desc.exports.length, 3);
  });

  it("run_steps(40, 100) succeeds, returns remaining fuel 60, and updates 40 bytes of memory", async () => {
    const wasmBytes = buildFuelWasmModule();
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    const memory = /** @type {WebAssembly.Memory} */ (instance.exports.memory);
    const runSteps = /** @type {(steps: number, fuel: number, offset?: number) => number} */ (
      instance.exports.run_steps
    );

    const before = captureMemoryBytes(memory);
    const remainingFuel = runSteps(40, 100);
    assert.equal(remainingFuel, 60);

    const after = captureMemoryBytes(memory);
    const diff = computeMemoryDiff(before, after);
    assert.equal(diff.totalBytes, WASM_PAGE_SIZE);
    assert.equal(diff.totalDelta, 40);
    assert.equal(diff.changes.length, 40);
    assert.equal(diff.changes[0].offset, 0);
    assert.equal(diff.changes[0].oldHex, "00");
    assert.notEqual(diff.changes[0].newHex, "00");
    assert.equal(diff.changes[39].offset, 39);
    assert.deepEqual(diff.ranges, [{ startOffset: 0, endOffset: 39, length: 40 }]);
  });

  it("run_steps(200, 20) traps deterministically via WebAssembly.RuntimeError", async () => {
    const wasmBytes = buildFuelWasmModule();
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    const memory = /** @type {WebAssembly.Memory} */ (instance.exports.memory);
    const runSteps = /** @type {(steps: number, fuel: number, offset?: number) => number} */ (
      instance.exports.run_steps
    );

    const before = captureMemoryBytes(memory);
    assert.throws(
      () => runSteps(200, 20),
      (err) => err instanceof WebAssembly.RuntimeError && /unreachable/i.test(err.message)
    );

    const afterTrap = captureMemoryBytes(memory);
    const diff = computeMemoryDiff(before, afterTrap);
    assert.equal(diff.totalDelta, 20);
    assert.deepEqual(diff.ranges, [{ startOffset: 0, endOffset: 19, length: 20 }]);
  });

  it("computeMemoryDiff and restoreMemoryBytes restore exact pre-trap bytes", async () => {
    const wasmBytes = buildFuelWasmModule();
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    const memory = /** @type {WebAssembly.Memory} */ (instance.exports.memory);
    const runSteps = /** @type {(steps: number, fuel: number, offset?: number) => number} */ (
      instance.exports.run_steps
    );
    const mutateCell = /** @type {(offset: number, val: number) => number} */ (
      instance.exports.mutate_cell
    );

    // Seed clean state at offset 256 via mutate_cell
    const text = "CLEAN_CHECKPOINT";
    for (let i = 0; i < text.length; i++) {
      mutateCell(256 + i, text.charCodeAt(i));
    }

    const cleanSnapshot = captureMemoryBytes(memory);
    const cleanHash = await hashMemoryBytes(cleanSnapshot);
    assert.equal(cleanHash.length, 64);

    // Run a workload that exhausts fuel after partially dirtying memory
    assert.throws(() => runSteps(500, 50, 0), WebAssembly.RuntimeError);

    const dirtySnapshot = captureMemoryBytes(memory);
    const dirtyDiff = computeMemoryDiff(cleanSnapshot, dirtySnapshot);
    assert.equal(dirtyDiff.totalDelta, 50);
    assert.notEqual(await hashMemoryBytes(dirtySnapshot), cleanHash);

    // Roll back to exact clean snapshot bytes
    const restoreInfo = restoreMemoryBytes(memory, cleanSnapshot);
    assert.equal(restoreInfo.restoredBytes, WASM_PAGE_SIZE);

    const restoredSnapshot = captureMemoryBytes(memory);
    const postRollbackDiff = computeMemoryDiff(cleanSnapshot, restoredSnapshot);
    assert.equal(postRollbackDiff.totalDelta, 0);
    assert.deepEqual(restoredSnapshot, cleanSnapshot);
    assert.equal(await hashMemoryBytes(restoredSnapshot), cleanHash);

    // Verify instance continues operating normally after trap + restore
    const remaining = runSteps(10, 50, 512);
    assert.equal(remaining, 40);
  });

  it("exposes VM_PRESETS and formats hex window deterministically", async () => {
    assert.equal(VM_PRESETS.length, 3);
    assert.deepEqual(
      VM_PRESETS.map((p) => p.id),
      ["counter-fill", "fuel-trap", "string-patch"]
    );

    const wasmBytes = buildFuelWasmModule();
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    const memory = /** @type {WebAssembly.Memory} */ (instance.exports.memory);
    const mutateCell = /** @type {(offset: number, val: number) => number} */ (
      instance.exports.mutate_cell
    );

    const patch = VM_PRESETS[2];
    const payload = patch.payloadText ?? "";
    for (let i = 0; i < payload.length; i++) {
      mutateCell(patch.offset + i, payload.charCodeAt(i));
    }

    const bytes = captureMemoryBytes(memory);
    const hexDump = formatMemoryHexWindow(bytes, patch.offset, 32);
    assert.ok(hexDump.includes("0100"));
    assert.ok(hexDump.includes("VM_STATE:PATCHED"));
  });

  it("buildHostImportWasmModule invokes env.host_tick before fuel check and traps on fuel exhaustion", async () => {
    const wasmBytes = buildHostImportWasmModule();
    assert.equal(WebAssembly.validate(wasmBytes), true);
    let tickCount = 0;
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        host_tick(iter) {
          tickCount += 1;
          return iter;
        },
      },
    });
    const runWithHost = /** @type {(steps: number, fuel: number) => number} */ (
      instance.exports.run_with_host
    );
    assert.equal(runWithHost(3, 10), 7);
    assert.equal(tickCount, 3);

    tickCount = 0;
    assert.throws(() => runWithHost(10, 2), WebAssembly.RuntimeError);
    // Called on iter 0 (fuel 2->1), iter 1 (fuel 1->0), and iter 2 before fuel<=0 traps -> 3 calls!
    assert.equal(tickCount, 3);
  });
});
