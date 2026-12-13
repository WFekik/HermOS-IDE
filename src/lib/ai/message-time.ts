/**
 * Local-time anchors for model-visible transcripts.
 *
 * An agent cannot answer "how long ago did that build start" or order a long
 * tool session without timestamps, and models have no clock of their own. Every
 * user turn and tool result therefore carries a fixed-width local marker, and
 * the system prompt states the current local time and zone.
 *
 * The marker format is stable (`YYYY-MM-DD HH:mm`) so repeated serializations
 * of the same history are byte-identical — prompt caches stay valid across
 * agent iterations and requests.
 */

const MARKER_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\s/;

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** `YYYY-MM-DD HH:mm` in server-local time, or null for a missing/invalid date. */
export function formatMessageTime(date?: Date | null): string | null {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Human-readable current time with the IANA zone, e.g. `Sun, Dec 13, 2026, 02:32 PM PST (Europe/Paris)`. */
export function formatCurrentTime(date: Date = new Date()): string {
  const formatted = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
  let zone = "";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    /* keep the abbreviation only */
  }
  return zone ? `${formatted} (${zone})` : formatted;
}

/**
 * Prefixes model-visible content with its local timestamp. Compaction markers
 * and synthetic summaries are already anchored and are left untouched; the
 * transform is idempotent so a re-serialized message never gains two markers.
 */
export function withTimeMarker(content: string, date?: Date | null): string {
  if (!content || MARKER_RE.test(content)) return content;
  if (content.startsWith("<context_summary")) return content;
  const stamp = formatMessageTime(date);
  return stamp ? `[${stamp}] ${content}` : content;
}
