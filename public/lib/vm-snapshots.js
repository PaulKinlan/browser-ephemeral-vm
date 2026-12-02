/**
 * Pure JavaScript fuel-metered WebAssembly kernel generator and linear memory
 * snapshot diff/restore utilities. Runs identically in Node.js, browsers,
 * Dedicated Workers, and Cloudflare Workers.
 */

export const WASM_PAGE_SIZE = 65536;
export const DEFAULT_MAX_DIFF_ENTRIES = 1024;

/** @type {readonly import('./vm-snapshots.d.ts').VmPreset[]} */
export const VM_PRESETS = Object.freeze([
  Object.freeze({
    id: "counter-fill",
    name: "Counter Fill (200 steps, fuel 5000)",
    kind: "run_steps",
    steps: 200,
    fuelLimit: 5000,
    offset: 0,
    expectedOutcome: "completed",
    description:
      "Executes 200 deterministic loop iterations starting at offset 0x0000 within a 5000-unit fuel budget.",
  }),
  Object.freeze({
    id: "fuel-trap",
    name: "Fuel-Exhaustion Trap (500 steps, fuel 50)",
    kind: "run_steps",
    steps: 500,
    fuelLimit: 50,
    offset: 0,
    expectedOutcome: "trap",
    description:
      "Requests 500 steps with 50 fuel units. Mutates 50 bytes before hitting fuel=0 and trapping via unreachable.",
  }),
  Object.freeze({
    id: "string-patch",
    name: "String Buffer Patch (offset 0x0100)",
    kind: "patch_bytes",
    steps: 24,
    fuelLimit: 256,
    offset: 256,
    payloadText: "VM_STATE:PATCHED_OK_2026",
    expectedOutcome: "completed",
    description:
      "Writes a 24-byte ASCII record at offset 0x0100 using exported mutate_cell(offset, val) calls.",
  }),
]);

/**
 * Encodes an unsigned 32-bit integer in unsigned LEB128.
 * @param {number} value
 * @returns {number[]}
 */
function encodeU32(value) {
  let v = value >>> 0;
  const out = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

/**
 * Encodes a signed 32-bit integer in signed LEB128.
 * @param {number} value
 * @returns {number[]}
 */
function encodeS32(value) {
  let v = value | 0;
  const out = [];
  while (true) {
    const byte = v & 0x7f;
    v >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0 && !signBit) || (v === -1 && signBit)) {
      out.push(byte);
      break;
    }
    out.push(byte | 0x80);
  }
  return out;
}

/**
 * Encodes a UTF-8 length-prefixed WebAssembly name vector.
 * @param {string} str
 * @returns {number[]}
 */
function encodeName(str) {
  const utf8 = new TextEncoder().encode(str);
  return [...encodeU32(utf8.length), ...utf8];
}

/**
 * Wraps a WebAssembly section payload with its section ID and byte length.
 * @param {number} id
 * @param {number[]} payload
 * @returns {number[]}
 */
function encodeSection(id, payload) {
  return [id, ...encodeU32(payload.length), ...payload];
}

/**
 * Generates a compact, valid WebAssembly binary module containing:
 * - Exported 1-page (64 KiB) linear memory (`memory`, min=1, max=1)
 * - Exported `run_steps(steps, fuel_limit, offset) -> remaining_fuel`
 *   Loop decrements remaining fuel per iteration and executes `unreachable`
 *   when fuel <= 0 before `steps` completes, trapping with RuntimeError.
 * - Exported `mutate_cell(offset, val) -> written_byte`
 * @returns {Uint8Array}
 */
