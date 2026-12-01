import { VM_PRESETS, toHex } from "./lib/vm-snapshots.js";
import { highlightElement } from "./lib/syntax-highlight.js";

/**
 * Host tab controller for browser-ephemeral-vm.
 * Communicates with /vm-worker.js via postMessage and fetches presets from /api/presets.
 * Builds all DOM nodes purely via createElement/textContent/DocumentFragment.
 */

const worker = new Worker("/vm-worker.js", { type: "module" });
let nextRequestId = 1;
const pendingRequests = new Map();

const state = {
  presets: [...VM_PRESETS],
  activeCheckpointFilename: null,
  lastCleanStep1Filename: null,
  checkpoints: [],
  windowStart: 0,
  lastChangedOffsets: new Set(),
  wireLogLines: [],
  presetsHttpMeta: null,
};

const els = {
  statusPill: /** @type {HTMLElement} */ (document.getElementById("vm-status-pill")),
  persistenceDetail: /** @type {HTMLElement} */ (document.getElementById("persistence-detail")),
  metricHash: /** @type {HTMLElement} */ (document.getElementById("metric-hash")),
  metricElapsed: /** @type {HTMLElement} */ (document.getElementById("metric-elapsed")),
  metricPersistence: /** @type {HTMLElement} */ (document.getElementById("metric-persistence")),
  metricFuel: /** @type {HTMLElement} */ (document.getElementById("metric-fuel")),
  metricDelta: /** @type {HTMLElement} */ (document.getElementById("metric-delta")),
  metricCkptDelta: /** @type {HTMLElement} */ (document.getElementById("metric-ckpt-delta")),
  presetButtons: /** @type {HTMLElement} */ (document.getElementById("preset-buttons")),
  presetSourceLabel: /** @type {HTMLElement} */ (document.getElementById("preset-source-label")),
  workloadForm: /** @type {HTMLFormElement} */ (document.getElementById("workload-form")),
  inputKind: /** @type {HTMLSelectElement} */ (document.getElementById("input-kind")),
  inputSteps: /** @type {HTMLInputElement} */ (document.getElementById("input-steps")),
  inputFuel: /** @type {HTMLInputElement} */ (document.getElementById("input-fuel")),
  inputOffset: /** @type {HTMLInputElement} */ (document.getElementById("input-offset")),
  inputPayload: /** @type {HTMLInputElement} */ (document.getElementById("input-payload")),
  patchTextField: /** @type {HTMLElement} */ (document.getElementById("patch-text-field")),
  selectWindow: /** @type {HTMLSelectElement} */ (document.getElementById("select-window")),
  memoryByteGrid: /** @type {HTMLElement} */ (document.getElementById("memory-byte-grid")),
  checkpointTbody: /** @type {HTMLElement} */ (document.getElementById("checkpoint-tbody")),
  checkpointCount: /** @type {HTMLElement} */ (document.getElementById("checkpoint-count")),
  diffSummaryLine: /** @type {HTMLElement} */ (document.getElementById("diff-summary-line")),
  diffRangeLine: /** @type {HTMLElement} */ (document.getElementById("diff-range-line")),
  codeHexDiff: /** @type {HTMLElement} */ (document.getElementById("code-hex-diff")),
  codeWireLog: /** @type {HTMLElement} */ (document.getElementById("code-wire-log")),
  codeWasmDisasm: /** @type {HTMLElement} */ (document.getElementById("code-wasm-disasm")),
  btnSaveCkpt: /** @type {HTMLButtonElement} */ (document.getElementById("btn-save-ckpt")),
  btnRollbackActive: /** @type {HTMLButtonElement} */ (document.getElementById("btn-rollback-active")),
  btnZeroMem: /** @type {HTMLButtonElement} */ (document.getElementById("btn-zero-mem")),
  btnTry1: /** @type {HTMLButtonElement} */ (document.getElementById("btn-try-1")),
  btnTry2: /** @type {HTMLButtonElement} */ (document.getElementById("btn-try-2")),
  btnTry3: /** @type {HTMLButtonElement} */ (document.getElementById("btn-try-3")),
  btnResetWalkthrough: /** @type {HTMLButtonElement} */ (
    document.getElementById("btn-reset-walkthrough")
  ),
  tryStep1: /** @type {HTMLElement} */ (document.getElementById("try-step-1")),
  tryStep2: /** @type {HTMLElement} */ (document.getElementById("try-step-2")),
  tryStep3: /** @type {HTMLElement} */ (document.getElementById("try-step-3")),
  step1Status: /** @type {HTMLElement} */ (document.getElementById("step-1-status")),
  step2Status: /** @type {HTMLElement} */ (document.getElementById("step-2-status")),
  step3Status: /** @type {HTMLElement} */ (document.getElementById("step-3-status")),
};

