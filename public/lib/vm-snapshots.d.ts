export const WASM_PAGE_SIZE: number;
export const DEFAULT_MAX_DIFF_ENTRIES: number;

export interface VmPreset {
  readonly id: string;
  readonly name: string;
  readonly kind: "run_steps" | "patch_bytes";
  readonly steps: number;
  readonly fuelLimit: number;
  readonly offset: number;
  readonly payloadText?: string;
  readonly expectedOutcome: "completed" | "trap";
  readonly description: string;
}

export const VM_PRESETS: readonly VmPreset[];

export interface MemoryByteChange {
  offset: number;
  offsetHex: string;
  oldByte: number;
  newByte: number;
  oldHex: string;
  newHex: string;
  oldAscii: string;
  newAscii: string;
}

export interface MemoryDiffRange {
  startOffset: number;
  endOffset: number;
  length: number;
}

export interface MemoryDiffResult {
  totalBytes: number;
  totalDelta: number;
  truncated: boolean;
  changes: MemoryByteChange[];
  ranges: MemoryDiffRange[];
}

export interface RestoreResult {
  restoredBytes: number;
  targetBytes: number;
}

export interface WasmKernelDescription {
  byteLength: number;
  magicHex: string;
  exports: Array<{
    name: string;
    kind: string;
    detail: string;
  }>;
  watListing: string;
}

export type GuestOp =
  | { op: "SET" | "ADD" | "XOR"; addr: number; value: number; line: number }
  | { op: "ASCII"; addr: number; text: string; line: number }
  | { op: "LOOP"; count: number; addr: number; value: number; line: number };

export interface CompiledGuestProgram {
  wasmBytes: Uint8Array;
  byteLength: number;
  opCount: number;
  estimatedFuelCost: number;
  watPreview: string;
}

export const DEFAULT_GUEST_PROGRAM: string;
export const GUEST_PROGRAM_PRESETS: Readonly<{ banner: string; trap: string }>;

export function buildFuelWasmModule(): Uint8Array;
export function buildHostImportWasmModule(): Uint8Array;
export function parseGuestProgram(sourceText: string): { ops: GuestOp[]; estimatedFuelCost: number };
export function compileGuestProgramToWasm(sourceText: string): CompiledGuestProgram;
export function captureMemoryBytes(
  memory: WebAssembly.Memory | { buffer: ArrayBufferLike } | Uint8Array
): Uint8Array;
export function toHex(value: number, width?: number): string;
export function computeMemoryDiff(
  bytesA: Uint8Array,
  bytesB: Uint8Array,
  options?: { maxChanges?: number }
): MemoryDiffResult;
export function restoreMemoryBytes(
  memory: WebAssembly.Memory | { buffer: ArrayBufferLike } | Uint8Array,
  snapshotBytes: Uint8Array | ArrayBuffer
): RestoreResult;
export function hashMemoryBytes(bytes: Uint8Array): Promise<string>;
export function formatMemoryHexWindow(
  bytes: Uint8Array,
  startOffset?: number,
  byteLength?: number
): string;
export function describeWasmKernel(wasmBytes: Uint8Array): WasmKernelDescription;
