import { describe, it } from "node:test";
import assert from "node:assert/strict";

function createFakeOpfsStorage() {
  const files = new Map();
  const lockedFiles = new Set();
  const rootDir = {
    async getFileHandle(name, opts = {}) {
      if (!files.has(name)) {
        if (!opts.create) {
          throw new DOMException(`File ${name} not found`, "NotFoundError");
        }
        files.set(name, new Uint8Array(0));
      }
      return {
        kind: "file",
        name,
        async createSyncAccessHandle() {
          if (lockedFiles.has(name)) {
            throw new DOMException(`Concurrent SyncAccessHandle lock on ${name}`, "NoModificationAllowedError");
          }
          lockedFiles.add(name);
          let closed = false;
          return {
            getSize() {
              return files.get(name)?.byteLength ?? 0;
            },
            truncate(newSize) {
              if (closed) throw new Error("closed");
              const prev = files.get(name) ?? new Uint8Array(0);
              const next = new Uint8Array(newSize);
              next.set(prev.subarray(0, newSize));
              files.set(name, next);
            },
            write(buf, { at = 0 } = {}) {
              if (closed) throw new Error("closed");
              const prev = files.get(name) ?? new Uint8Array(0);
              const needed = at + buf.byteLength;
              const next = new Uint8Array(Math.max(prev.byteLength, needed));
              next.set(prev);
              next.set(buf, at);
              files.set(name, next);
              return buf.byteLength;
            },
            read(out, { at = 0 } = {}) {
              if (closed) throw new Error("closed");
              const src = files.get(name) ?? new Uint8Array(0);
              const slice = src.subarray(at, at + out.byteLength);
              out.set(slice);
              return slice.byteLength;
            },
            flush() {},
            close() {
              closed = true;
              lockedFiles.delete(name);
            },
          };
        },
      };
    },
    async removeEntry(name) {
      files.delete(name);
    },
    async *entries() {
      for (const [name] of files.entries()) {
        yield [name, await rootDir.getFileHandle(name, { create: false })];
      }
    },
  };
  return { files, rootDir };
}

async function runWorkerMessage(workerSelf, message) {
  return new Promise((resolve) => {
    workerSelf.postMessage = (msg) => resolve(msg);
    workerSelf.onmessage({ data: message });
  });
}

