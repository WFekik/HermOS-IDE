import { NextRequest, NextResponse } from "next/server";
import { getClientIp, withRateLimit } from "@/lib/rate-limit";
import { audit, enforceLoopbackNetworkGate } from "@/app/api/_lib/helpers";
import { completeOpenRouterCallback } from "@/lib/ai/openrouter-auth";

export const dynamic = "force-dynamic";

function htmlPage(title: string, body: string, status: number): NextResponse {
  const safeTitle = title.replace(/[<>&"']/g, "");
  const safeBody = body.replace(/[<>&"']/g, (ch) => {
    switch (ch) {
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "&": return "&amp;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #0b0d10; color: #f3f4f6; }
  main { max-width: 420px; padding: 28px; border: 1px solid #27272a; border-radius: 12px; background: #14171c; text-align: center; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 14px; color: #a1a1aa; margin: 0; line-height: 1.5; }
</style>
</head>
<body>
<main>
  <h1>${safeTitle}</h1>
  <p>${safeBody}</p>
</main>
</body>
</html>`;
  return new NextResponse(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * GET /api/providers/openrouter/callback — handles OpenRouter OAuth PKCE redirect.
 * Authorized via the single-use CSPRNG `state` bound to the initiating userId
 * (no cookie or instance token required because the system browser completes
 * the redirect; loopback bind/Host/remote-IP policy still applies).
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const blocked = enforceLoopbackNetworkGate(req);
    if (blocked) {
      return htmlPage(
        "OpenRouter sign-in failed",
        "This callback must come from the local HermOS app.",
        blocked.status,
      );
    }

    const limited = await withRateLimit(req, "openrouter-callback", {
      capacity: 20,
      refillPerSec: 20 / 60,
    });
    if (limited) return limited;

    const state = req.nextUrl.searchParams.get("state") ?? "";
    const code = req.nextUrl.searchParams.get("code") ?? "";

    if (!state || !code) {
      return htmlPage(
        "Sign-in cancelled",
        "Missing authorization parameters from OpenRouter. Close this tab and try again in HermOS.",
        400,
      );
    }

    const result = await completeOpenRouterCallback(state, code);
    if (!result.ok) {
      return htmlPage("OpenRouter sign-in failed", result.error, 400);
    }

    await audit(
      result.userId,
      "provider_key_save",
      "provider=openrouter via=oauth_pkce",
      getClientIp(req),
    );

    return htmlPage(
      "Connected to OpenRouter",
      "Your OpenRouter account is now linked to HermOS. You can close this tab and return to the app.",
      200,
    );
  } catch (err) {
    console.error(
      "[openrouter:callback]",
      err instanceof Error ? err.message : "unexpected callback error",
    );
    return htmlPage(
      "OpenRouter sign-in failed",
      "An unexpected error occurred while completing sign-in. Return to HermOS and try again.",
      500,
    );
  }
}
