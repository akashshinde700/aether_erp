import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { HttpError, checkSameOrigin, errorResponse, posInt } from "../src/lib/api";
import { isHttpsRequest, sameSiteRedirect } from "../src/lib/http-security";
import {
  assertAllowed,
  attachmentCsp,
  detectMimeFromBytes,
  resolveStoredPath,
  safeDownloadName,
} from "../src/lib/attachments";
import { isHsnApprover, relativeRedirect, signSession, verifySessionToken } from "../src/lib/auth";
import { computeProgress, effectiveChecklist, validateChecklistPayload } from "../src/lib/checklist";
import { clsx } from "../src/lib/cn";
import { buildCsv, csvCell } from "../src/lib/csv";
import { RateLimiter } from "../src/lib/rate-limit";
import { createUserSchema, hsnCodeSchema, loginSchema, parseBody, parseBool } from "../src/lib/validation";

describe("auth session & redirect hardening", () => {
  it("signs and verifies HS256 JWT tokens and rejects tampering", async () => {
    const token = await signSession({
      id: 42,
      email: "admin@shreeforge.example.com",
      name: "Admin",
      role: "ADMIN",
      departmentId: null,
      canApproveHsn: false,
    });
    const decoded = await verifySessionToken(token);
    assert.equal(decoded?.id, 42);
    assert.equal(decoded?.role, "ADMIN");

    const parts = token.split(".");
    parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith("AA") ? "BB" : "AA");
    assert.equal(await verifySessionToken(parts.join(".")), null);
    assert.equal(await verifySessionToken("not-a-jwt"), null);
  });

  it("blocks open redirects in relativeRedirect and honors APP_ORIGIN", () => {
    const prev = process.env.APP_ORIGIN;
    delete process.env.APP_ORIGIN;
    try {
      assert.equal(relativeRedirect("/home").headers.get("location"), "/home");
      assert.equal(relativeRedirect("//evil.example/phish").headers.get("location"), "/login");
      assert.equal(relativeRedirect("https://evil.example/phish").headers.get("location"), "/login");

      process.env.APP_ORIGIN = "https://erp.example.com";
      assert.equal(relativeRedirect("/invoices/1").headers.get("location"), "https://erp.example.com/invoices/1");
    } finally {
      if (prev === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = prev;
    }
  });

  it("evaluates isHsnApprover with isActive guard", () => {
    assert.equal(isHsnApprover({ role: "ADMIN" }), true);
    assert.equal(isHsnApprover({ role: "STAFF", canApproveHsn: true }), true);
    assert.equal(isHsnApprover({ role: "STAFF", canApproveHsn: true, isActive: false }), false);
    assert.equal(isHsnApprover({ role: "MANAGER", canApproveHsn: false }), false);
  });
});

describe("RateLimiter", () => {
  it("enforces window limit, resets on expiry or reset(), and prunes maxKeys", () => {
    const rl = new RateLimiter({ max: 2, windowMs: 1000, maxKeys: 2 });
    assert.equal(rl.check("ip1", 0).allowed, true);
    assert.equal(rl.check("ip1", 100).allowed, true);
    const blocked = rl.check("ip1", 200);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSec, 1);

    assert.equal(rl.check("ip1", 1001).allowed, true);
    rl.check("ip1", 1100);
    assert.equal(rl.check("ip1", 1200).allowed, false);
    rl.reset("ip1");
    assert.equal(rl.check("ip1", 1250).allowed, true);
  });

  it("lets many successful logins share one IP while still capping failures", () => {
    const rl = new RateLimiter({ max: 3, windowMs: 60_000 });
    for (let i = 0; i < 25; i++) {
      assert.equal(rl.check("factory-nat", i).allowed, true, `login ${i + 1} should pass`);
      rl.refund("factory-nat"); // successful sign-in
    }
    for (let i = 0; i < 3; i++) assert.equal(rl.check("factory-nat", 100 + i).allowed, true);
    assert.equal(rl.check("factory-nat", 200).allowed, false); // 4th failure blocked
    rl.refund("unknown-key"); // no-op
  });
});

