import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectLanguage,
  tokenizeCode,
} from "../public/lib/syntax-highlight.js";
import { buildFuelWasmModule, describeWasmKernel } from "../public/lib/vm-snapshots.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

describe("CSP-safe syntax highlighter and public asset hygiene", () => {
  it("tokenizes JS + HTML setup snippets losslessly with expected token classes", () => {
    const sample = [
      "<!-- 1. Page HTML Setup (public/index.html) -->",
      '<form id="workload-form"><input id="input-fuel" type="number" value="5000"></form>',
      "// Comparison must not misparse as an HTML tag",
      "const ok = remainingFuel > 0 && steps < 1000;",
      'const vm = new Worker("/vm-worker.js", { type: "module" });',
    ].join("\n");

    assert.equal(detectLanguage(sample), "js");
    const tokens = tokenizeCode(sample, "js");
    assert.equal(tokens.map((t) => t.value).join(""), sample);

    const types = new Set(tokens.map((t) => t.type));
    assert.ok(types.has("cm"));
    assert.ok(types.has("tag"));
    assert.ok(types.has("attr"));
    assert.ok(types.has("str"));
    assert.ok(types.has("kw"));
    assert.ok(types.has("num"));
    assert.ok(types.has("fn"));

    const stepsToken = tokens.find((t) => t.value.includes("1000"));
    assert.equal(stepsToken?.type, "num");
  });

  it("tokenizes generated WAT kernel listing losslessly with WAT instructions, identifiers, and unreachable trap", () => {
    const desc = describeWasmKernel(buildFuelWasmModule());
    const sample = [
      `Binary size: ${desc.byteLength} bytes`,
      `Magic + version: ${desc.magicHex}`,
      "Exports:",
      "",
      desc.watListing,
    ].join("\n");

    assert.equal(detectLanguage(sample), "wat");
    const tokens = tokenizeCode(sample, "wat");
    assert.equal(tokens.map((t) => t.value).join(""), sample);

    assert.ok(tokens.some((t) => t.type === "hdr" && t.value === "Binary size:"));
    assert.ok(tokens.some((t) => t.type === "kw" && t.value === "module"));
    assert.ok(tokens.some((t) => t.type === "fn" && t.value === "i32.store8"));
    assert.ok(tokens.some((t) => t.type === "attr" && t.value === "$fuel"));
    assert.ok(tokens.some((t) => t.type === "deny" && t.value === "unreachable"));
    assert.ok(tokens.some((t) => t.type === "cm" && t.value.startsWith(";;")));
  });

  it("tokenizes wire logs and linear memory hex dumps losslessly", () => {
    const sample = [
      "=== GET /api/presets (200 OK) ===",
      "Content-Security-Policy: default-src 'self'",
      "TRAP DETECTED: RuntimeError: unreachable",
      "[Last Operation Delta] 50 changed byte(s) out of 65536 B",
      "  0x0000  00 -> 25   '.' -> '%'",
      "[Linear Memory Window 0x0000]",
      "0000  25 42 5f 7c 99 b6 d3 f0  0d 2a 47 64 81 9e bb d8  |%B_|.....*Gd....|",
      "[12:00:01.000] HOST -> WORKER runWorkload :: {\"steps\":500}",
      "[12:00:01.002] WORKER -> HOST runWorkload :: {\"trapped\":true}",
    ].join("\n");

    assert.equal(detectLanguage(sample), "wire");
    const tokens = tokenizeCode(sample, "wire");
    assert.equal(tokens.map((t) => t.value).join(""), sample);

    assert.ok(tokens.some((t) => t.type === "hdr" && t.value === "Content-Security-Policy:"));
    assert.ok(tokens.some((t) => t.type === "deny" && t.value === "TRAP DETECTED"));
    assert.ok(tokens.some((t) => t.type === "kw" && t.value === "HOST -> WORKER"));
    assert.ok(tokens.some((t) => t.type === "ok" && t.value === "WORKER -> HOST"));
    assert.ok(tokens.some((t) => t.type === "num" && t.value === "0000"));
    assert.ok(tokens.some((t) => t.type === "str" && t.value.startsWith("|%B_|")));
  });

  it("keeps public client code and index.html free of unsafe HTML/script sinks and inline handlers", () => {
    const files = [
      "public/index.html",
      "public/app.js",
      "public/vm-worker.js",
      "public/lib/vm-snapshots.js",
      "public/lib/syntax-highlight.js",
    ];
    const unsafeSinkRe =
      /\b(innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|srcdoc|createContextualFragment|document\.write)\b|\beval\s*\(|\bnew\s+Function\b/;

    for (const rel of files) {
      const content = fs.readFileSync(path.join(root, rel), "utf8");
      assert.equal(unsafeSinkRe.test(content), false, `Unexpected unsafe sink in ${rel}`);
    }

    const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
    const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
    assert.equal(scriptTags.length, 1);
    assert.match(scriptTags[0], /src="\/app\.js"/);
    assert.equal(/\s+on[a-z]+\s*=/i.test(html), false, "Found inline on*= handler in index.html");
    assert.equal(/\s+style\s*=/i.test(html), false, "Found inline style= attribute in index.html");
  });
});
