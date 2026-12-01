import { VM_PRESETS, WASM_PAGE_SIZE } from "../public/lib/vm-snapshots.js";

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*;";

/**
 * Applies explicit security and isolation headers to a Headers instance.
 * @param headers Target response headers
 */
function applySecurityHeaders(headers: Headers): void {
  headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

/**
 * Builds a JSON response with explicit security headers and no-store caching.
 * @param payload Serializable JSON body
 * @param status HTTP status code
 */
function jsonResponse(payload: unknown, status = 200): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  applySecurityHeaders(headers);
  return new Response(JSON.stringify(payload, null, 2), { status, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname.startsWith("/api/")) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          const headers = new Headers({ Allow: "GET, HEAD" });
          applySecurityHeaders(headers);
          return new Response(
            JSON.stringify({ error: "Method not allowed", method: request.method }),
            {
              status: 405,
              headers: {
                ...Object.fromEntries(headers.entries()),
                "Content-Type": "application/json; charset=utf-8",
              },
            }
          );
        }

        if (url.pathname === "/api/presets") {
          console.log(
            JSON.stringify({
              event: "api_presets",
              method: request.method,
              path: url.pathname,
            })
          );
          return jsonResponse({
            service: "browser-ephemeral-vm",
            wasmPageBytes: WASM_PAGE_SIZE,
            exports: ["memory", "run_steps", "mutate_cell"],
            presets: VM_PRESETS,
          });
        }

        if (url.pathname === "/api/health") {
          return jsonResponse({
            ok: true,
            service: "browser-ephemeral-vm",
            wasmPageBytes: WASM_PAGE_SIZE,
          });
        }

        return jsonResponse({ error: "API route not found", path: url.pathname }, 404);
      }

      const assetResponse = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResponse.headers);
      applySecurityHeaders(headers);
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          event: "worker_error",
          path: url.pathname,
          error: message,
        })
      );
      return jsonResponse({ error: "Internal worker error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