describe("CSV formula-injection neutralization", () => {
  it("prefixes dangerous formula cells while keeping plain negative numbers", () => {
    assert.equal(csvCell("=CMD|' /C calc'!A0"), `"'=CMD|' /C calc'!A0"`);
    assert.equal(csvCell("+1+1"), `"' +1+1"`.replace("' ", "'"));
    assert.equal(csvCell("-2+3"), `"'-2+3"`);
    assert.equal(csvCell("@SUM(A1:A2)"), `"'@SUM(A1:A2)"`);
    assert.equal(csvCell("  =HYPERLINK()"), `"'  =HYPERLINK()"`);
    assert.equal(csvCell(-42.5), `"-42.5"`);
    assert.equal(csvCell(`He said "ok"`), `"He said ""ok"""`);
    const csv = buildCsv(["Name", "Amt"], [["=1+1", -10]]);
    assert.equal(csv, `"Name","Amt"\n"'=1+1","-10"`);
  });
});

describe("attachment validation & path safety", () => {
  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const htmlBytes = new TextEncoder().encode("<script>alert(1)</script>");

  it("verifies extension, MIME, and leading magic bytes", () => {
    assert.equal(detectMimeFromBytes(pdfBytes), "application/pdf");
    assert.equal(detectMimeFromBytes(pngBytes), "image/png");
    assert.equal(detectMimeFromBytes(jpgBytes), "image/jpeg");
    assert.equal(detectMimeFromBytes(webpBytes), "image/webp");
    assert.equal(detectMimeFromBytes(htmlBytes), null);

    assert.doesNotThrow(() => assertAllowed("drawing.pdf", "application/pdf", pdfBytes));
    assert.throws(() => assertAllowed("drawing.pdf", "application/pdf", htmlBytes));
    assert.throws(() => assertAllowed("drawing.pdf", "image/png", pngBytes));
    assert.throws(() => assertAllowed("xss.svg", "image/svg+xml", htmlBytes));
    assert.throws(() => assertAllowed("shell.sh", "text/plain"));
  });

  it("blocks path traversal and sanitizes download names & CSP", () => {
    assert.throws(() => resolveStoredPath("../.env"));
    assert.throws(() => resolveStoredPath("sub/file.pdf"));
    assert.throws(() => resolveStoredPath("file\0.pdf"));
    assert.throws(() => resolveStoredPath(""));
    assert.ok(resolveStoredPath("abc-123.pdf").endsWith("abc-123.pdf"));

    assert.equal(safeDownloadName("../../my drawing (rev 1).pdf"), "my_drawing_rev_1_.pdf");
    assert.ok(attachmentCsp("application/pdf", true).includes("frame-ancestors 'none'"));
    assert.ok(attachmentCsp("image/png", false).includes("sandbox"));
  });
});

