/**
 * Live-site hygiene: the bare host (erp.<domain>) served a full copy of the app next to the
 * canonical www host, /robots.txt redirected to /login, and responses carried X-Powered-By.
 * Covers canonicalHostRedirect() through proxy(), the proxy matcher, robots.txt and next.config.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { canonicalHostRedirect } from "../src/lib/http-security";

const ORIGIN = "https://www.erp.example.com";
const saved = process.env.APP_ORIGIN;
afterEach(() => {
  if (saved === undefined) delete process.env.APP_ORIGIN;
  else process.env.APP_ORIGIN = saved;
});

/** What next start hands the proxy: the internal URL (127.0.0.1:3333) plus the browser's Host header. */
const req = (pathAndQuery: string, host: string) => new NextRequest(`http://127.0.0.1:3333${pathAndQuery}`, { headers: { host } });

describe("canonical host redirect", () => {
  it("sends the bare host to APP_ORIGIN with a 308, path and query kept", async () => {
    process.env.APP_ORIGIN = ORIGIN;
    const { proxy } = await import("../src/proxy");
    const res = await proxy(req("/crm/leads?stage=WON&q=a%20b", "erp.example.com"));
    assert.equal(res.status, 308);
    assert.equal(res.headers.get("location"), "https://www.erp.example.com/crm/leads?stage=WON&q=a%20b");
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(res.headers.get("content-security-policy"), null);

    const root = await proxy(req("/", "erp.example.com"));
    assert.equal(root.status, 308);
    assert.equal(root.headers.get("location"), "https://www.erp.example.com/");
  });

  it("leaves www, loopback and localhost untouched", async () => {
    process.env.APP_ORIGIN = ORIGIN;
    const { proxy } = await import("../src/proxy");
    for (const host of ["www.erp.example.com", "WWW.ERP.EXAMPLE.COM", "www.erp.example.com.", "127.0.0.1:3333", "localhost", "localhost:3333", "erp.example.com.evil.test", "sub.erp.example.com", ""]) {
      assert.equal(canonicalHostRedirect(req("/home", host)), null, host || "(no host)");
    }
    const www = await proxy(req("/home", "www.erp.example.com"));
    assert.equal(www.status, 307, "the normal sign-in redirect, not the host redirect");
    assert.equal(new URL(www.headers.get("location") ?? "").host, "www.erp.example.com");
    assert.match(www.headers.get("location") ?? "", /\/login$/);
    const local = await proxy(req("/login", "127.0.0.1:3333"));
    assert.equal(local.status, 200);
  });

  it("keeps '//evil.example/x' on our host (string concatenation, not new URL(path, base))", async () => {
    process.env.APP_ORIGIN = ORIGIN;
    const { proxy } = await import("../src/proxy");
    for (const p of ["//evil.example/x", "//evil.example/x?next=//evil.example"]) {
      const res = await proxy(req(p, "erp.example.com"));
      assert.equal(res.status, 308);
      const location = res.headers.get("location") ?? "";
      assert.equal(location, `https://www.erp.example.com${p}`);
      assert.equal(new URL(location).host, "www.erp.example.com");
    }
  });

  it("handles host case, ports and the DNS root dot", () => {
    process.env.APP_ORIGIN = ORIGIN;
    for (const host of ["ERP.Example.COM", "erp.example.com:443", "erp.example.com:8080", " erp.example.com ", "erp.example.com.", "erp.example.com.:443"]) {
      const res = canonicalHostRedirect(req("/home?x=1", host));
      assert.equal(res?.status, 308, host);
      assert.equal(res?.headers.get("location"), "https://www.erp.example.com/home?x=1", host);
    }
    process.env.APP_ORIGIN = "https://WWW.erp.example.com:8443/ignored/path";
    assert.equal(canonicalHostRedirect(req("/home", "erp.example.com"))?.headers.get("location"), "https://www.erp.example.com:8443/home");
    process.env.APP_ORIGIN = `${ORIGIN}, http://192.168.1.10:3000`;
    assert.equal(canonicalHostRedirect(req("/home", "erp.example.com"))?.headers.get("location"), "https://www.erp.example.com/home", "first APP_ORIGIN entry");
  });

  it("does nothing without a www APP_ORIGIN", () => {
    for (const value of [undefined, "", "https://erp.example.com", "http://192.168.1.10:3000", "not a url", "https://www./"]) {
      if (value === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = value;
      for (const host of ["erp.example.com", "www.erp.example.com", "example.com"]) {
        assert.equal(canonicalHostRedirect(req("/home", host)), null, `${value} ${host}`);
      }
    }
  });
});

describe("proxy matcher, robots.txt and next.config", () => {
  it("runs the proxy for pages, not for the API or static assets", async () => {
    const { config } = await import("../src/proxy");
    const matches = (url: string, host = "erp.example.com") => unstable_doesMiddlewareMatch({ config, url, headers: { host } });
    for (const url of ["/", "/home", "/crm/leads?stage=WON", "/robots.txt", "/sw.js", "/login"]) {
      assert.equal(matches(url), true, url);
      assert.equal(matches(url, "www.erp.example.com"), true, url);
    }
    // Next buffers (and cuts off) the body of every matched request before the route runs, so an
    // upload over the cap would reach the attachments route truncated, as a 400 instead of its 413.
    for (const url of ["/api", "/api/auth/me", "/api/auth/login", "/api/attachments/PARTY/12", "/api/attachments/file/3",
      "/_next/static/chunks/app.js", "/_next/image?url=x", "/favicon.ico", "/icons/icon-192.png"]) {
      assert.equal(matches(url), false, url);
      assert.equal(matches(url, "www.erp.example.com"), false, url);
    }
  });

  it("serves /robots.txt without a session", async () => {
    delete process.env.APP_ORIGIN;
    const { proxy } = await import("../src/proxy");
    const res = await proxy(new NextRequest("http://localhost:3000/robots.txt"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-middleware-next"), "1");
    assert.equal(res.headers.get("location"), null);
    assert.equal(fs.readFileSync(path.join(__dirname, "..", "public", "robots.txt"), "utf8"), "User-agent: *\nDisallow: /\n");
  });

  it("drops X-Powered-By", async () => {
    const { default: nextConfig } = await import("../next.config");
    assert.equal(nextConfig.poweredByHeader, false);
  });
});