/**
 * Formats a persistence mode enum into concise readable copy.
 * @param {string} mode
 */
function formatPersistenceMode(mode) {
  switch (mode) {
    case "opfs-sync":
      return "OPFS (SyncAccessHandle)";
    case "opfs-writable":
      return "OPFS (WritableStream)";
    case "memory-map":
      return "In-Worker Map Fallback";
    default:
      return mode || "unknown";
  }
}

/**
 * Appends a structured line to the Worker & HTTP wire inspector.
 * @param {string} direction
 * @param {string} label
 * @param {unknown} detail
 */
function appendWireLog(direction, label, detail) {
  const ts = new Date().toISOString().split("T")[1].replace("Z", "");
  const compact = typeof detail === "string" ? detail : JSON.stringify(detail);
  state.wireLogLines.unshift(`[${ts}] ${direction} ${label} :: ${compact}`);
  if (state.wireLogLines.length > 60) {
    state.wireLogLines.length = 60;
  }
  const sections = [];
  if (state.presetsHttpMeta) {
    sections.push(
      `=== GET /api/presets (${state.presetsHttpMeta.status}) ===`,
      `Content-Security-Policy: ${state.presetsHttpMeta.csp || "(edge header)"}`,
      state.presetsHttpMeta.bodyPreview,
      ""
    );
  }
  sections.push("=== Host <-> Dedicated Worker postMessage Frames ===", ...state.wireLogLines);
  highlightElement(els.codeWireLog, sections.join("\n"), "wire");
}

/**
 * Sends a structured RPC request to the Dedicated Worker and awaits its reply.
 * @param {string} action
 * @param {Record<string, unknown>} params
 */
function callWorker(action, params = {}) {
  const requestId = nextRequestId++;
  const payload = {
    requestId,
    action,
    windowStart: state.windowStart,
    checkpointFilename: state.activeCheckpointFilename,
    ...params,
  };
  appendWireLog("HOST -> WORKER", action, params);

  return new Promise((resolve, reject) => {
    pendingRequests.set(requestId, { resolve, reject });
    worker.postMessage(payload);
  });
}

worker.addEventListener("message", (event) => {
  const data = event.data ?? {};
  const { requestId, action } = data;
  appendWireLog("WORKER -> HOST", action || "event", {
    ok: data.ok,
    trapped: data.trapped ?? false,
    elapsedMs: data.elapsedMs,
    memHash: typeof data.memHash === "string" ? data.memHash.slice(0, 16) : undefined,
    persistenceMode: data.persistenceMode,
    totalDelta: data.diff?.totalDelta,
    error: data.errorMessage ?? undefined,
  });

  if (pendingRequests.has(requestId)) {
    const { resolve } = pendingRequests.get(requestId);
    pendingRequests.delete(requestId);
    resolve(data);
  }
});

worker.addEventListener("error", (event) => {
  setStatus("WORKER ERROR", "trap");
  appendWireLog("WORKER ERROR", "uncaught", event.message);
});

