import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Lastrivon ERP",
  description: "Smart Manufacturing Suite — Lastrivon ERP",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