export function buildFuelWasmModule() {
  const magicAndVersion = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // Section 1: Type section
  // Type 0: (i32, i32, i32) -> (i32)
  // Type 1: (i32, i32) -> (i32)
  const typeSection = encodeSection(1, [
    0x02,
    0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
    0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  ]);

  // Section 3: Function section (func 0 -> type 0, func 1 -> type 1)
  const functionSection = encodeSection(3, [0x02, 0x00, 0x01]);

  // Section 5: Memory section (1 memory, flags=0x01 bounded, min=1 page, max=1 page)
  const memorySection = encodeSection(5, [0x01, 0x01, 0x01, 0x01]);

  // Section 7: Export section (memory, run_steps, mutate_cell)
  const exportSection = encodeSection(7, [
    0x03,
    ...encodeName("memory"), 0x02, 0x00,
    ...encodeName("run_steps"), 0x00, 0x00,
    ...encodeName("mutate_cell"), 0x00, 0x01,
  ]);

  // Function 0: run_steps(steps=$0, fuel=$1, offset=$2) -> i32
  // Locals: $3 = i (i32), $4 = addr (i32)
  const runStepsBody = [
    0x01, 0x02, 0x7f, // 1 local group: 2 x i32
    0x02, 0x40, // block $exit
      0x03, 0x40, // loop $step
        0x20, 0x03, // local.get $i
        0x20, 0x00, // local.get $steps
        0x4e, // i32.ge_s
        0x0d, 0x01, // br_if 1 ($exit)

        0x20, 0x01, // local.get $fuel
        0x41, 0x00, // i32.const 0
        0x4c, // i32.le_s
        0x04, 0x40, // if
          0x00, // unreachable -> WebAssembly.RuntimeError
        0x0b, // end if

        0x20, 0x01, // local.get $fuel
        0x41, 0x01, // i32.const 1
        0x6b, // i32.sub
        0x21, 0x01, // local.set $fuel

        0x20, 0x02, // local.get $offset
        0x20, 0x03, // local.get $i
        0x6a, // i32.add
        0x41, ...encodeS32(WASM_PAGE_SIZE - 1), // i32.const 65535
        0x71, // i32.and
        0x21, 0x04, // local.set $addr

        0x20, 0x04, // local.get $addr
        0x20, 0x04, // local.get $addr
        0x2d, 0x00, 0x00, // i32.load8_u align=0 offset=0
        0x20, 0x03, // local.get $i
        0x41, ...encodeS32(29), // i32.const 29
        0x6c, // i32.mul
        0x41, ...encodeS32(37), // i32.const 37
        0x6a, // i32.add
        0x41, 0x01, // i32.const 1
        0x72, // i32.or (always odd, guarantees non-zero delta mod 256)
        0x41, ...encodeS32(255), // i32.const 255
        0x71, // i32.and
        0x6a, // i32.add
        0x3a, 0x00, 0x00, // i32.store8 align=0 offset=0

        0x20, 0x03, // local.get $i
        0x41, 0x01, // i32.const 1
        0x6a, // i32.add
        0x21, 0x03, // local.set $i

        0x0c, 0x00, // br 0 ($step)
      0x0b, // end loop
    0x0b, // end block
    0x20, 0x01, // local.get $fuel
    0x0b, // end func
  ];

  // Function 1: mutate_cell(offset=$0, val=$1) -> i32
  const mutateCellBody = [
    0x00, // 0 local groups
    0x20, 0x00, // local.get $offset
    0x41, ...encodeS32(WASM_PAGE_SIZE - 1), // i32.const 65535
    0x71, // i32.and
    0x20, 0x01, // local.get $val
    0x3a, 0x00, 0x00, // i32.store8 align=0 offset=0
    0x20, 0x01, // local.get $val
    0x41, ...encodeS32(255), // i32.const 255
    0x71, // i32.and
    0x0b, // end func
  ];

  // Section 10: Code section
  const codeSection = encodeSection(10, [
    0x02,
    ...encodeU32(runStepsBody.length),
    ...runStepsBody,
    ...encodeU32(mutateCellBody.length),
    ...mutateCellBody,
  ]);

  return new Uint8Array([
    ...magicAndVersion,
    ...typeSection,
    ...functionSection,
    ...memorySection,
    ...exportSection,
    ...codeSection,
  ]);
}

/**
 * Generates a valid WebAssembly module importing `env.host_tick(i32) -> i32`
 * and exporting `run_with_host(steps, fuel_limit) -> i32`.
 * Calls `host_tick(i)` inside the loop before decrementing fuel so the lab can
 * empirically demonstrate that synchronous host-import stalls cannot be
 * preempted by in-Wasm fuel checks (requiring Worker.terminate()).
 * @returns {Uint8Array}
 */