/**
 * Updates the top status badge.
 * @param {string} text
 * @param {"neutral" | "ok" | "trap" | "warn"} tone
 */
function setStatus(text, tone) {
  els.statusPill.textContent = text;
  els.statusPill.setAttribute("data-state", tone);
}

/**
 * Renders the 256-byte linear memory matrix using safe DOM node construction.
 * @param {number[]} bytes
 * @param {number} windowStart
 * @param {Set<number>} changedOffsets
 */
function renderByteGrid(bytes, windowStart, changedOffsets) {
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < bytes.length; i++) {
    const absOffset = windowStart + i;
    const val = bytes[i] ?? 0;
    const cell = document.createElement("span");
    cell.className = "byte-cell";
    cell.setAttribute("data-nonzero", val !== 0 ? "true" : "false");
    cell.setAttribute("data-changed", changedOffsets.has(absOffset) ? "true" : "false");
    cell.title = `0x${toHex(absOffset, 4)}: 0x${toHex(val, 2)} (${val})`;
    cell.textContent = toHex(val, 2);
    fragment.appendChild(cell);
  }
  els.memoryByteGrid.replaceChildren(fragment);
}

/**
 * Renders the saved checkpoints table safely using DOM APIs.
 * @param {Array<any>} checkpoints
 */
function renderCheckpointsTable(checkpoints) {
  state.checkpoints = checkpoints;
  els.checkpointCount.textContent = `${checkpoints.length} ${checkpoints.length === 1 ? "file" : "files"}`;
  els.btnRollbackActive.disabled = !state.activeCheckpointFilename;

  if (checkpoints.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "empty-cell";
    td.textContent = "No checkpoints saved yet. Save one or run Step 1.";
    tr.appendChild(td);
    els.checkpointTbody.replaceChildren(tr);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const ckpt of checkpoints) {
    const tr = document.createElement("tr");
    tr.setAttribute(
      "data-selected",
      ckpt.filename === state.activeCheckpointFilename ? "true" : "false"
    );

    const tdName = document.createElement("td");
    const codeName = document.createElement("code");
    codeName.textContent = ckpt.filename;
    const sub = document.createElement("div");
    sub.className = "hint-text";
    sub.textContent = `${ckpt.label} · ${ckpt.byteLength} B`;
    tdName.append(codeName, sub);

    const tdHash = document.createElement("td");
    const codeHash = document.createElement("code");
    codeHash.textContent = ckpt.memHash.slice(0, 12);
    codeHash.title = ckpt.memHash;
    tdHash.appendChild(codeHash);

    const tdStore = document.createElement("td");
    tdStore.textContent = ckpt.backend === "memory-map" ? "Map" : "OPFS";

    const tdActions = document.createElement("td");
    const actionsWrap = document.createElement("div");
    actionsWrap.className = "row-actions";

    const btnRollback = document.createElement("button");
    btnRollback.type = "button";
    btnRollback.className = "btn btn-ok btn-compact";
    btnRollback.textContent = "Rollback";
    btnRollback.addEventListener("click", () => handleRestoreCheckpoint(ckpt.filename));

    const btnCompare = document.createElement("button");
    btnCompare.type = "button";
    btnCompare.className = "btn btn-subtle btn-compact";
    btnCompare.textContent =
      ckpt.filename === state.activeCheckpointFilename ? "Active" : "Diff";
    btnCompare.addEventListener("click", async () => {
      state.activeCheckpointFilename = ckpt.filename;
      const res = await callWorker("inspectMemory", {});
      applyWorkerSnapshotUpdate(res);
    });

    const btnDelete = document.createElement("button");
    btnDelete.type = "button";
    btnDelete.className = "btn btn-subtle btn-compact";
    btnDelete.textContent = "Delete";
    btnDelete.addEventListener("click", async () => {
      if (state.activeCheckpointFilename === ckpt.filename) {
        state.activeCheckpointFilename = null;
      }
      if (state.lastCleanStep1Filename === ckpt.filename) {
        state.lastCleanStep1Filename = null;
      }
      const res = await callWorker("deleteCheckpoint", { filename: ckpt.filename });
      applyWorkerSnapshotUpdate(res);
    });

    actionsWrap.append(btnRollback, btnCompare, btnDelete);
    tdActions.appendChild(actionsWrap);

    tr.append(tdName, tdHash, tdStore, tdActions);
    fragment.appendChild(tr);
  }
  els.checkpointTbody.replaceChildren(fragment);
}

