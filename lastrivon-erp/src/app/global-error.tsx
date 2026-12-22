"use client";

/** Last-resort boundary when the root layout itself fails to render. */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "ui-sans-serif, system-ui, sans-serif", padding: 24 }}>
        <main style={{ maxWidth: 480, margin: "15vh auto", textAlign: "center" }}>
          <h1 style={{ fontSize: 20, fontWeight: 700, color: "#0f172a" }}>Lastrivon ERP could not start</h1>
          <p style={{ fontSize: 14, color: "#64748b" }}>
            An unexpected error interrupted the application shell. Your data was not changed.
          </p>
          {error.digest ? <p style={{ fontSize: 11, color: "#94a3b8" }}>Reference: {error.digest}</p> : null}
          <button
            type="button"
            onClick={() => reset()}
            style={{ marginTop: 12, padding: "8px 14px", borderRadius: 6, background: "#4f46e5", color: "#fff", fontSize: 14 }}
          >
            Reload
          </button>
        </main>
      </body>
    </html>
  );
}
