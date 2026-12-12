/**
 * Classification of browser target URLs shared by the headless automation
 * driver and the live CDP relay.
 */

/**
 * Browser-owned chrome pages — Edge/Chrome new tab and the MSN new-tab feed.
 *
 * The engine surfaces these on its own: when the browser process dies the
 * automation daemon relaunches it and Edge opens its new-tab page, which the
 * daemon then binds the session to. These pages are never a document the user
 * asked HermOS to open, so a session landing on one means its tab binding was
 * lost rather than that the user navigated there.
 */
export function isBrowserChromePageUrl(url: string | undefined | null): boolean {
  const trimmed = url?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("edge://newtab") ||
    lower.startsWith("chrome://newtab") ||
    lower.startsWith("chrome://new-tab-page") ||
    lower.startsWith("edge://welcome") ||
    lower.startsWith("edge://crash") ||
    // Chromium parks a failed navigation on its error document; the session
    // must treat that as "not on a user page" and restore the previous tab.
    lower.startsWith("chrome-error:") ||
    lower.startsWith("edge-error:")
  ) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "ntp.msn.com" || host.endsWith(".ntp.msn.com");
  } catch {
    return false;
  }
}

/**
 * True when a URL means "the session is not on a user page": browser chrome
 * pages plus the blank document the daemon uses before a page is attached.
 */
export function isBrowserInternalPageUrl(url: string | undefined | null): boolean {
  const trimmed = url?.trim().toLowerCase();
  if (!trimmed) return false;
  return trimmed === "about:blank" || isBrowserChromePageUrl(url);
}