/**
 * Formats the dark Hex Diff & Window Dump inspector pane.
 * @param {any} res
 */
function renderHexDiffInspector(res) {
  const activeDiff = res.diffFromCheckpoint || res.diff;
  const changedSet = new Set();

  if (activeDiff && Array.isArray(activeDiff.changes)) {
    for (const ch of activeDiff.changes) {
      changedSet.add(ch.offset);
    }
  }
  state.lastChangedOffsets = changedSet;

  const lines = [];
  if (res.trapped) {
    lines.push(
      `TRAP DETECTED: ${res.errorName}: ${res.errorMessage}`,
      `Requested steps=${res.steps}, fuelLimit=${res.fuelLimit}, offset=0x${toHex(res.offset, 4)}`,
      ""
    );
  }

  if (res.diff) {
    lines.push(
      `[Last Operation Delta] ${res.diff.totalDelta} changed byte(s) out of ${res.diff.totalBytes} B`
    );
    if (res.diff.changes.length === 0) {
      lines.push("  (no bytes modified by last operation)");
    } else {
      const sample = res.diff.changes.slice(0, 32);
      for (const item of sample) {
        lines.push(
          `  ${item.offsetHex}  ${item.oldHex} -> ${item.newHex}   '${item.oldAscii}' -> '${item.newAscii}'`
        );
      }
      if (res.diff.changes.length > 32) {
        lines.push(`  ... (${res.diff.changes.length - 32} more changed byte entries)`);
      }
    }
    lines.push("");
  }

  if (res.diffFromCheckpoint) {
    els.diffSummaryLine.textContent = `Vs ${state.activeCheckpointFilename}: ${res.diffFromCheckpoint.totalDelta} changed byte(s)`;
    const rangeSummary =
      res.diffFromCheckpoint.ranges.length > 0
        ? res.diffFromCheckpoint.ranges
            .slice(0, 6)
            .map((r) => `0x${toHex(r.startOffset, 4)}..0x${toHex(r.endOffset, 4)} (${r.length} B)`)
            .join(", ")
        : "none (byte-for-byte identical)";
    els.diffRangeLine.textContent = `Ranges: ${rangeSummary}`;

    lines.push(
      `[Active Checkpoint Comparison: ${state.activeCheckpointFilename}]`,
      `  Total delta: ${res.diffFromCheckpoint.totalDelta} byte(s)`,
      `  Contiguous ranges: ${rangeSummary}`,
      ""
    );
  } else if (res.diff) {
    els.diffSummaryLine.textContent = `Last operation delta: ${res.diff.totalDelta} byte(s)`;
    const rangeSummary =
      res.diff.ranges.length > 0
        ? res.diff.ranges
            .slice(0, 6)
            .map((r) => `0x${toHex(r.startOffset, 4)}..0x${toHex(r.endOffset, 4)} (${r.length} B)`)
            .join(", ")
        : "none";
    els.diffRangeLine.textContent = `Ranges: ${rangeSummary}`;
  } else {
    els.diffSummaryLine.textContent = "Clean memory state (no active diff)";
    els.diffRangeLine.textContent = "Ranges: none";
  }

  if (res.windowHex) {
    lines.push(`[Linear Memory Window 0x${toHex(res.windowStart ?? 0, 4)}]`, res.windowHex);
  }

  highlightElement(els.codeHexDiff, lines.join("\n"), "wire");
}