export function buildHostImportWasmModule() {
  const magicAndVersion = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // Type 0: (i32) -> (i32)  [env.host_tick]
  // Type 1: (i32, i32) -> (i32) [run_with_host]
  const typeSection = encodeSection(1, [
    0x02,
    0x60, 0x01, 0x7f, 0x01, 0x7f,
    0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  ]);

  // Section 2: Import section (func 0: env.host_tick -> type 0)
  const importSection = encodeSection(2, [
    0x01,
    ...encodeName("env"),
    ...encodeName("host_tick"),
    0x00, // kind: func
    0x00, // type index 0
  ]);

  // Section 3: Function section (func 1 -> type 1)
  const functionSection = encodeSection(3, [0x01, 0x01]);

  // Section 7: Export section (run_with_host -> func 1)
  const exportSection = encodeSection(7, [
    0x01,
    ...encodeName("run_with_host"), 0x00, 0x01,
  ]);

  // Function 1: run_with_host(steps=$0, fuel=$1) -> i32
  // Local: $2 = i (i32)
  const runWithHostBody = [
    0x01, 0x01, 0x7f, // 1 local: $2 = i
    0x02, 0x40, // block $exit
      0x03, 0x40, // loop $step
        0x20, 0x02, // local.get $i
        0x20, 0x00, // local.get $steps
        0x4e, // i32.ge_s
        0x0d, 0x01, // br_if 1 ($exit)

        // Invoke host import BEFORE checking fuel to test host-import stall behavior
        0x20, 0x02, // local.get $i
        0x10, 0x00, // call 0 (env.host_tick)
        0x1a, // drop

        0x20, 0x01, // local.get $fuel
        0x41, 0x00, // i32.const 0
        0x4c, // i32.le_s
        0x04, 0x40, // if
          0x00, // unreachable
        0x0b, // end if

        0x20, 0x01, // local.get $fuel
        0x41, 0x01, // i32.const 1
        0x6b, // i32.sub
        0x21, 0x01, // local.set $fuel

        0x20, 0x02, // local.get $i
        0x41, 0x01, // i32.const 1
        0x6a, // i32.add
        0x21, 0x02, // local.set $i

        0x0c, 0x00, // br 0 ($step)
      0x0b, // end loop
    0x0b, // end block
    0x20, 0x01, // local.get $fuel
    0x0b, // end func
  ];

  const codeSection = encodeSection(10, [
    0x01,
    ...encodeU32(runWithHostBody.length),
    ...runWithHostBody,
  ]);

  return new Uint8Array([
    ...magicAndVersion,
    ...typeSection,
    ...importSection,
    ...functionSection,
    ...exportSection,
    ...codeSection,
  ]);
}

export const DEFAULT_GUEST_PROGRAM = [
  ";; Micro-WAT / Bytecode Guest Program (compiles directly to fuel-metered .wasm)",
  ";; Ops: SET <addr> <byte> | ADD <addr> <delta> | XOR <addr> <mask> | ASCII <addr> <text> | LOOP <count> <addr> <delta>",
  "ASCII 0x0000 AGENT_VM_OK",
  "SET 0x0010 0x42",
  "ADD 0x0010 0x05",
  "XOR 0x0010 0x0F",
  "LOOP 16 0x0020 3",
].join("\n");

export const GUEST_PROGRAM_PRESETS = Object.freeze({
  banner: DEFAULT_GUEST_PROGRAM,
  trap: [
    ";; Mutates 32 bytes then exhausts a small fuel budget (e.g. fuel=25)",
    "ASCII 0x0000 PARTIAL_WRITE",
    "LOOP 200 0x0020 7",
  ].join("\n"),
});

/**
 * Parses an integer token (decimal or 0x hex) within bounds.
 * @param {string} raw
 * @param {number} lineNum
 * @param {string} fieldName
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function parseIntToken(raw, lineNum, fieldName, min, max) {
  if (!/^(-?(0x[0-9a-f]+|\d+))$/i.test(raw)) {
    throw new Error(`Line ${lineNum}: invalid ${fieldName} "${raw}"`);
  }
  const value = Number.parseInt(raw, raw.toLowerCase().startsWith("0x") || raw.toLowerCase().startsWith("-0x") ? 16 : 10);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Line ${lineNum}: ${fieldName} (${value}) out of range [${min}, ${max}]`);
  }
  return value;
}

/**
 * Parses editable micro-WAT / bytecode lines into validated AST operations.
 * @param {string} sourceText
 */