describe("Dedicated VM Worker lifecycle, traps, and OPFS rollback", () => {
  it("runs OPFS checkpoint, deterministic fuel trap, and millisecond rollback", async () => {
    const fakeOpfs = createFakeOpfsStorage();
    const fakeSelf = { postMessage() {}, onmessage: null };
    const prevSelf = globalThis.self;
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    globalThis.self = /** @type {any} */ (fakeSelf);
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        storage: {
          async getDirectory() {
            return fakeOpfs.rootDir;
          },
        },
      },
    });

    try {
      await import(`../public/vm-worker.js?case=opfs-${Date.now()}`);

      const initRes = await runWorkerMessage(fakeSelf, { requestId: 1, action: "init" });
      assert.equal(initRes.ok, true);
      assert.equal(initRes.persistenceMode, "opfs-sync");

      const saveRes = await runWorkerMessage(fakeSelf, {
        requestId: 2,
        action: "saveCheckpoint",
        label: "Clean Baseline",
        tag: "clean",
      });
      assert.equal(saveRes.ok, true);
      const ckptFilename = saveRes.checkpoint.filename;
      assert.ok(ckptFilename.startsWith("vm-ckpt-"));
      assert.ok(fakeOpfs.files.has(ckptFilename));

      const cleanHash = saveRes.memHash;

      // Run 200 steps with fuel 5000 -> succeeds
      const okRun = await runWorkerMessage(fakeSelf, {
        requestId: 3,
        action: "runWorkload",
        kind: "run_steps",
        steps: 200,
        fuelLimit: 5000,
        offset: 0,
        checkpointFilename: ckptFilename,
      });
      assert.equal(okRun.ok, true);
      assert.equal(okRun.trapped, false);
      assert.equal(okRun.remainingFuel, 4800);
      assert.equal(okRun.diff.totalDelta, 200);

      // Save pre-trap checkpoint, then trigger deterministic fuel trap (500 steps, fuel 50)
      const preTrapSave = await runWorkerMessage(fakeSelf, {
        requestId: 4,
        action: "saveCheckpoint",
        label: "Pre-Trap",
        tag: "pre-trap",
      });
      const preTrapFilename = preTrapSave.checkpoint.filename;
      const preTrapHash = preTrapSave.memHash;

      const trapRun = await runWorkerMessage(fakeSelf, {
        requestId: 5,
        action: "runWorkload",
        kind: "run_steps",
        steps: 500,
        fuelLimit: 50,
        offset: 0,
        checkpointFilename: preTrapFilename,
      });
      assert.equal(trapRun.ok, false);
      assert.equal(trapRun.trapped, true);
      assert.equal(trapRun.errorName, "RuntimeError");
      assert.equal(trapRun.diff.totalDelta, 50);
      assert.notEqual(trapRun.memHash, preTrapHash);

      // Rollback from OPFS restores exact pre-trap bytes
      const rollback = await runWorkerMessage(fakeSelf, {
        requestId: 6,
        action: "restoreCheckpoint",
        filename: preTrapFilename,
      });
      assert.equal(rollback.ok, true);
      assert.equal(rollback.restored, true);
      assert.equal(rollback.memHash, preTrapHash);
      assert.equal(rollback.diffFromCheckpoint.totalDelta, 0);

      // Also verify restoring first clean baseline gives original cleanHash
      const rollbackClean = await runWorkerMessage(fakeSelf, {
        requestId: 7,
        action: "restoreCheckpoint",
        filename: ckptFilename,
      });
      assert.equal(rollbackClean.memHash, cleanHash);

      // Concurrent rapid commands must serialize without OPFS lock errors or memory-map downgrade
      const responses = [];
      await new Promise((resolve) => {
        fakeSelf.postMessage = (msg) => {
          responses.push(msg);
          if (responses.length === 4) resolve(null);
        };
        fakeSelf.onmessage({ data: { requestId: 20, action: "saveCheckpoint", label: "Race A", tag: "race" } });
        fakeSelf.onmessage({ data: { requestId: 21, action: "restoreCheckpoint", filename: ckptFilename } });
        fakeSelf.onmessage({ data: { requestId: 22, action: "inspectMemory", checkpointFilename: ckptFilename } });
        fakeSelf.onmessage({ data: { requestId: 23, action: "saveCheckpoint", label: "Race B", tag: "race" } });
      });
      assert.deepEqual(
        responses.map((r) => r.requestId),
        [20, 21, 22, 23]
      );
      for (const r of responses) {
        assert.equal(r.ok, true);
        assert.equal(r.persistenceMode, "opfs-sync");
      }

      // Multi-MB scaling benchmark action + host-import stall probe action
      const benchRes = await runWorkerMessage(fakeSelf, {
        requestId: 24,
        action: "benchmarkScaling",
        sizesMb: [1, 2],
      });
      assert.equal(benchRes.ok, true);
      assert.equal(benchRes.rows.length, 2);
      assert.equal(benchRes.rows[0].sizeMb, 1);
      assert.equal(benchRes.rows[0].storeMode, "opfs-sync");
      assert.equal(benchRes.rows[1].sizeMb, 2);

      const hostProbeRes = await runWorkerMessage(fakeSelf, {
        requestId: 25,
        action: "runHostImportProbe",
        steps: 10,
        fuelLimit: 3,
        stallMs: 15,
        infiniteStall: false,
      });
      assert.equal(hostProbeRes.ok, true);
      assert.equal(hostProbeRes.probe.trapped, true);
      assert.equal(hostProbeRes.probe.hostCalls, 4);
      assert.ok(hostProbeRes.probe.observedHostStallMs >= 10);

      // Editable guest bytecode compiles and executes against VM linear memory, then rolls back cleanly
      const guestRes = await runWorkerMessage(fakeSelf, {
        requestId: 26,
        action: "runGuestProgram",
        programText: "ASCII 0x0000 HI_VM\nSET 0x0010 0x2A",
        fuelLimit: 50,
        checkpointFilename: ckptFilename,
      });
      assert.equal(guestRes.ok, true);
      assert.equal(guestRes.trapped, false);
      assert.equal(guestRes.opCount, 2);
      assert.equal(guestRes.fuelConsumed, 6);
      assert.ok(guestRes.compiledByteLength > 30);
      assert.notEqual(guestRes.memHash, cleanHash);

      const rollbackAfterGuest = await runWorkerMessage(fakeSelf, {
        requestId: 27,
        action: "restoreCheckpoint",
        filename: ckptFilename,
      });
      assert.equal(rollbackAfterGuest.memHash, cleanHash);
    } finally {
      if (prevSelf === undefined) {
        delete globalThis.self;
      } else {
        globalThis.self = prevSelf;
      }
      if (prevNav) {
        Object.defineProperty(globalThis, "navigator", prevNav);
      }
    }
  });

  it("falls back automatically to in-Worker Map when OPFS throws SecurityError", async () => {
    const fakeSelf = { postMessage() {}, onmessage: null };
    const prevSelf = globalThis.self;
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    globalThis.self = /** @type {any} */ (fakeSelf);
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        storage: {
          async getDirectory() {
            throw new DOMException("Blocked in third-party iframe", "SecurityError");
          },
        },
      },
    });

    try {
      await import(`../public/vm-worker.js?case=fallback-${Date.now()}`);

      const initRes = await runWorkerMessage(fakeSelf, { requestId: 10, action: "init" });
      assert.equal(initRes.ok, true);
      assert.equal(initRes.persistenceMode, "memory-map");

      const saveRes = await runWorkerMessage(fakeSelf, {
        requestId: 11,
        action: "saveCheckpoint",
        label: "Fallback Snapshot",
        tag: "fallback",
      });
      assert.equal(saveRes.ok, true);
      assert.equal(saveRes.checkpoint.backend, "memory-map");

      const patchRes = await runWorkerMessage(fakeSelf, {
        requestId: 12,
        action: "runWorkload",
        kind: "patch_bytes",
        steps: 10,
        fuelLimit: 64,
        offset: 256,
        payloadText: "IFRAME_OK!",
        checkpointFilename: saveRes.checkpoint.filename,
      });
      assert.equal(patchRes.ok, true);
      assert.equal(patchRes.diff.totalDelta, 10);

      const rollback = await runWorkerMessage(fakeSelf, {
        requestId: 13,
        action: "restoreCheckpoint",
        filename: saveRes.checkpoint.filename,
      });
      assert.equal(rollback.ok, true);
      assert.equal(rollback.memHash, saveRes.memHash);
      assert.equal(rollback.diffFromCheckpoint.totalDelta, 0);
    } finally {
      if (prevSelf === undefined) {
        delete globalThis.self;
      } else {
        globalThis.self = prevSelf;
      }
      if (prevNav) {
        Object.defineProperty(globalThis, "navigator", prevNav);
      }
    }
  });
});
