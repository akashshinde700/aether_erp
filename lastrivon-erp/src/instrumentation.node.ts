/**
 * Node-runtime-only instrumentation body (see src/instrumentation.ts).
 * Kept in a separate module so the Edge Runtime compile pass of
 * instrumentation.ts never follows the `node:http` import.
 */
import http from "node:http";
import { stripUntrustedForwardingHeaders } from "./lib/client-ip";

/** Strip client-controllable forwarding headers from every raw Node request. */
export function patchForwardingHeaders(): void {
  const originalEmit = http.Server.prototype.emit;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (http.Server.prototype as any).emit = function (this: unknown, event: string, ...args: unknown[]) {
    if (event === "request" && args.length >= 1 && args[0] && typeof args[0] === "object") {
      const req = args[0] as { headers?: Record<string, unknown> };
      if (req.headers) stripUntrustedForwardingHeaders(req.headers);
    }
    return originalEmit.apply(this, [event, ...args] as never);
  };
}