export function parseGuestProgram(sourceText) {
  const lines = String(sourceText ?? "").split(/\r?\n/);
  /** @type {Array<import('./vm-snapshots.d.ts').GuestOp>} */
  const ops = [];
  let estimatedFuelCost = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const stripped = lines[idx].replace(/(?:;;|#).*$/, "").trim();
    if (!stripped) continue;

    const firstSpace = stripped.search(/\s/);
    const opcode = (firstSpace === -1 ? stripped : stripped.slice(0, firstSpace)).toUpperCase();
    const rest = firstSpace === -1 ? "" : stripped.slice(firstSpace).trim();

    if (opcode === "SET" || opcode === "ADD" || opcode === "XOR") {
      const parts = rest.split(/\s+/).filter(Boolean);
      if (parts.length !== 2) {
        throw new Error(`Line ${lineNum}: ${opcode} expects 2 arguments (<addr> <value>).`);
      }
      const addr = parseIntToken(parts[0], lineNum, "address", 0, WASM_PAGE_SIZE - 1);
      const val = parseIntToken(parts[1], lineNum, "byte value", -255, 255);
      ops.push({ op: opcode, addr, value: val & 0xff, line: lineNum });
      estimatedFuelCost += 1;
      continue;
    }

    if (opcode === "ASCII") {
      const sp = rest.search(/\s/);
      if (sp === -1) {
        throw new Error(`Line ${lineNum}: ASCII expects <addr> <text>.`);
      }
      const addrTok = rest.slice(0, sp);
      let textVal = rest.slice(sp).trim();
      if (
        (textVal.startsWith('"') && textVal.endsWith('"')) ||
        (textVal.startsWith("'") && textVal.endsWith("'"))
      ) {
        textVal = textVal.slice(1, -1);
      }
      if (!textVal || textVal.length > 128) {
        throw new Error(`Line ${lineNum}: ASCII text must be 1–128 characters.`);
      }
      const addr = parseIntToken(addrTok, lineNum, "address", 0, WASM_PAGE_SIZE - 1);
      ops.push({ op: "ASCII", addr, text: textVal, line: lineNum });
      estimatedFuelCost += textVal.length;
      continue;
    }

    if (opcode === "LOOP") {
      const parts = rest.split(/\s+/).filter(Boolean);
      if (parts.length !== 3) {
        throw new Error(`Line ${lineNum}: LOOP expects 3 arguments (<count> <startAddr> <delta>).`);
      }
      const count = parseIntToken(parts[0], lineNum, "count", 1, 100000);
      const addr = parseIntToken(parts[1], lineNum, "startAddr", 0, WASM_PAGE_SIZE - 1);
      const delta = parseIntToken(parts[2], lineNum, "delta", -255, 255);
      ops.push({ op: "LOOP", count, addr, value: delta & 0xff, line: lineNum });
      estimatedFuelCost += count;
      continue;
    }

    throw new Error(`Line ${lineNum}: unsupported instruction "${opcode}" (use SET, ADD, XOR, ASCII, or LOOP).`);
  }

  if (ops.length === 0) {
    throw new Error("Guest program contains no instructions.");
  }
  if (ops.length > 256) {
    throw new Error("Guest program exceeds maximum of 256 instructions.");
  }

  return { ops, estimatedFuelCost };
}

/**
 * Compiles editable micro-WAT / bytecode source into a real fuel-metered WebAssembly
 * module importing `{ env: { memory } }` and exporting `main(fuel_limit: i32) -> i32`.
 * Pure deterministic binary assembly without dynamic JS execution.
 * @param {string} sourceText
 */
export function compileGuestProgramToWasm(sourceText) {
  const { ops, estimatedFuelCost } = parseGuestProgram(sourceText);
  const magicAndVersion = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // Type 0: (i32) -> (i32)
  const typeSection = encodeSection(1, [0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f]);

  // Import env.memory (min 1 page, unbounded import constraint)
  const importSection = encodeSection(2, [
    0x01,
    ...encodeName("env"),
    ...encodeName("memory"),
    0x02, // kind: memory
    0x00, // limits: min only
    0x01, // min = 1 page
  ]);

  // Function 0 -> Type 0
  const functionSection = encodeSection(3, [0x01, 0x00]);

  // Export "main" -> func 0
  const exportSection = encodeSection(7, [0x01, ...encodeName("main"), 0x00, 0x00]);

  /** @type {number[]} */
  const body = [
    0x01, 0x01, 0x7f, // 1 local: $1 = loop counter i (i32); $0 = fuel param
  ];

  const emitFuelCheck = () => {
    body.push(
      0x20, 0x00, // local.get $fuel
      0x41, 0x00, // i32.const 0
      0x4c, // i32.le_s
      0x04, 0x40, // if
        0x00, // unreachable
      0x0b, // end if
      0x20, 0x00, // local.get $fuel
      0x41, 0x01, // i32.const 1
      0x6b, // i32.sub
      0x21, 0x00, // local.set $fuel
    );
  };

  /** @type {string[]} */
  const watLines = [
    '(module',
    '  (import "env" "memory" (memory 1))',
    '  (func (export "main") (param $fuel i32) (result i32)',
    '    (local $i i32)',
  ];

  for (const op of ops) {
    if (op.op === "SET") {
      emitFuelCheck();
      body.push(
        0x41, ...encodeS32(op.addr),
        0x41, ...encodeS32(op.value),
        0x3a, 0x00, 0x00, // i32.store8
      );
      watLines.push(`    ;; fuel--; mem[0x${toHex(op.addr, 4)}] = 0x${toHex(op.value, 2)}`);
      watLines.push(`    (i32.store8 (i32.const ${op.addr}) (i32.const ${op.value}))`);
    } else if (op.op === "ADD" || op.op === "XOR") {
      emitFuelCheck();
      body.push(
        0x41, ...encodeS32(op.addr),
        0x41, ...encodeS32(op.addr),
        0x2d, 0x00, 0x00, // i32.load8_u
        0x41, ...encodeS32(op.value),
        op.op === "ADD" ? 0x6a : 0x73, // i32.add | i32.xor
        0x3a, 0x00, 0x00, // i32.store8
      );
      const watOp = op.op === "ADD" ? "i32.add" : "i32.xor";
      watLines.push(`    (i32.store8 (i32.const ${op.addr}) (${watOp} (i32.load8_u (i32.const ${op.addr})) (i32.const ${op.value})))`);
    } else if (op.op === "ASCII") {
      const bytes = new TextEncoder().encode(op.text);
      for (let bIdx = 0; bIdx < bytes.length; bIdx += 1) {
        const targetAddr = (op.addr + bIdx) & (WASM_PAGE_SIZE - 1);
        emitFuelCheck();
        body.push(
          0x41, ...encodeS32(targetAddr),
          0x41, ...encodeS32(bytes[bIdx]),
          0x3a, 0x00, 0x00,
        );
      }
      watLines.push(`    ;; ASCII "${op.text}" (${bytes.length} bytes at 0x${toHex(op.addr, 4)})`);
    } else if (op.op === "LOOP") {
      body.push(
        0x41, 0x00, // i32.const 0
        0x21, 0x01, // local.set $i
        0x02, 0x40, // block $exit
          0x03, 0x40, // loop $step
            0x20, 0x01, // local.get $i
            0x41, ...encodeS32(op.count),
            0x4e, // i32.ge_s
            0x0d, 0x01, // br_if 1 ($exit)
      );
      emitFuelCheck();
      body.push(
            0x41, ...encodeS32(op.addr),
            0x20, 0x01,
            0x6a, // i32.add
            0x41, ...encodeS32(WASM_PAGE_SIZE - 1),
            0x71, // i32.and
            0x41, ...encodeS32(op.addr),
            0x20, 0x01,
            0x6a,
            0x41, ...encodeS32(WASM_PAGE_SIZE - 1),
            0x71,
            0x2d, 0x00, 0x00, // i32.load8_u
            0x41, ...encodeS32(op.value),
            0x6a, // i32.add
            0x3a, 0x00, 0x00, // i32.store8
            0x20, 0x01,
            0x41, 0x01,
            0x6a,
            0x21, 0x01,
            0x0c, 0x00, // br 0 ($step)
          0x0b, // end loop
        0x0b, // end block
      );
      watLines.push(`    ;; LOOP ${op.count}x from 0x${toHex(op.addr, 4)} (+${op.value} mod 256 per byte, fuel-checked each step)`);
    }
  }

  body.push(
    0x20, 0x00, // local.get $fuel
    0x0b, // end func
  );

  watLines.push("    (local.get $fuel)", "  )", ")");

  const codeSection = encodeSection(10, [0x01, ...encodeU32(body.length), ...body]);
  const wasmBytes = new Uint8Array([
    ...magicAndVersion,
    ...typeSection,
    ...importSection,
    ...functionSection,
    ...exportSection,
    ...codeSection,
  ]);

  return {
    wasmBytes,
    byteLength: wasmBytes.byteLength,
    opCount: ops.length,
    estimatedFuelCost,
    watPreview: watLines.join("\n"),
  };
}

/**
 * Extracts raw bytes from a WebAssembly.Memory or buffer-like source.
 * @param {WebAssembly.Memory | { buffer: ArrayBufferLike } | Uint8Array} memory
 * @returns {Uint8Array}
 */
function resolveMemoryView(memory) {
  if (memory instanceof Uint8Array) {
    return memory;
  }
  if (memory && typeof memory === "object" && "buffer" in memory && memory.buffer) {
    return new Uint8Array(memory.buffer);
  }
  throw new TypeError("Expected a WebAssembly.Memory instance or buffer-backed view.");
}

/**
 * Captures an isolated copy of linear memory bytes.
 * @param {WebAssembly.Memory | { buffer: ArrayBufferLike } | Uint8Array} memory
 * @returns {Uint8Array}
 */
export function captureMemoryBytes(memory) {
  return resolveMemoryView(memory).slice();
}

/**
 * Converts a byte to printable ASCII or '.'.
 * @param {number} byte
 * @returns {string}
 */
function toAsciiChar(byte) {
  return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".";
}

/**
 * Formats an integer as lowercase zero-padded hex.
 * @param {number} value
 * @param {number} width
 * @returns {string}
 */
export function toHex(value, width = 2) {
  return (value >>> 0).toString(16).padStart(width, "0");
}

/**
 * Computes byte-level differences between two linear memory snapshots.
 * @param {Uint8Array} bytesA
 * @param {Uint8Array} bytesB
 * @param {{ maxChanges?: number }} [options]
 */
export function computeMemoryDiff(bytesA, bytesB, options = {}) {
  if (!(bytesA instanceof Uint8Array) || !(bytesB instanceof Uint8Array)) {
    throw new TypeError("computeMemoryDiff expects Uint8Array arguments.");
  }
  const maxChanges =
    typeof options.maxChanges === "number" && options.maxChanges >= 0
      ? options.maxChanges
      : DEFAULT_MAX_DIFF_ENTRIES;

  const totalBytes = Math.max(bytesA.length, bytesB.length);
  const changes = [];
  const ranges = [];
  let totalDelta = 0;
  let activeRange = null;

  for (let i = 0; i < totalBytes; i++) {
    const oldByte = i < bytesA.length ? bytesA[i] : 0;
    const newByte = i < bytesB.length ? bytesB[i] : 0;
    if (oldByte === newByte) {
      activeRange = null;
      continue;
    }

    totalDelta += 1;
    if (activeRange && activeRange.endOffset + 1 === i) {
      activeRange.endOffset = i;
      activeRange.length += 1;
    } else {
      activeRange = { startOffset: i, endOffset: i, length: 1 };
      ranges.push(activeRange);
    }

    if (changes.length < maxChanges) {
      changes.push({
        offset: i,
        offsetHex: `0x${toHex(i, 4)}`,
        oldByte,
        newByte,
        oldHex: toHex(oldByte, 2),
        newHex: toHex(newByte, 2),
        oldAscii: toAsciiChar(oldByte),
        newAscii: toAsciiChar(newByte),
      });
    }
  }

  return {
    totalBytes,
    totalDelta,
    truncated: totalDelta > changes.length,
    changes,
    ranges,
  };
}

/**
 * Restores linear memory bytes from a previously captured snapshot.
 * @param {WebAssembly.Memory | { buffer: ArrayBufferLike } | Uint8Array} memory
 * @param {Uint8Array | ArrayBuffer} snapshotBytes
 * @returns {{ restoredBytes: number, targetBytes: number }}
 */
export function restoreMemoryBytes(memory, snapshotBytes) {
  const target = resolveMemoryView(memory);
  const src =
    snapshotBytes instanceof Uint8Array
      ? snapshotBytes
      : snapshotBytes instanceof ArrayBuffer
        ? new Uint8Array(snapshotBytes)
        : null;

  if (!src) {
    throw new TypeError("restoreMemoryBytes expects Uint8Array or ArrayBuffer.");
  }
  if (src.byteLength > target.byteLength) {
    throw new RangeError(
      `Snapshot size (${src.byteLength} bytes) exceeds target memory (${target.byteLength} bytes).`
    );
  }

  if (src.byteLength < target.byteLength) {
    target.fill(0, src.byteLength);
  }
  target.set(src, 0);

  return {
    restoredBytes: src.byteLength,
    targetBytes: target.byteLength,
  };
}

/**
 * Computes a deterministic SHA-256 hex digest over memory bytes.
 * @param {Uint8Array} bytes
 * @returns {Promise<string>}
 */
export async function hashMemoryBytes(bytes) {
  const view =
    bytes instanceof Uint8Array && bytes.buffer instanceof ArrayBuffer
      ? bytes
      : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", view);
  const hashBytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < hashBytes.length; i++) {
    hex += toHex(hashBytes[i], 2);
  }
  return hex;
}

