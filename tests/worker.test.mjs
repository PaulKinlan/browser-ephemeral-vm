import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.ts";

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*;";

function createMockEnv() {
  return {
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/" || url.pathname === "/index.html") {
          return new Response("<!DOCTYPE html><html><body>ok</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  };
}

describe("Cloudflare Edge Worker HTTP routing and security headers", () => {
  it("GET /api/presets returns presets JSON and explicit CSP", async () => {
    const req = new Request("https://browser-ephemeral-vm.kinlan-test.workers.dev/api/presets");
    const res = await worker.fetch(req, /** @type {any} */ (createMockEnv()));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), EXPECTED_CSP);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");

    const data = await res.json();
    assert.equal(data.service, "browser-ephemeral-vm");
    assert.equal(data.wasmPageBytes, 65536);
    assert.deepEqual(data.exports, ["memory", "run_steps", "mutate_cell"]);
    assert.equal(data.presets.length, 3);
  });

  it("GET / forwards ASSETS response and attaches Content-Security-Policy header", async () => {
    const req = new Request("https://browser-ephemeral-vm.kinlan-test.workers.dev/");
    const res = await worker.fetch(req, /** @type {any} */ (createMockEnv()));
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.ok(csp.includes("'wasm-unsafe-eval'"));
    assert.ok(csp.includes("worker-src 'self' blob:;"));
    assert.ok(csp.includes("frame-ancestors 'self' https://aifoc.us https://*.aifoc.us"));
    assert.ok((await res.text()).includes("<!DOCTYPE html>"));
  });

  it("rejects non-GET/HEAD requests to /api/* with 405", async () => {
    const req = new Request("https://browser-ephemeral-vm.kinlan-test.workers.dev/api/presets", {
      method: "POST",
    });
    const res = await worker.fetch(req, /** @type {any} */ (createMockEnv()));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  });
});
