import type { NextConfig } from "next";

const isProduction = process.env.NODE_ENV === "production";
const baseSecurityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  ...(isProduction ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }] : []),
];

  const nextConfig: NextConfig = {
  // Opt-in for memory-constrained machines (e.g. a 4 GB sandbox): the
  // production typecheck phase needs >3 GB heap on this 286-route app and
  // OOMs there. CI leaves this unset, so the gate still runs where it fits;
  // run `npm run typecheck` separately on small machines instead.
  ...(process.env.SKIP_BUILD_TYPECHECK === "1" ? { typescript: { ignoreBuildErrors: true } } : {}),
  cacheComponents: false,
  poweredByHeader: false,
  // Only the explicit local clean-capture runtime disables Next's development
  // tooling badge. Normal development and production behavior is unchanged.
  ...(process.env.INDEPENDENT_CLEAN_CAPTURE === "YES" ? { devIndicators: false as const } : {}),
  allowedDevOrigins: isProduction ? [] : ["127.0.0.1", "**.e2b.app"],
  turbopack: {
    root: process.cwd(),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      { source: "/:path*", headers: baseSecurityHeaders },
      // Allow same-origin iframe previews for uploaded attachments; deny framing everywhere else.
      { source: "/((?!api/attachments/file/).*)", headers: [{ key: "X-Frame-Options", value: "DENY" }] },
      { source: "/api/attachments/file/:path*", headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }] },
      { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "private, no-store, max-age=0" }] },
    ];
  },
};

export default nextConfig;