/**
 * Formats a slice of linear memory into a classic hex + ASCII dump table.
 * @param {Uint8Array} bytes
 * @param {number} [startOffset]
 * @param {number} [byteLength]
 * @returns {string}
 */
export function formatMemoryHexWindow(bytes, startOffset = 0, byteLength = 128) {
  const safeStart = Math.max(0, Math.min(bytes.length, startOffset - (startOffset % 16)));
  const safeEnd = Math.min(bytes.length, safeStart + byteLength);
  const lines = [];
  for (let row = safeStart; row < safeEnd; row += 16) {
    const hexCols = [];
    let ascii = "";
    for (let col = 0; col < 16; col++) {
      const idx = row + col;
      if (idx < safeEnd) {
        const b = bytes[idx];
        hexCols.push(toHex(b, 2));
        ascii += toAsciiChar(b);
      } else {
        hexCols.push("  ");
        ascii += " ";
      }
    }
    const left = hexCols.slice(0, 8).join(" ");
    const right = hexCols.slice(8, 16).join(" ");
    lines.push(`${toHex(row, 4)}  ${left}  ${right}  |${ascii}|`);
  }
  return lines.join("\n");
}

/**
 * Returns a human-readable disassembly & structural specification of the
 * generated WebAssembly kernel module for the UI inspector.
 * @param {Uint8Array} wasmBytes
 */
