"use client";

import Link from "next/link";
import { useEffect } from "react";

export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("ROUTE_ERROR:", error);
  }, [error]);

  return (
    <div className="tpe-landing-shell">
      <main className="tpe-landing-main">
        <div className="tpe-landing-copy">
          <h1 className="tpe-landing-title">Studio Fault</h1>
          <p className="tpe-landing-subtitle">
            {error.message || "An unexpected studio runtime error occurred."}
          </p>
        </div>

        <div className="tpe-nav-cluster">
          <button type="button" onClick={reset} className="tpe-landing-cta">
            Retry View
          </button>
          <Link href="/" className="tpe-landing-cta">
            Home
          </Link>
        </div>
      </main>
    </div>
  );
}
