"use client";

import * as React from "react";

/**
 * Global error boundary that replaces the root layout when an error escapes
 * the <App> tree (Next.js docs: global-error.tsx). It must contain its own
 * <html> and <body> tags, and must stay dependency-free — no providers, no
 * styling framework imports, no context reads — so it renders even if the
 * styling/app shell itself threw.
 */
export default function GlobalError({
  error,
  reset,
  retry,
}: {
  error: (Error & { digest?: string }) | unknown;
  reset?: () => void;
  retry?: () => void;
}) {
  const attemptsRef = React.useRef(0);
  const digest =
    error && typeof error === "object" && "digest" in error && typeof (error as { digest?: unknown }).digest === "string"
      ? (error as { digest: string }).digest
      : undefined;

  React.useEffect(() => {
    console.error("[Global Error Boundary]:", error);
  }, [error]);

  const handleReset = React.useCallback(() => {
    attemptsRef.current += 1;
    const recover = retry ?? reset;
    if (attemptsRef.current > 3 || !recover) {
      window.location.reload();
      return;
    }
    recover();
  }, [retry, reset]);

  return (
    <html lang="en" suppressHydrationWarning>
      <body className="hermos-ge-body">
        <title>HermOS IDE — Error</title>
        <style>{`
          .hermos-ge-body {
            margin: 0;
            background-color: #ffffff;
            color: #09090b;
            color-scheme: light dark;
          }
          .hermos-ge-card {
            max-width: 480px;
            width: 100%;
            border-radius: 12px;
            border: 1px solid #e4e4e7;
            background-color: #ffffff;
            padding: 28px;
            text-align: center;
          }
          .hermos-ge-muted { color: #71717a; }
          .hermos-ge-btn-primary {
            border: 1px solid #18181b;
            background-color: #18181b;
            color: #fafafa;
          }
          .hermos-ge-btn-secondary {
            border: 1px solid #d4d4d8;
            background-color: transparent;
            color: inherit;
          }
          @media (prefers-color-scheme: dark) {
            .hermos-ge-body { background-color: #0a0a0b; color: #fafafa; }
            .hermos-ge-card { border-color: #27272a; background-color: #111113; }
            .hermos-ge-muted { color: #a1a1aa; }
            .hermos-ge-btn-primary { border-color: #fafafa; background-color: #fafafa; color: #09090b; }
            .hermos-ge-btn-secondary { border-color: #3f3f46; }
          }
        `}</style>
        <div
          style={{
            minHeight: "100vh",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "24px",
            fontFamily:
              "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
          }}
        >
          <div className="hermos-ge-card">
            <div style={{ display: "flex", justifyContent: "center", marginBottom: "12px" }}>
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
                <path d="M12 9v4" />
                <path d="M12 17h.01" />
              </svg>
            </div>
            <h1
              style={{
                fontSize: "17px",
                fontWeight: 600,
                margin: "0 0 8px",
                letterSpacing: "-0.01em",
              }}
            >
              Something went wrong
            </h1>
            <p
              className="hermos-ge-muted"
              style={{
                fontSize: "13px",
                lineHeight: 1.6,
                margin: "0 0 16px",
              }}
            >
              An unrecoverable application error occurred. You can try to
              recover by clicking the button below, or reload HermOS to start
              fresh.
            </p>
            {digest ? (
              <p
                className="hermos-ge-muted"
                style={{
                  fontSize: "11px",
                  fontFamily:
                    "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace",
                  margin: "0 0 16px",
                }}
              >
                Error digest: {digest}
              </p>
            ) : null}
            <div style={{ display: "flex", gap: "8px", justifyContent: "center" }}>
              <button
                type="button"
                onClick={handleReset}
                className="hermos-ge-btn-primary"
                style={{
                  borderRadius: "8px",
                  padding: "8px 14px",
                  fontSize: "13px",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                Try again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="hermos-ge-btn-secondary"
                style={{
                  borderRadius: "8px",
                  padding: "8px 14px",
                  fontSize: "13px",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                Reload application
              </button>
            </div>
          </div>
        </div>
      </body>
    </html>
  );
}