export function describeWasmKernel(wasmBytes) {
  return {
    byteLength: wasmBytes.byteLength,
    magicHex: Array.from(wasmBytes.slice(0, 8))
      .map((b) => toHex(b, 2))
      .join(" "),
    exports: [
      { name: "memory", kind: "memory", detail: "1 page min/max (65,536 bytes)" },
      { name: "run_steps", kind: "func", detail: "(i32 steps, i32 fuel_limit, i32 offset) -> i32 remaining_fuel" },
      { name: "mutate_cell", kind: "func", detail: "(i32 offset, i32 val) -> i32 written_byte" },
    ],
    watListing: [
      "(module",
      "  (memory (export \"memory\") 1 1)",
      "  (func (export \"run_steps\") (param $steps i32) (param $fuel i32) (param $offset i32) (result i32)",
      "    (local $i i32) (local $addr i32)",
      "    (block $exit",
      "      (loop $step",
      "        (br_if $exit (i32.ge_s (local.get $i) (local.get $steps)))",
      "        (if (i32.le_s (local.get $fuel) (i32.const 0))",
      "          (then (unreachable))) ;; Deterministic WebAssembly.RuntimeError trap",
      "        (local.set $fuel (i32.sub (local.get $fuel) (i32.const 1)))",
      "        (local.set $addr (i32.and (i32.add (local.get $offset) (local.get $i)) (i32.const 65535)))",
      "        (i32.store8 (local.get $addr)",
      "          (i32.add (i32.load8_u (local.get $addr))",
      "            (i32.and (i32.or (i32.add (i32.mul (local.get $i) (i32.const 29)) (i32.const 37)) (i32.const 1)) (i32.const 255))))",
      "        (local.set $i (i32.add (local.get $i) (i32.const 1)))",
      "        (br $step)))",
      "    (local.get $fuel))",
      "  (func (export \"mutate_cell\") (param $offset i32) (param $val i32) (result i32)",
      "    (i32.store8 (i32.and (local.get $offset) (i32.const 65535)) (local.get $val))",
      "    (i32.and (local.get $val) (i32.const 255))))",
    ].join("\n"),
  };
}