/**
 * Applies telemetry, checkpoint list, byte grid, and diff updates from any Worker response.
 * @param {any} res
 */
function applyWorkerSnapshotUpdate(res) {
  if (typeof res.memHash === "string") {
    els.metricHash.textContent = res.memHash.slice(0, 20) + "…";
    els.metricHash.title = res.memHash;
  }
  if (typeof res.elapsedMs === "number") {
    els.metricElapsed.textContent = `${res.elapsedMs.toFixed(2)} ms`;
  }
  if (res.persistenceMode) {
    els.metricPersistence.textContent = formatPersistenceMode(res.persistenceMode);
  }
  if (res.persistenceDetail) {
    els.persistenceDetail.textContent = res.persistenceDetail;
  }
  if (typeof res.remainingFuel === "number") {
    els.metricFuel.textContent = `${res.remainingFuel}`;
  }
  if (res.diff) {
    els.metricDelta.textContent = `${res.diff.totalDelta} B`;
  }
  if (res.diffFromCheckpoint) {
    els.metricCkptDelta.textContent = `${res.diffFromCheckpoint.totalDelta} B`;
  } else if (state.activeCheckpointFilename) {
    els.metricCkptDelta.textContent = "0 B";
  } else {
    els.metricCkptDelta.textContent = "No checkpoint";
  }

  if (Array.isArray(res.checkpoints)) {
    renderCheckpointsTable(res.checkpoints);
  }

  renderHexDiffInspector(res);

  if (Array.isArray(res.windowBytes)) {
    renderByteGrid(res.windowBytes, res.windowStart ?? 0, state.lastChangedOffsets);
  }
}

/**
 * Renders preset quick-fill buttons from /api/presets (with local VM_PRESETS fallback).
 */
function renderPresetButtons() {
  const fragment = document.createDocumentFragment();
  for (const preset of state.presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-subtle btn-compact";
    btn.textContent = preset.name;
    btn.title = preset.description;
    btn.addEventListener("click", () => {
      els.inputKind.value = preset.kind;
      els.inputSteps.value = String(preset.steps);
      els.inputFuel.value = String(preset.fuelLimit);
      els.inputOffset.value = String(preset.offset);
      if (preset.payloadText) {
        els.inputPayload.value = preset.payloadText;
      }
      syncPatchFieldVisibility();
      if (preset.offset >= 256 && preset.offset < 512) {
        state.windowStart = 256;
        els.selectWindow.value = "256";
      } else {
        state.windowStart = 0;
        els.selectWindow.value = "0";
      }
    });
    fragment.appendChild(btn);
  }
  els.presetButtons.replaceChildren(fragment);
}

function syncPatchFieldVisibility() {
  const isPatch = els.inputKind.value === "patch_bytes";
  els.patchTextField.hidden = !isPatch;
}

/**
 * Executes a workload request in the Dedicated Worker and updates UI status.
 * @param {{ kind: string, steps: number, fuelLimit: number, offset: number, payloadText?: string }} spec
 */
async function executeWorkload(spec) {
  setStatus("EXECUTING…", "warn");
  const res = await callWorker("runWorkload", spec);
  if (res.trapped) {
    setStatus(`TRAPPED: ${res.errorName}`, "trap");
  } else if (res.ok) {
    setStatus(`OK (${res.diff?.totalDelta ?? 0} B mutated)`, "ok");
  } else {
    setStatus(`ERROR: ${res.errorName}`, "trap");
  }
  applyWorkerSnapshotUpdate(res);
  return res;
}

/**
 * Saves a binary checkpoint in OPFS (or Map fallback).
 * @param {string} label
 * @param {string} tag
 */
