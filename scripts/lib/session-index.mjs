/**
 * Discover and summarize the sessions in a Claude project folder, so they can
 * be listed without memorizing UUID filenames (spec §6.2).
 *
 * Pure-ish: takes a project directory path, reads files, returns plain data.
 * One pass per session JSONL; reads only the fields the index needs.
 */

import fs from "node:fs";
import path from "node:path";

/** Normalize whitespace and cap length with an ellipsis (spec §9). */
export function truncate(s, n = 120) {
  if (!s) return "";
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length <= n ? t : `${t.slice(0, n)}…`;
}

/** Count `subagents/agent-*.meta.json` for a session (spec index field). */
function countSubAgents(projectDir, sessionId) {
  const subDir = path.join(projectDir, sessionId, "subagents");
  try {
    return fs.readdirSync(subDir).filter((f) => f.endsWith(".meta.json")).length;
  } catch {
    return 0;
  }
}

/**
 * Summarize one session JSONL. Single pass collecting:
 *  - firstPrompt: first typed user message (string content)
 *  - mainLoops:   distinct requestId count
 *  - lastActive:  latest event timestamp
 *  - gitBranch:   from the first event that carries one
 */
export function summarizeSession(projectDir, fileName) {
  const sessionId = fileName.replace(/\.jsonl$/, "");
  const filePath = path.join(projectDir, fileName);

  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const requestIds = new Set();
  let firstPrompt = null;
  let gitBranch = null;
  let lastActive = null;
  let created = null;
  let mtimeFallback = null;

  for (const line of content.split("\n")) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // tolerate a stray bad line during listing; full parse errors surface elsewhere
    }

    if (e.requestId) requestIds.add(e.requestId);
    if (e.timestamp && (lastActive === null || e.timestamp > lastActive)) lastActive = e.timestamp;
    if (e.timestamp && (created === null || e.timestamp < created)) created = e.timestamp;
    if (gitBranch === null && typeof e.gitBranch === "string" && e.gitBranch) gitBranch = e.gitBranch;

    if (
      firstPrompt === null &&
      e.type === "user" &&
      !e.isMeta &&
      e.promptSource === "typed" &&
      typeof e.message?.content === "string"
    ) {
      firstPrompt = e.message.content;
    }
  }

  if (lastActive === null || created === null) {
    try {
      mtimeFallback = fs.statSync(filePath).mtime.toISOString();
    } catch {
      /* ignore */
    }
  }

  return {
    sessionId,
    file: filePath,
    firstPrompt: firstPrompt ?? null,
    mainLoops: requestIds.size,
    subAgents: countSubAgents(projectDir, sessionId),
    lastActive: lastActive ?? mtimeFallback,
    created: created ?? mtimeFallback,
    gitBranch,
  };
}

/**
 * Index all sessions in a project folder, most-recently-active first.
 *
 * @param {string} projectDir  resolved Claude project folder
 * @param {{ search?: string, since?: string, limit?: number }} [opts]
 * @returns {Array} session summaries
 */
export function indexSessions(projectDir, opts = {}) {
  let files;
  try {
    files = fs.readdirSync(projectDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }

  let sessions = files
    .map((f) => summarizeSession(projectDir, f))
    .filter(Boolean);

  // Assign a STABLE handle: number by creation order (oldest = 1) so a session
  // keeps its number forever, even as activity reshuffles the display. Done
  // before any filtering so numbers are absolute, not relative to a filter.
  [...sessions]
    .sort((a, b) => String(a.created ?? "").localeCompare(String(b.created ?? "")))
    .forEach((s, i) => {
      s.num = i + 1;
    });

  // Display newest-first; nulls sort last.
  sessions.sort((a, b) => String(b.lastActive ?? "").localeCompare(String(a.lastActive ?? "")));

  if (opts.search) {
    const q = opts.search.toLowerCase();
    sessions = sessions.filter((s) => (s.firstPrompt ?? "").toLowerCase().includes(q));
  }

  if (opts.since) {
    const cutoff = parseSince(opts.since);
    if (cutoff) sessions = sessions.filter((s) => s.lastActive && new Date(s.lastActive) >= cutoff);
  }

  if (typeof opts.limit === "number" && opts.limit >= 0) {
    sessions = sessions.slice(0, opts.limit);
  }

  return sessions;
}

/**
 * Select a single session for the report commands (spec §5, §9.5–9.6).
 *
 * `selector` (from -s/--session) is either the stable session number shown in
 * `agent-analyzer ls` (a plain integer, assigned by creation order) or a partial-UUID
 * prefix. A bare integer matches by number; anything with a non-digit is a
 * prefix. `latest` falls back to the newest session.
 *
 * @returns {{ ok: true, session, sessions }}
 *        | {{ ok: false, code, ...detail }}
 */
export function selectSession(projectDir, { selector, latest } = {}) {
  return selectFromSessions(indexSessions(projectDir), { selector, latest });
}

/**
 * The provider-agnostic half of selectSession: same rules, but against an
 * already-built session list. Codex indexes sessions by recorded cwd rather
 * than by an encoded folder, so it supplies its own list and reuses this.
 */
export function selectFromSessions(sessions, { selector, latest } = {}) {
  if (sessions.length === 0) return { ok: false, code: "NO_SESSIONS" };

  if (selector !== undefined && selector !== null && selector !== "") {
    const value = String(selector);
    if (/^\d+$/.test(value)) {
      // Match the STABLE creation-order number shown in `agent-analyzer ls`, not a row position.
      const match = sessions.find((s) => s.num === Number(value));
      if (!match) return { ok: false, code: "INDEX_OUT_OF_RANGE", value, max: sessions.length };
      return { ok: true, session: match, sessions };
    }
    const matches = sessions.filter((s) => s.sessionId.startsWith(value));
    if (matches.length === 1) return { ok: true, session: matches[0], sessions };
    if (matches.length === 0) {
      return {
        ok: false,
        code: "NOT_FOUND",
        value,
        available: sessions.map((s) => s.sessionId.slice(0, 8)),
      };
    }
    return {
      ok: false,
      code: "AMBIGUOUS_SESSION",
      value,
      matches: matches.map((s) => s.sessionId.slice(0, 8)),
    };
  }

  if (latest) return { ok: true, session: sessions[0], sessions };
  return { ok: false, code: "NO_SELECTION" };
}

/** Parse a `--since` window: `7d`, `24h`, or an ISO date. Returns a Date or null. */
export function parseSince(value, now = new Date()) {
  if (!value) return null;
  const rel = /^(\d+)([dh])$/.exec(value.trim());
  if (rel) {
    const n = Number(rel[1]);
    const ms = rel[2] === "d" ? n * 86400000 : n * 3600000;
    return new Date(now.getTime() - ms);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
