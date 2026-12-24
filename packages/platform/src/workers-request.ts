/**
 * Import this first in a Worker.
 *
 * The AT Protocol libraries build requests with `redirect: "error"` (refuse
 * redirects), which the Workers runtime's Request constructor rejects
 * outright. On Workers, make the constructor map it to "manual": a redirect
 * then comes back as a 3xx, which the libraries reject because it isn't OK,
 * so the effect is the same. Elsewhere this does nothing.
 */
export function installWorkersRequestShim(force = false): void {
  const g = globalThis as { Request: typeof Request; __iglooRequestShim?: true };
  const onWorkers = globalThis.navigator?.userAgent === "Cloudflare-Workers";
  if ((!onWorkers && !force) || g.__iglooRequestShim) return;
  const NativeRequest = g.Request;
  class WorkersRequest extends NativeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init?.redirect === "error" ? { ...init, redirect: "manual" } : init);
    }
    // Requests the runtime makes (incoming ones) must still pass instanceof Request.
    static override [Symbol.hasInstance](value: unknown) {
      return value instanceof NativeRequest;
    }
  }
  g.Request = WorkersRequest as typeof Request;
  g.__iglooRequestShim = true;
}

installWorkersRequestShim();
