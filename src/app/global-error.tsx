"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("GLOBAL_ERROR:", error);
  }, [error]);

  return (
    <html lang="en" style={{ colorScheme: "dark" }}>
      <body style={{ background: "#111c19", color: "#e6ecea", margin: 0, fontFamily: "system-ui, sans-serif" }}>
        <div className="tpe-landing-shell" style={{ minBlockSize: "100dvh", display: "grid", placeItems: "center", textAlign: "center", padding: "24px" }}>
          <main className="tpe-landing-main" style={{ display: "grid", gap: "16px", justifyItems: "center" }}>
            <h1 className="tpe-landing-title">Institutional Engine Fault</h1>
            <p className="tpe-landing-subtitle">
              {error.message || "A critical application boundary error occurred."}
            </p>
            <button
              type="button"
              onClick={reset}
              className="tpe-landing-cta"
              style={{ cursor: "pointer", padding: "10px 20px", border: "1px solid #d4af37", borderRadius: "8px", background: "transparent", color: "#d4af37" }}
            >
              Reload Application
            </button>
          </main>
        </div>
      </body>
    </html>
  );
}
