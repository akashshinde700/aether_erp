import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { PwaRuntime } from "@/components/PwaRuntime";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "Lastrivon ERP",
    template: "%s · Lastrivon ERP",
  },
  applicationName: "Lastrivon ERP",
  description: "Smart Manufacturing Suite — secure operations, inventory and finance workspace.",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    title: "Lastrivon ERP",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#312e81",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The proxy sends a per-request CSP nonce ('strict-dynamic'). Next.js can only stamp that
  // nonce onto its scripts when a page renders per request; a prerendered static page
  // (e.g. /login) would ship nonce-less scripts that the browser blocks, killing hydration.
  await connection();
  return (
    <html lang="en">
      <body className="font-sans antialiased">
        {children}
        <PwaRuntime />
      </body>
    </html>
  );
}
