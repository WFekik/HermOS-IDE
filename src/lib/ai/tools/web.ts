/**
 * Agent web tools: DuckDuckGo search and SSRF-gated http_fetch with
 * bounded reads, per-hop redirect re-validation, and HTML-to-text
 * conversion.
 */
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { assertUrlAllowed, checkUrlHost, getSsrfDispatcher } from "@/lib/ssrf";

export const MAX_HTTP_BYTES = 2_000_000;
export const MAX_HTTP_TEXT = 8000;
/**
 * Redirect cap for the agent `http_fetch` web-browsing tool. Intentionally
 * deeper than PROVIDER_MAX_REDIRECTS (see ssrf-fetch.ts): real-world sites
 * chain through trackers, consent walls, and shorteners. No credential
 * headers are ever sent on this path, so the extra hops carry no auth-leak
 * risk. Both caps live at their single sources — do not add a third literal.
 */
export const AGENT_WEB_MAX_REDIRECTS = 10;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export async function realWebSearch(query: string): Promise<SearchHit[]> {
  return duckDuckGoSearch(query);
}

export async function duckDuckGoSearch(query: string): Promise<SearchHit[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    // Route through the SSRF dispatcher and bound the body like every other
    // outbound fetch: fetchWithSsrf re-validates each redirect hop (no
    // unvalidated `redirect: "follow"`), and readBounded caps the HTML at
    // MAX_HTTP_BYTES so a hostile response cannot buffer unbounded memory.
    const resp = await fetchWithSsrf(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: controller.signal,
    }, AGENT_WEB_MAX_REDIRECTS);
    if (!resp.ok) {
      throw new Error(`DuckDuckGo returned ${resp.status}`);
    }
    const buf = await readBounded(resp, MAX_HTTP_BYTES);
    return parseDuckDuckGoHtml(buf.toString("utf8")).slice(0, 5);
  } finally {
    clearTimeout(timer);
  }
}

export function parseDuckDuckGoHtml(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  // DuckDuckGo HTML result blocks look like:
  //   <a class="result__a" href="...">Title</a>
  //   <a class="result__snippet" ...>Snippet</a>
  const linkRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snipRe =
    /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = snipRe.exec(html)) !== null) {
    snippets.push(stripHtml(m[1]).trim());
  }
  let i = 0;
  while ((m = linkRe.exec(html)) !== null) {
    let href = m[1];
    // DuckDuckGo wraps URLs in a redirect like //duckduckgo.com/l/?uddg=<encoded>
    const uddg = href.match(/uddg=([^&]+)/);
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        /* keep raw */
      }
    }
    const title = stripHtml(m[2]).trim();
    if (!title || !href) continue;
    hits.push({
      title: title.slice(0, 300),
      url: href,
      snippet: (snippets[i] || "").slice(0, 600),
    });
    i++;
    if (hits.length >= 5) break;
  }
  return hits;
}

export function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export async function realHttpFetch(
  url: string,
): Promise<{ url: string; status: number; contentType: string; text: string }> {
  // SSRF guard: scheme + host policy, re-checked on every redirect hop.
  const blocked = await checkUrlHost(url);
  if (blocked) throw new Error(blocked);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    let current = url;
    let hops = 0;
    for (;;) {
      const hopBlocked = await checkUrlHost(current);
      if (hopBlocked) throw new Error(hopBlocked);
      const resp = await fetch(current, {
        redirect: "manual",
        signal: controller.signal,
        dispatcher: getSsrfDispatcher(),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/json,text/plain,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      } as RequestInit);
      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get("location");
        try {
          await resp.body?.cancel();
        } catch {
          /* ignore */
        }
        if (!location) throw new Error("Redirect without a Location header.");
        if (++hops > AGENT_WEB_MAX_REDIRECTS) throw new Error("Too many redirects.");
        try {
          current = new URL(location, current).toString();
        } catch {
          throw new Error("Invalid redirect location.");
        }
        continue;
      }
      const contentType = resp.headers.get("content-type") || "application/octet-stream";
      // Stream-capable size check: read up to MAX_HTTP_BYTES+1 to detect overflow.
      const buf = await readBounded(resp, MAX_HTTP_BYTES + 1);
      if (buf.length > MAX_HTTP_BYTES) {
        throw new Error(`Response too large (>${MAX_HTTP_BYTES} bytes).`);
      }
      const raw = buf.toString("utf8");
      let text = raw;
      if (contentType.includes("html")) {
        text = htmlToText(raw);
      }
      if (text.length > MAX_HTTP_TEXT) {
        text = text.slice(0, MAX_HTTP_TEXT) + "\n…[content truncated]";
      }
      return { url: current, status: resp.status, contentType, text };
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function readBounded(resp: Response, max: number): Promise<Buffer> {
  if (!resp.body) {
    const text = await resp.text();
    return Buffer.from(text.slice(0, max), "utf8");
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > max) {
      chunks.push(value.slice(0, max - (total - value.length)));
      break;
    }
    chunks.push(value);
  }
  try {
    reader.releaseLock();
  } catch {
    /* ignore */
  }
  return Buffer.concat(chunks);
}

export function htmlToText(html: string): string {
  let s = html;
  // Drop scripts and styles entirely.
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  // Turn block-level tags into newlines.
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|br|ul|ol)>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  // Strip the rest of the tags.
  s = s.replace(/<[^>]*>/g, " ");
  // Decode entities.
  s = s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  // Collapse whitespace.
  s = s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return s;
}
