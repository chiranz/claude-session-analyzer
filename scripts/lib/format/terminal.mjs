/**
 * Terminal output helpers: column-aligned tables and timestamp formatting.
 * No business logic — just turns plain data into strings the CLI prints.
 */

/** Visible width, tolerant of the `…` ellipsis and normal text (no ANSI here). */
function width(s) {
  return [...String(s)].length;
}

/**
 * Render a fixed-width table.
 * @param {string[]} headers
 * @param {Array<Array<string|number>>} rows
 * @param {{ align?: Array<'left'|'right'> }} [opts]
 * @returns {string}
 */
export function table(headers, rows, opts = {}) {
  const align = opts.align ?? headers.map(() => "left");
  const cols = headers.length;
  const widths = headers.map((h, i) => {
    let w = width(h);
    for (const row of rows) w = Math.max(w, width(row[i] ?? ""));
    return w;
  });

  const pad = (val, i) => {
    const s = String(val ?? "");
    const gap = widths[i] - width(s);
    if (gap <= 0) return s;
    return align[i] === "right" ? " ".repeat(gap) + s : s + " ".repeat(gap);
  };

  const line = (cells) =>
    cells.map((c, i) => pad(c, i)).join("  ").replace(/\s+$/, "");

  const out = [];
  out.push(line(headers));
  out.push(widths.map((w) => "─".repeat(w)).join("  "));
  for (const row of rows) out.push(line(row.slice(0, cols)));
  return out.join("\n");
}

/**
 * Compact local-time stamp like `Jun 29 05:35` from an ISO timestamp.
 * Returns "—" for missing/invalid input.
 */
export function shortTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const mon = d.toLocaleString("en-US", { month: "short" });
  const day = String(d.getDate()).padStart(2, " ");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mon} ${day} ${hh}:${mm}`;
}

/** ISO timestamp trimmed to whole seconds: `2026-06-29T05:28:05`. "—" if absent. */
export function isoSeconds(iso) {
  if (!iso) return "—";
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(iso);
  return m ? m[1] : iso;
}

/** Compact token count: 1234 → "1.2k", 980 → "980", 0/undefined → "—". */
export function ktok(n) {
  if (!n || n < 0) return "—";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Short session id for display: first 8 chars + ellipsis. */
export function shortId(sessionId) {
  if (!sessionId) return "";
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId;
}
