import assert from "node:assert/strict";
import { it } from "node:test";
import {
  clientIpFromHeaders,
  stripUntrustedForwardingHeaders,
} from "../src/lib/client-ip";

function headersFrom(init: Record<string, string>): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(init)) h.set(k, v);
  return h;
}

it("strips client forwarding headers in direct mode and keeps them behind a trusted proxy", () => {
  const direct: Record<string, unknown> = {
    host: "erp.local:3000",
    "x-forwarded-for": "6.6.6.6",
    "x-real-ip": "6.6.6.6",
    "x-forwarded-proto": "http",
    cookie: "a=b",
  };
  stripUntrustedForwardingHeaders(direct, false);
  assert.equal("x-forwarded-for" in direct, false, "spoofed XFF must be removed");
  assert.equal("x-real-ip" in direct, false, "spoofed X-Real-IP must be removed");
  assert.equal(direct.host, "erp.local:3000", "host header untouched");
  assert.equal(direct["x-forwarded-proto"], "http", "proto header untouched (redirect/CSP checks)");
  assert.equal(direct.cookie, "a=b", "unrelated headers untouched");

  const proxied: Record<string, unknown> = { "x-forwarded-for": "203.0.113.9" };
  stripUntrustedForwardingHeaders(proxied, true);
  assert.equal(proxied["x-forwarded-for"], "203.0.113.9", "trusted proxy headers are kept");
});

it("uses the last XFF entry (address observed by a single appending proxy)", () => {
  // Client sent a spoofed prefix; the proxy appended the real client address.
  const spoofedPrefix = headersFrom({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" });
  assert.equal(clientIpFromHeaders(spoofedPrefix, true), "203.0.113.9");
  // Honest single entry (Next.js socket fill in direct mode).
  assert.equal(clientIpFromHeaders(headersFrom({ "x-forwarded-for": "192.168.1.50" }), false), "192.168.1.50");
});

it("falls back to x-real-ip behind a proxy and to unknown when nothing is present", () => {
  assert.equal(clientIpFromHeaders(headersFrom({ "x-real-ip": "198.51.100.7" }), true), "198.51.100.7");
  assert.equal(clientIpFromHeaders(new Headers(), true), "unknown");
  assert.equal(clientIpFromHeaders(new Headers(), false), "unknown");
  // Whitespace / empty entries never yield an empty rate-limit key.
  assert.equal(clientIpFromHeaders(headersFrom({ "x-forwarded-for": " , " }), true), "unknown");
});

it("keeps per-IP rate-limit keys stable for repeated identical requests", () => {
  const h = headersFrom({ "x-forwarded-for": "203.0.113.9" });
  const a = clientIpFromHeaders(h, true);
  const b = clientIpFromHeaders(h, true);
  assert.equal(a, b);
  assert.notEqual(a, "unknown");
});