async function handleSaveCheckpoint(label, tag) {
  const res = await callWorker("saveCheckpoint", { label, tag });
  if (res.ok && res.checkpoint) {
    state.activeCheckpointFilename = res.checkpoint.filename;
    setStatus(`SAVED ${res.checkpoint.filename}`, "ok");
    const inspected = await callWorker("inspectMemory", {});
    applyWorkerSnapshotUpdate(inspected);
    return res.checkpoint;
  }
  setStatus("CHECKPOINT ERROR", "trap");
  applyWorkerSnapshotUpdate(res);
  return null;
}

/**
 * Restores linear memory from a named binary snapshot.
 * @param {string} filename
 */
async function handleRestoreCheckpoint(filename) {
  state.activeCheckpointFilename = filename;
  const res = await callWorker("restoreCheckpoint", { filename });
  if (res.ok) {
    setStatus(`ROLLED BACK (${res.elapsedMs?.toFixed(2)} ms)`, "ok");
  } else {
    setStatus(`ROLLBACK FAILED`, "trap");
  }
  applyWorkerSnapshotUpdate(res);
  return res;
}

/**
 * Step 1 of 3 Things To Try:
 * Save Clean Checkpoint & Run 200 Steps (Fuel 5000).
 */
async function runTryStep1() {
  state.windowStart = 0;
  els.selectWindow.value = "0";
  await callWorker("resetVm", {});
  const ckpt = await handleSaveCheckpoint("Clean Pre-Run Baseline", "clean-step1");
  if (ckpt) {
    state.lastCleanStep1Filename = ckpt.filename;
  }
  els.inputKind.value = "run_steps";
  els.inputSteps.value = "200";
  els.inputFuel.value = "5000";
  els.inputOffset.value = "0";
  syncPatchFieldVisibility();

  const runRes = await executeWorkload({
    kind: "run_steps",
    steps: 200,
    fuelLimit: 5000,
    offset: 0,
  });

  els.tryStep1.setAttribute("data-done", runRes.ok ? "true" : "false");
  els.step1Status.textContent = runRes.ok
    ? `200 B diff · fuel left ${runRes.remainingFuel}`
    : "Failed";
}

/**
 * Step 2 of 3 Things To Try:
 * Save Pre-Trap Checkpoint & Trigger Deterministic Fuel Trap (500 Steps, Fuel 50).
 */
async function runTryStep2() {
  state.windowStart = 0;
  els.selectWindow.value = "0";
  const ckpt = await handleSaveCheckpoint("Pre-Trap Snapshot", "pre-trap");
  if (ckpt) {
    state.lastCleanStep1Filename = ckpt.filename;
  }
  els.inputKind.value = "run_steps";
  els.inputSteps.value = "500";
  els.inputFuel.value = "50";
  els.inputOffset.value = "0";
  syncPatchFieldVisibility();

  const trapRes = await executeWorkload({
    kind: "run_steps",
    steps: 500,
    fuelLimit: 50,
    offset: 0,
  });

  if (trapRes.trapped) {
    els.tryStep2.setAttribute("data-trapped", "true");
    els.step2Status.textContent = `RuntimeError · ${trapRes.diff?.totalDelta ?? 0} B dirty`;
  }
}

/**
 * Step 3 of 3 Things To Try:
 * One-Click OPFS Rollback to exact pre-trap snapshot.
 */
async function runTryStep3() {
  const target =
    state.lastCleanStep1Filename ||
    state.activeCheckpointFilename ||
    state.checkpoints[0]?.filename;
  if (!target) {
    await runTryStep2();
  }
  const restoreTarget =
    state.lastCleanStep1Filename ||
    state.activeCheckpointFilename ||
    state.checkpoints[0]?.filename;
  if (!restoreTarget) return;

  const restoreRes = await handleRestoreCheckpoint(restoreTarget);
  if (restoreRes.ok) {
    els.tryStep3.setAttribute("data-done", "true");
    els.step3Status.textContent = `0 B delta · ${restoreRes.elapsedMs?.toFixed(2)} ms`;
  }
}

