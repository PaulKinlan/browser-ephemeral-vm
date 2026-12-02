import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker, { CONTENT_SECURITY_POLICY } from "../src/worker.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

function createMockEnv() {
  return {
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/" || url.pathname === "/index.html") {
          return new Response("<!DOCTYPE html><html><body>ok</body></html>", {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "X-Frame-Options": "DENY",
            },
          });
        }
        if (url.pathname === "/styles.css") {
          return new Response("body {}", {
            status: 200,
            headers: { "Content-Type": "text/css; charset=utf-8" },
          });
        }
        if (url.pathname.endsWith(".js")) {
          return new Response("export {};", {
            status: 200,
            headers: { "Content-Type": "application/javascript; charset=utf-8" },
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
    assert.equal(res.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), null);

    const data = await res.json();
    assert.equal(data.service, "browser-ephemeral-vm");
    assert.equal(data.wasmPageBytes, 65536);
    assert.deepEqual(data.exports, ["memory", "run_steps", "mutate_cell"]);
    assert.equal(data.presets.length, 3);
  });

  it("GET / and /index.html strip X-Frame-Options and enforce frame-ancestors CSP + no-cache", async () => {
    for (const htmlPath of ["/", "/index.html"]) {
      const req = new Request(`https://browser-ephemeral-vm.kinlan-test.workers.dev${htmlPath}`);
      const res = await worker.fetch(req, /** @type {any} */ (createMockEnv()));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-frame-options"), null);
      assert.equal(res.headers.get("cache-control"), "no-cache");
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.ok(csp.includes("'wasm-unsafe-eval'"));
      assert.ok(csp.includes("worker-src 'self' blob:"));
      assert.ok(!csp.includes("'unsafe-inline'"));
      assert.ok(
        csp.includes(
          "frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*"
        )
      );
      assert.ok((await res.text()).includes("<!DOCTYPE html>"));
    }
  });

  it("sets Cache-Control: no-cache on static CSS/JS assets and routes them via run_worker_first", async () => {
    const env = createMockEnv();
    for (const assetPath of [
      "/styles.css",
      "/app.js",
      "/vm-worker.js",
      "/lib/vm-snapshots.js",
      "/lib/syntax-highlight.js",
    ]) {
      const res = await worker.fetch(
        new Request(`https://browser-ephemeral-vm.kinlan-test.workers.dev${assetPath}`),
        /** @type {any} */ (env)
      );
      assert.equal(res.status, 200, `Expected 200 for ${assetPath}`);
      assert.equal(res.headers.get("cache-control"), "no-cache", `Expected no-cache on ${assetPath}`);
      assert.equal(res.headers.get("x-frame-options"), null);
    }

    const wranglerCfg = JSON.parse(
      fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8")
    );
    const workerFirst = wranglerCfg.assets?.run_worker_first || [];
    for (const required of [
      "/",
      "/index.html",
      "/styles.css",
      "/app.js",
      "/vm-worker.js",
      "/lib/*",
      "/api/*",
    ]) {
      assert.ok(
        workerFirst.includes(required),
        `wrangler.jsonc run_worker_first must include ${required}`
      );
    }
  });

  it("rejects non-GET/HEAD requests to /api/* with 405", async () => {
    const req = new Request("https://browser-ephemeral-vm.kinlan-test.workers.dev/api/presets", {
      method: "POST",
    });
    const res = await worker.fetch(req, /** @type {any} */ (createMockEnv()));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  });

  it("uses responsive @container arch-diagram without SVG text and exposes scaling + host stall falsification controls", () => {
    const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
    const css = fs.readFileSync(path.join(root, "public/styles.css"), "utf8");
    assert.match(html, /class="diagram-card"/);
    assert.equal(/<svg[\s\S]*?<text\b/i.test(html), false, "index.html must not contain <text> inside <svg>");
    assert.match(html, /id="btn-run-scaling-bench"/);
    assert.match(html, /id="btn-host-stall-probe"/);
    assert.match(html, /id="btn-terminate-compare"/);
    assert.match(html, /id="guest-program-input"/);
    assert.match(html, /id="btn-run-guest-program"/);
    assert.match(css, /container:\s*arch-diagram\s*\/\s*inline-size/);
    assert.match(css, /prefers-color-scheme:\s*dark/);
  });
});
