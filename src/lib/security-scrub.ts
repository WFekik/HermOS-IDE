/** Pre-flight secret redaction for message history and system prompts sent to LLMs. */
import { scrubSensitiveSecrets } from "@/lib/sanitize-content";
import {
  DEFAULT_SECURITY_SETTINGS,
  type SecuritySettings,
} from "@/lib/security-types";

/** The minimal structural slice of an agent history row that can carry secrets. */
export interface ScrubMessageLike {
  content?: string | null;
  thinking?: string | null;
}

// Scrub results are a pure function of (text, custom regex); histories are
// re-scrubbed every agent iteration, so memoize by content hash instead of
// re-running six regex passes over the whole transcript each time. Entries
// store the source text and are verified on hit (hash-only identity would be
// probabilistic), and oversized strings skip the cache entirely so growing
// transcripts don't pin every historical version in memory.
const SCRUB_CACHE_MAX = 5000;
const SCRUB_CACHE_MAX_CHARS = 64 * 1024;
const scrubCache = new Map<string, { src: string; out: string }>();

function scrubCacheKey(text: string, customRegex?: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = (Math.imul(h2, 33) ^ code) | 0;
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${customRegex ?? ""}`;
}

/** Redact a single string according to security settings; preserves null/undefined. */
export function scrubString(
  value: string | null | undefined,
  settings: SecuritySettings = DEFAULT_SECURITY_SETTINGS,
): string | null | undefined {
  if (!value || !settings.autoScrubSecrets) return value;
  const cacheable = value.length <= SCRUB_CACHE_MAX_CHARS;
  const key = cacheable ? scrubCacheKey(value, settings.customRedactionRegex) : null;
  if (key) {
    const cached = scrubCache.get(key);
    if (cached !== undefined && cached.src === value) {
      // Refresh recency so hot history strings survive eviction.
      scrubCache.delete(key);
      scrubCache.set(key, cached);
      return cached.out;
    }
  }
  const result = scrubSensitiveSecrets(value, settings.customRedactionRegex);
  if (key) {
    if (scrubCache.size >= SCRUB_CACHE_MAX) {
      const evictCount = Math.max(1, Math.floor(scrubCache.size * 0.02));
      const iter = scrubCache.keys();
      for (let i = 0; i < evictCount; i++) {
        const k = iter.next().value;
        if (k === undefined) break;
        scrubCache.delete(k);
      }
    }
    scrubCache.set(key, { src: value, out: result });
  }
  return result;
}

/**
 * Redact message history rows for wire transmission. Returns original reference
 * if scrubbing is disabled or no changes occurred.
 */
export function scrubHistoryForWire<T extends ScrubMessageLike>(
  history: T[],
  settings: SecuritySettings = DEFAULT_SECURITY_SETTINGS,
): T[] {
  if (!settings.autoScrubSecrets || !Array.isArray(history) || history.length === 0) {
    return history;
  }
  let anyChanged = false;
  const next = history.map((row) => {
    const content = row.content == null ? row.content : scrubString(row.content, settings);
    const thinking = row.thinking == null ? row.thinking : scrubString(row.thinking, settings);
    if (content === row.content && thinking === row.thinking) return row;
    anyChanged = true;
    return { ...row, content, thinking };
  });
  return anyChanged ? next : history;
}

/** Redact a single free-form prompt string (e.g. system or compaction prompt). */
export function scrubPromptString(
  prompt: string | null | undefined,
  settings: SecuritySettings = DEFAULT_SECURITY_SETTINGS,
): string | null | undefined {
  return scrubString(prompt, settings);
}