describe("zod validation, checklist, errorResponse & cn", () => {
  it("validates login, user passwords, and HSN codes", () => {
    assert.equal(parseBody(loginSchema, { email: " a@b.com ", password: "x" }).email, "a@b.com");
    assert.throws(
      () => parseBody(createUserSchema, { email: "a@b.com", name: "A", password: "short" }),
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );
    assert.equal(parseBody(hsnCodeSchema, " 730719 "), "730719");
    assert.throws(() => parseBody(hsnCodeSchema, "123"));
    assert.throws(() => parseBody(hsnCodeSchema, "7307AB"));
    assert.equal(parseBool("true"), true);
    assert.equal(parseBool("false"), false);
  });

  it("validates checklists and computes jobcard progress", () => {
    const def = effectiveChecklist(null);
    assert.equal(def.length, 6);
    assert.equal(validateChecklistPayload(def), true);
    assert.equal(validateChecklistPayload(def.slice(0, 5)), false);
    assert.equal(computeProgress({ status: "COMPLETED", workStatus: null, checklist: null }), 100);
    assert.equal(
      computeProgress({
        status: "IN_PROGRESS",
        workStatus: null,
        checklist: null,
        operations: [{ status: "COMPLETED" }, { status: "NOT_STARTED" }, { status: "SKIPPED" }],
      }),
      50,
    );
  });

  it("sanitizes errors without leaking internals and checks posInt/clsx", async () => {
    assert.equal(posInt("42"), 42);
    assert.equal(posInt("0"), null);
    assert.equal(posInt("-5"), null);
    assert.equal(posInt("12.3"), null);
    assert.equal(posInt("abc"), null);

    const prevErr = console.error;
    console.error = () => {};
    try {
      const r500 = errorResponse(new Error("SQLITE_CONSTRAINT: secret column"));
      assert.equal(r500.status, 500);
      assert.deepEqual(await r500.json(), { error: "Request failed" });
    } finally {
      console.error = prevErr;
    }

    const r409 = errorResponse({ name: "PrismaClientKnownRequestError", code: "P2002" });
    assert.equal(r409.status, 409);

    const passThrough = new Response("nope", { status: 418 });
    assert.equal(errorResponse(passThrough), passThrough);

    assert.equal(clsx("a", false, null, ["b", ["c", undefined]], 0), "a b c");
  });

  it("enforces same-origin CSRF checks in checkSameOrigin", () => {
    const prev = process.env.APP_ORIGIN;
    delete process.env.APP_ORIGIN;
    try {
      const same = new Request("https://erp.example.com/api/invoices", {
        method: "POST",
        headers: { host: "erp.example.com", origin: "https://erp.example.com" },
      });
      assert.equal(checkSameOrigin(same), null);

      const crossOrigin = new Request("https://erp.example.com/api/invoices", {
        method: "POST",
        headers: { host: "erp.example.com", origin: "https://evil.example" },
      });
      assert.equal(checkSameOrigin(crossOrigin)?.status, 403);

      const crossSite = new Request("https://erp.example.com/api/invoices", {
        method: "POST",
        headers: { host: "erp.example.com", "sec-fetch-site": "cross-site" },
      });
      assert.equal(checkSameOrigin(crossSite)?.status, 403);

      const sameSiteFetch = new Request("https://erp.example.com/api/invoices", {
        method: "POST",
        headers: { host: "erp.example.com", "sec-fetch-site": "same-origin" },
      });
      assert.equal(checkSameOrigin(sameSiteFetch), null);

      const noHeaders = new Request("http://localhost:3000/api/invoices", { method: "POST" });
      assert.equal(checkSameOrigin(noHeaders), null);

      const nullOrigin = new Request("https://erp.example.com/api/invoices", {
        method: "POST",
        headers: { host: "erp.example.com", origin: "null" },
      });
      assert.equal(checkSameOrigin(nullOrigin)?.status, 403);

      // TLS tunnel that forwards Host but omits X-Forwarded-Proto
      const tunnel = new Request("http://abc-3005.devtunnels.ms/api/invoices", {
        method: "POST",
        headers: { host: "abc-3005.devtunnels.ms", origin: "https://abc-3005.devtunnels.ms" },
      });
      assert.equal(checkSameOrigin(tunnel), null);
      const tunnelEvil = new Request("http://abc-3005.devtunnels.ms/api/invoices", {
        method: "POST",
        headers: { host: "abc-3005.devtunnels.ms", origin: "https://evil-3005.devtunnels.ms" },
      });
      assert.equal(checkSameOrigin(tunnelEvil)?.status, 403);

      process.env.APP_ORIGIN = "http://192.168.1.98:3005, https://erp.example.org";
      const listed = new Request("http://localhost:3005/api/invoices", {
        method: "POST",
        headers: { host: "localhost:3005", origin: "https://erp.example.org" },
      });
      assert.equal(checkSameOrigin(listed), null);
      delete process.env.APP_ORIGIN;

      const fwd = new Request("http://127.0.0.1:3000/api/invoices", {
        method: "POST",
        headers: {
          "x-forwarded-host": "erp.example.com",
          "x-forwarded-proto": "https",
          origin: "https://erp.example.com",
        },
      });
      assert.equal(checkSameOrigin(fwd), null);

      const fwdProtoMismatch = new Request("http://127.0.0.1:3000/api/invoices", {
        method: "POST",
        headers: {
          "x-forwarded-host": "erp.example.com",
          "x-forwarded-proto": "http",
          origin: "https://erp.example.com",
        },
      });
      // Next's own server always sets X-Forwarded-Proto: http behind a TLS tunnel, so the
      // scheme alone is not trusted; same host is accepted, other hosts are not.
      assert.equal(checkSameOrigin(fwdProtoMismatch), null);
      const fwdOtherHost = new Request("http://127.0.0.1:3000/api/invoices", {
        method: "POST",
        headers: { "x-forwarded-host": "erp.example.com", "x-forwarded-proto": "http", origin: "https://erp.example.com.evil.io" },
      });
      assert.equal(checkSameOrigin(fwdOtherHost)?.status, 403);

      process.env.APP_ORIGIN = "https://portal.example.com";
      const appOriginOk = new Request("http://127.0.0.1:3000/api/invoices", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", origin: "https://portal.example.com" },
      });
      assert.equal(checkSameOrigin(appOriginOk), null);

      const appOriginBad = new Request("http://127.0.0.1:3000/api/invoices", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", origin: "https://evil.example" },
      });
      assert.equal(checkSameOrigin(appOriginBad)?.status, 403);
    } finally {
      if (prev === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = prev;
    }
  });
});

