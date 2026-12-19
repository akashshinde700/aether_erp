// Sanitize working captures before they are cited or committed.
// Raw browser captures can contain login identities, local URLs and absolute paths.
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../..");
const files = process.argv.slice(2);
if (!files.length) throw new Error("Usage: node training-video/scripts/sanitize-evidence.mjs <json-file> [...]");
function sanitize(value, key = "") {
  if (typeof value === "string") {
    return value
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email-redacted]")
      .replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/g, "[local-training-server]")
      .replace(/\/tmp\/playwright_chromiumdev_profile-[A-Z0-9_-]+/gi, "[local-browser-profile]")
      .replace(/\/tmp\/chromium(?=\s|$)/g, "[local-browser-binary]")
      .replace(/(?:\/tmp\/|\/home\/[^\s"']+\/)(?:aether[\w.-]*)/g, "[local-workspace]/")
      .replace(/((?:password|passwd|token|secret|authorization|cookie)['"]?\s*[:=]\s*['"])[^'"\n]+(['"])/gi, "$1[redacted]$2");
  }
  if (Array.isArray(value)) return value.map((item) => sanitize(item, key));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (["email", "password", "token", "secret", "authorization", "cookie"].includes(k.toLowerCase()) && typeof v === "string") {
        out[k] = "[redacted]";
      } else out[k] = sanitize(v, k);
    }
    return out;
  }
  return value;
}
for (const file of files) {
  const absolute = path.resolve(root, file);
  const data = JSON.parse(fs.readFileSync(absolute, "utf8"));
  const clean = sanitize(data);
  clean.sanitization = "Email identities, credentials, local URLs and workspace paths redacted. Fictional seed business data retained for training evidence.";
  fs.writeFileSync(absolute, `${JSON.stringify(clean, null, 2)}\n`);
  console.log(`Sanitized ${path.relative(root, absolute)}`);
}