/**
 * Fetches preset definitions dynamically from the Cloudflare Edge Worker (/api/presets).
 */
async function fetchEdgePresets() {
  try {
    const response = await fetch("/api/presets", { headers: { Accept: "application/json" } });
    const raw = await response.text();
    state.presetsHttpMeta = {
      status: `${response.status} ${response.statusText}`,
      csp: response.headers.get("content-security-policy") || "(present on document /)",
      bodyPreview: raw,
    };
    if (response.ok) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.presets) && parsed.presets.length > 0) {
        state.presets = parsed.presets;
        els.presetSourceLabel.textContent = "Presets: GET /api/presets (200 OK)";
      }
    } else {
      els.presetSourceLabel.textContent = `Presets: local fallback (${response.status})`;
    }
  } catch {
    els.presetSourceLabel.textContent = "Presets: local module fallback";
  }
  renderPresetButtons();
}

function highlightStaticCodeBlocks() {
  for (const codeEl of document.querySelectorAll("pre.blueprint-code code")) {
    highlightElement(/** @type {HTMLElement} */ (codeEl), undefined, "js");
  }
}

async function bootstrap() {
  highlightStaticCodeBlocks();
  syncPatchFieldVisibility();
  renderPresetButtons();

  await fetchEdgePresets();
  const initRes = await callWorker("init", {});

  if (initRes.kernelDesc) {
    const k = initRes.kernelDesc;
    const exportLines = k.exports.map((ex) => `  export "${ex.name}" (${ex.kind}): ${ex.detail}`);
    highlightElement(
      els.codeWasmDisasm,
      [
        `Binary size: ${k.byteLength} bytes`,
        `Magic + version: ${k.magicHex}`,
        "Exports:",
        ...exportLines,
        "",
        k.watListing,
      ].join("\n"),
      "wat"
    );
  }

  setStatus("READY", "ok");
  applyWorkerSnapshotUpdate(initRes);
}

// Event listeners
els.inputKind.addEventListener("change", syncPatchFieldVisibility);

els.selectWindow.addEventListener("change", async () => {
  state.windowStart = Number.parseInt(els.selectWindow.value, 10) || 0;
  const res = await callWorker("inspectMemory", {});
  applyWorkerSnapshotUpdate(res);
});

els.workloadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const kind = els.inputKind.value;
  const steps = Number.parseInt(els.inputSteps.value, 10) || 0;
  const fuelLimit = Number.parseInt(els.inputFuel.value, 10) || 0;
  const offset = Number.parseInt(els.inputOffset.value, 10) || 0;
  const payloadText = els.inputPayload.value;
  await executeWorkload({ kind, steps, fuelLimit, offset, payloadText });
});

els.btnSaveCkpt.addEventListener("click", () => {
  handleSaveCheckpoint("Manual Checkpoint", "manual");
});

els.btnRollbackActive.addEventListener("click", () => {
  if (state.activeCheckpointFilename) {
    handleRestoreCheckpoint(state.activeCheckpointFilename);
  }
});

els.btnZeroMem.addEventListener("click", async () => {
  const res = await callWorker("resetVm", {});
  setStatus("MEMORY ZEROED", "neutral");
  applyWorkerSnapshotUpdate(res);
});

els.btnTry1.addEventListener("click", runTryStep1);
els.btnTry2.addEventListener("click", runTryStep2);
els.btnTry3.addEventListener("click", runTryStep3);

els.btnResetWalkthrough.addEventListener("click", async () => {
  els.tryStep1.removeAttribute("data-done");
  els.tryStep2.removeAttribute("data-trapped");
  els.tryStep3.removeAttribute("data-done");
  els.step1Status.textContent = "Ready";
  els.step2Status.textContent = "Ready";
  els.step3Status.textContent = "Ready";
  const res = await callWorker("resetVm", {});
  setStatus("READY", "ok");
  applyWorkerSnapshotUpdate(res);
});

bootstrap();