describe("https-aware cookies, CSP upgrade and proxy redirects", () => {
  const withOrigin = (v: string | undefined, fn: () => void) => {
    const prev = process.env.APP_ORIGIN;
    if (v === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = v;
    try {
      fn();
    } finally {
      if (prev === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = prev;
    }
  };

  it("treats plain-HTTP LAN requests as insecure and HTTPS / proxied HTTPS as secure", () => {
    withOrigin(undefined, () => {
      assert.equal(isHttpsRequest(new NextRequest("http://192.168.1.10:3000/home")), false);
      assert.equal(isHttpsRequest(new NextRequest("https://erp.example.com/home")), true);
      const proxied = new NextRequest("http://10.0.0.5:3000/home", { headers: { "x-forwarded-proto": "https" } });
      assert.equal(isHttpsRequest(proxied), true);
    });
    withOrigin("https://erp.example.com", () => {
      assert.equal(isHttpsRequest(new NextRequest("http://10.0.0.5:3000/home")), true);
    });
  });

  it("builds proxy redirects without throwing on relative paths and blocks open redirects", () => {
    withOrigin(undefined, () => {
      const r = sameSiteRedirect("/home", 307);
      assert.equal(r.status, 307);
      assert.equal(r.headers.get("location"), "/home");
      assert.equal(sameSiteRedirect("//evil.example/x", 307).headers.get("location"), "/login");
      assert.equal(sameSiteRedirect("https://evil.example/x", 303).headers.get("location"), "/login");
      // the response must still accept cookies (used to clear the session)
      r.cookies.set("lastrivon_session", "", { maxAge: 0 });
      // proxy responses must be absolute (Next.js parses them) and keep the path same-site
      assert.equal(sameSiteRedirect("/home", 307, "http://10.0.0.5:3000").headers.get("location"), "http://10.0.0.5:3000/home");
      assert.equal(sameSiteRedirect("//evil.example", 307, "http://10.0.0.5:3000").headers.get("location"), "http://10.0.0.5:3000/login");
    });
    withOrigin("https://erp.example.com", () => {
      assert.equal(sameSiteRedirect("/login", 303).headers.get("location"), "https://erp.example.com/login");
    });
  });
});
