/**
 * Codex provider: reads OpenAI Codex "rollout" logs and presents them in the
 * same shape this tool already uses for Claude Code sessions.
 *
 * Two things differ fundamentally from Claude, and this file exists to absorb
 * both so nothing downstream has to care:
 *
 *  1. Storage layout. Codex writes `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`,
 *     organized by DATE, not by project. There is no encoded-path folder to look
 *     up, so "which sessions belong to this repo?" is answered by reading the
 *     `cwd` recorded in each file's first line (`session_meta`).
 *
 *  2. Record format. A rollout is a flat list of `{timestamp, type, payload}`
 *     envelopes with no `uuid`/`parentUuid`/`requestId`. We translate them into
 *     Claude-shaped events (a linear parent chain, one `requestId` per model
 *     call) so indexAgent / buildTranscript / buildFullPromptForTurn / the web UI
 *     all work on Codex data without modification.
 *
 * Loop definition: Codex emits one `token_count` event per model API call, right
 * after that call's output is recorded. So one "loop" = one contiguous run of
 * assistant-produced records (reasoning / message / function_call / …), with the
 * usage from the `token_count` that closes it. This matches Claude's "one
 * requestId = one LLM call" exactly.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { indexAgent, extractPromptsFromEvents, truncate } from "../session-loader.mjs";
import { selectFromSessions, parseSince } from "../session-index.mjs";

// ── locations ───────────────────────────────────────────────────────────────

/** `~/.codex` unless CODEX_HOME overrides it (Codex's own convention). */
export function codexHome(env = process.env) {
  if (env.CODEX_HOME) return path.resolve(env.CODEX_HOME);
  return path.join(os.homedir(), ".codex");
}

/** `<codexHome>/sessions` — the date-partitioned rollout tree. */
export function sessionsRoot(env = process.env) {
  return path.join(codexHome(env), "sessions");
}

/** `<codexHome>/archived_sessions` — same format, user-archived threads. */
export function archivedRoot(env = process.env) {
  return path.join(codexHome(env), "archived_sessions");
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Every rollout file under the sessions tree (recursive, since the tree is
 * partitioned YYYY/MM/DD) plus archived sessions, which are the same format.
 */
export function listRolloutFiles(env = process.env) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      // Guard against a pathological tree; the real layout is 3 levels deep.
      if (e.isDirectory() && depth < 6) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(sessionsRoot(env), 0);
  walk(archivedRoot(env), 0);
  return out;
}

// ── session_meta (first line) ───────────────────────────────────────────────

/**
 * Read just the head of a rollout to learn its cwd/id/git without parsing the
 * whole file. `session_meta` is always the first record, but we scan a few lines
 * so a stray leading record in an older CLI version doesn't defeat us.
 */
export function readSessionMeta(file, { maxLines = 5 } = {}) {
  let head;
  try {
    // Rollout first lines can be large (base_instructions is inlined), so read a
    // generous but bounded chunk rather than the entire multi-MB file.
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(512 * 1024);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, bytes).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }

  const lines = head.split("\n");
  for (let i = 0; i < Math.min(lines.length, maxLines); i++) {
    const line = lines[i];
    if (!line || line.indexOf('"session_meta"') === -1) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      // A truncated final line just means our read window ended mid-record.
      continue;
    }
    if (rec?.type === "session_meta") return { ...(rec.payload ?? {}), _timestamp: rec.timestamp };
  }
  return null;
}

// The cwd of a rollout never changes once written, so cache by path+mtime. This
// keeps `serve`'s per-request project scans cheap across hundreds of sessions.
const metaCache = new Map(); // file → { mtimeMs, meta }

function cachedMeta(file) {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.meta;
  const meta = readSessionMeta(file);
  metaCache.set(file, { mtimeMs, meta });
  return meta;
}

// ── project resolution ──────────────────────────────────────────────────────

/**
 * Which real directory does this rollout belong to? `session_meta.cwd` is
 * authoritative; `turn_context.cwd` repeats it per turn.
 */
function rolloutCwd(file) {
  const meta = cachedMeta(file);
  const cwd = meta?.cwd;
  return typeof cwd === "string" && cwd ? path.resolve(cwd) : null;
}

/** Does `target` sit at or inside `base`? */
function within(target, base) {
  return target === base || target.startsWith(base + path.sep);
}

/**
 * Resolve the "project" for a working directory. Codex has no per-project
 * folder, so a project IS a real filesystem path; we return the deepest recorded
 * cwd that contains the requested directory (or the directory itself when
 * sessions were recorded in a subdirectory of it).
 *
 * Resolution order:
 *   1. opts.project                    explicit override (--project)
 *   2. CODEX_ANALYZER_PROJECT_DIR      env override
 *   3. a recorded cwd equal to cwd, or an ancestor of it (deepest wins)
 *   4. cwd is an ancestor of recorded cwds (a repo root above the session dirs)
 */
export function resolveProject(opts = {}) {
  const env = opts.env ?? process.env;
  const root = sessionsRoot(env);
  const requested = path.resolve(opts.project ?? env.CODEX_ANALYZER_PROJECT_DIR ?? opts.cwd ?? process.cwd());
  const explicit = !!(opts.project || env.CODEX_ANALYZER_PROJECT_DIR);

  const files = listRolloutFiles(env);
  const cwds = new Set();
  for (const f of files) {
    const c = rolloutCwd(f);
    if (c) cwds.add(c);
  }

  const done = (projectPath, method) => ({
    ok: true,
    // For Codex the "project dir" IS the real path — there is no encoded folder.
    projectDir: projectPath,
    projectPath,
    projectRoot: root,
    method,
    sessions: indexSessions(projectPath, {}, env).length,
  });

  if (!isDir(root)) {
    return {
      ok: false,
      code: "PROJECT_NOT_FOUND",
      cwd: requested,
      root,
      tried: ["codex sessions root missing"],
    };
  }

  // Exact match, then nearest recorded ancestor (deepest first).
  const ancestors = [...cwds].filter((c) => within(requested, c)).sort((a, b) => b.length - a.length);
  if (ancestors.length) {
    const hit = ancestors[0];
    return done(hit, hit === requested ? "session_meta.cwd match" : "session_meta.cwd (parent of cwd)");
  }

  // The requested path may be a repo root that contains recorded session cwds.
  const descendants = [...cwds].filter((c) => within(c, requested));
  if (descendants.length) return done(requested, "session_meta.cwd (below cwd)");

  if (explicit) {
    return { ok: false, code: "PROJECT_NOT_FOUND", cwd: requested, root, tried: [`session_meta.cwd match for ${requested}`] };
  }

  return {
    ok: false,
    code: "PROJECT_NOT_FOUND",
    cwd: requested,
    root,
    tried: ["session_meta.cwd match", "parent directories", "subdirectories"],
  };
}

// ── session index ───────────────────────────────────────────────────────────

/** First user-facing prompt text out of a `user_message` / user `message` record. */
function payloadText(payload) {
  if (typeof payload?.message === "string") return payload.message;
  const c = payload?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => (typeof b === "string" ? b : b.text ?? b.input_text ?? ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Summarize one rollout without translating it: first prompt, model-call count,
 * activity window, branch. One pass, tolerant of unknown/partial records so old
 * CLI versions still list.
 */
export function summarizeSession(file) {
  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }

  const meta = cachedMeta(file);
  let lastActive = null;
  let created = null;
  let model = null;

  const records = [];
  for (const line of content.split("\n")) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    // A line can parse to a non-object (`null`, a number); skip those rather
    // than letting a property access throw out of the whole listing.
    if (!rec || typeof rec !== "object") continue;
    records.push(rec);

    const ts = rec.timestamp;
    if (ts && (lastActive === null || ts > lastActive)) lastActive = ts;
    if (ts && (created === null || ts < created)) created = ts;
    if (rec.type === "turn_context" && !model && typeof rec.payload?.model === "string") {
      model = rec.payload.model;
    }
  }

  // Count loops through the same translation the session view uses, so the
  // number in `ls` can never disagree with what opening the session shows.
  // (Codex re-emits duplicate and usage-free `token_count` events, so counting
  // those directly over-reports — by ~30% across a real corpus.)
  const events = translateRollout(records);
  const mainLoops = events.reduce((n, e) => n + (e.type === "assistant" ? 1 : 0), 0);
  const firstPrompt =
    events.find((e) => e.type === "user" && e.promptSource === "typed")?.message?.content ?? null;

  let mtimeFallback = null;
  if (lastActive === null || created === null) {
    try {
      mtimeFallback = fs.statSync(file).mtime.toISOString();
    } catch {
      /* ignore */
    }
  }

  return {
    sessionId: meta?.session_id ?? path.basename(file, ".jsonl"),
    file,
    firstPrompt: typeof firstPrompt === "string" && firstPrompt ? firstPrompt : null,
    mainLoops,
    // Codex records no sub-agent transcripts, so there is nothing to count.
    subAgents: 0,
    lastActive: lastActive ?? mtimeFallback,
    created: created ?? meta?._timestamp ?? mtimeFallback,
    gitBranch: meta?.git?.branch ?? null,
    model,
    cwd: meta?.cwd ?? null,
    cliVersion: meta?.cli_version ?? null,
  };
}

// Summaries are pure functions of file content, so cache them by mtime. Without
// this, `serve` re-read and re-parsed every rollout in the project on every API
// request (~250 ms per click on a large project).
const summaryCache = new Map(); // file → { mtimeMs, summary }

function cachedSummary(file) {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const hit = summaryCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.summary;
  const summary = summarizeSession(file);
  summaryCache.set(file, { mtimeMs, summary });
  return summary;
}

/**
 * Index the Codex sessions belonging to `projectDir` (a real path), newest
 * activity first, with stable creation-order numbers — same contract as the
 * Claude indexer so `ls` and the web UI are identical.
 */
export function indexSessions(projectDir, opts = {}, env = process.env) {
  const target = projectDir ? path.resolve(projectDir) : null;

  const files = listRolloutFiles(env).filter((f) => {
    if (!target) return true;
    const c = rolloutCwd(f);
    if (!c) return false;
    // Include sessions run in this dir, in a subdirectory of it, or in an
    // ancestor that contains it (matching resolveProject's notion of a project).
    return within(c, target) || within(target, c);
  });

  let sessions = files.map((f) => cachedSummary(f)).filter(Boolean);

  [...sessions]
    .sort((a, b) => String(a.created ?? "").localeCompare(String(b.created ?? "")))
    .forEach((s, i) => {
      s.num = i + 1;
    });

  sessions.sort((a, b) => String(b.lastActive ?? "").localeCompare(String(a.lastActive ?? "")));

  if (opts.search) {
    const q = opts.search.toLowerCase();
    sessions = sessions.filter((s) => (s.firstPrompt ?? "").toLowerCase().includes(q));
  }
  if (opts.since) {
    const cutoff = opts.since instanceof Date ? opts.since : parseSince(opts.since);
    if (cutoff) sessions = sessions.filter((s) => s.lastActive && new Date(s.lastActive) >= cutoff);
  }
  if (typeof opts.limit === "number" && opts.limit >= 0) sessions = sessions.slice(0, opts.limit);

  return sessions;
}

export function selectSession(projectDir, opts = {}) {
  return selectFromSessions(indexSessions(projectDir), opts);
}

// ── translation to Claude-shaped events ─────────────────────────────────────

/** Tool results: these close the model call they belong to. */
const OUTPUT_ITEMS = new Set(["function_call_output", "custom_tool_call_output", "tool_search_output"]);

/** Codex usage → Claude usage field names, keeping Codex's extra detail. */
function mapUsage(info) {
  const lu = info?.last_token_usage ?? null;
  if (!lu) return null;
  return {
    input_tokens: lu.input_tokens ?? 0,
    output_tokens: lu.output_tokens ?? 0,
    // Codex's cached_input_tokens are already counted inside input_tokens, unlike
    // Claude where cache reads are a separate bucket. Report them separately so
    // the UI's context math (input + cache_read + cache_create) stays correct.
    cache_read_input_tokens: lu.cached_input_tokens ?? 0,
    cache_creation_input_tokens: lu.cache_write_input_tokens ?? 0,
    reasoning_output_tokens: lu.reasoning_output_tokens ?? 0,
    total_tokens: lu.total_tokens ?? 0,
    model_context_window: info?.model_context_window ?? null,
  };
}

/**
 * Codex counts cached tokens *inside* input_tokens; Claude counts them beside it.
 * Subtract so the shared "context in" total (input + cache_read + cache_create)
 * doesn't double-count what the model actually read.
 */
function normalizeUsageForDisplay(usage) {
  if (!usage) return null;
  const cached = usage.cache_read_input_tokens ?? 0;
  const fresh = Math.max(0, (usage.input_tokens ?? 0) - cached);
  return { ...usage, input_tokens: fresh };
}

function argsToInput(raw) {
  if (raw == null) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : { value: parsed };
  } catch {
    return { raw: String(raw) };
  }
}

/**
 * Tool output is usually a plain string, but ~8% of the time it's an array of
 * content blocks. Flatten those to readable text, and never inline an
 * `input_image` — those carry multi-megabyte base64 data URIs (screenshots from
 * computer-use runs) that would swamp the transcript and the context view.
 */
function outputToText(payload) {
  const out = payload?.output;
  if (typeof out === "string") return out;
  if (out == null) return "";

  if (Array.isArray(out)) {
    return out
      .map((b) => {
        if (typeof b === "string") return b;
        if (b?.type === "input_image" || b?.image_url) return "[image omitted]";
        return b?.text ?? JSON.stringify(b);
      })
      .filter(Boolean)
      .join("\n");
  }

  if (typeof out === "object") {
    if (typeof out.content === "string") return out.content;
    return JSON.stringify(out, null, 2);
  }
  return String(out);
}

/**
 * Describe a web search. Codex records the intent under `action`, which is
 * either a query set (`{type:"search", queries:[…]}`) or a page fetch
 * (`{type:"open_page", url}`) — and older records carry no id or action at all.
 */
function searchActionToInput(payload) {
  const action = payload?.action ?? {};
  const queries = action.queries ?? (action.query ? [action.query] : null) ?? (payload?.query ? [payload.query] : null);
  const input = {};
  if (action.type) input.action = action.type;
  if (queries?.length) input.query = queries.join(" | ");
  if (action.url) input.url = action.url;
  return input;
}

/** Reasoning text, when Codex logged it in the clear (it usually doesn't). */
function reasoningText(payload) {
  const summary = payload?.summary;
  if (Array.isArray(summary) && summary.length) {
    const text = summary
      .map((s) => (typeof s === "string" ? s : s?.text ?? ""))
      .filter(Boolean)
      .join("\n\n");
    if (text) return text;
  }
  if (typeof payload?.text === "string" && payload.text) return payload.text;
  return null;
}

/**
 * Translate a Codex rollout into Claude-shaped events.
 *
 * Emits a strictly linear parent chain (`uuid`/`parentUuid`), one synthetic
 * `requestId` per model call, `tool_use` blocks for calls and `tool_result`
 * blocks for their outputs, and a `system` event carrying the verbatim
 * `base_instructions`. On compaction we RESTART the chain from the recorded
 * `replacement_history`, so a full-prompt view after a compact shows what the
 * model actually saw rather than the discarded history.
 */
export function translateRollout(records) {
  const events = [];
  let n = 0;
  let parentUuid = null;
  const uid = (kind) => `codex-${kind}-${++n}`;

  const push = (event) => {
    const uuid = event.uuid ?? uid("e");
    const full = { ...event, uuid, parentUuid };
    parentUuid = uuid;
    events.push(full);
    return full;
  };

  // Buffer for the model call currently being assembled.
  let call = null;
  let callSeq = 0;
  let currentModel = null;
  let baseInstructions = null;
  let pendingResults = [];
  let deferredInputs = [];
  // Tool-call ids already turned into a tool_use block, so telemetry events
  // don't synthesize a second copy of a call that was recorded properly.
  const emittedCallIds = new Set();
  // Does this session record searches as `web_search_call` items? If so those are
  // authoritative and the `web_search_end` events are only telemetry.
  const hasSearchCallRecords = records.some(
    (r) => r?.type === "response_item" && r.payload?.type === "web_search_call"
  );

  const flushResults = (timestamp) => {
    if (pendingResults.length) {
      push({
        type: "user",
        timestamp,
        message: { role: "user", content: pendingResults },
      });
      pendingResults = [];
    }
    for (const event of deferredInputs) push(event);
    deferredInputs = [];
  };

  /**
   * Inputs that arrive while a model call is still being assembled (a steering
   * message typed mid-call, or injected project context) belong to the NEXT
   * call, not this one. Holding them keeps the in-flight call open so the
   * `token_count` that follows can still attach its usage to it.
   */
  const pushOrDefer = (event) => {
    if (call) deferredInputs.push(event);
    else push(event);
  };

  const openCall = (timestamp) => {
    flushResults(timestamp);
    call = {
      requestId: `codex-call-${++callSeq}`,
      timestamp,
      blocks: [],
      // Searches already shown in this call, keyed by what was searched for —
      // Codex logs the same search under two record types with no shared id.
      searchSigs: new Map(),
    };
  };

  const closeCall = (usage, timestamp) => {
    if (!call) return;
    if (call.blocks.length || usage) {
      push({
        type: "assistant",
        requestId: call.requestId,
        timestamp: call.timestamp ?? timestamp,
        message: {
          id: call.requestId,
          role: "assistant",
          model: currentModel,
          stop_reason: call.blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
          usage: normalizeUsageForDisplay(usage),
          content: call.blocks,
        },
      });
    }
    call = null;
  };

  const addBlock = (block, timestamp) => {
    if (!call) openCall(timestamp);
    call.blocks.push(block);
  };

  for (const rec of records) {
    const type = rec?.type;
    const p = rec?.payload ?? {};
    const ts = rec?.timestamp ?? null;

    if (type === "session_meta") {
      const instructions = typeof p.base_instructions === "string" ? p.base_instructions : p.base_instructions?.text;
      if (instructions) {
        baseInstructions = instructions;
        push({ type: "system", subtype: "base_instructions", timestamp: ts, content: instructions });
      }
      continue;
    }

    if (type === "turn_context") {
      if (typeof p.model === "string") currentModel = p.model;
      continue;
    }

    if (type === "world_state") {
      // Project context Codex injects (AGENTS.md and friends) — real input the
      // model saw, so surface it as an attachment rather than dropping it.
      const state = p.state ?? {};
      const agents = state.agents_md;
      if (agents?.text) {
        pushOrDefer({
          type: "attachment",
          timestamp: ts,
          attachment: {
            type: "file",
            filename: path.join(agents.directory ?? "", "AGENTS.md"),
            content: { file: { filePath: path.join(agents.directory ?? "", "AGENTS.md"), content: agents.text } },
          },
        });
      }
      continue;
    }

    if (type === "compacted") {
      // Context was replaced. Restart the chain so downstream full-prompt
      // reconstruction reflects the post-compaction context exactly.
      closeCall(null, ts);
      pendingResults = [];
      deferredInputs = [];
      parentUuid = null;
      // Compaction replaces the conversation, not the system prompt — Codex
      // re-sends `base_instructions` on every request. Re-seed it so the
      // full-prompt view after a compact still shows (and sizes) the real
      // system prompt instead of silently dropping it.
      if (baseInstructions) {
        push({ type: "system", subtype: "base_instructions", timestamp: ts, content: baseInstructions });
      }
      push({
        type: "system",
        subtype: "compact_boundary",
        timestamp: ts,
        content: "[context compacted — history below is Codex's replacement_history]",
      });
      for (const item of p.replacement_history ?? []) {
        const role = item?.role;
        const text = payloadText(item);
        if (!text) continue;
        push({
          type: "user",
          timestamp: ts,
          isMeta: role !== "user",
          message: { role: "user", content: text },
        });
      }
      continue;
    }

    if (type === "response_item") {
      const pt = p.type;

      if (pt === "reasoning") {
        const text = reasoningText(p);
        addBlock({ type: "thinking", thinking: text ?? "", encrypted: !text }, ts);
        continue;
      }

      if (pt === "message") {
        const text = payloadText(p);
        if (!text) continue;
        if (p.role === "assistant") {
          addBlock({ type: "text", text }, ts);
        } else {
          // developer/user framing messages are inputs, not model output.
          pushOrDefer({
            type: "user",
            timestamp: ts,
            isMeta: p.role !== "user",
            message: { role: "user", content: text },
          });
        }
        continue;
      }

      if (pt === "agent_message") {
        const text = payloadText(p);
        if (text) addBlock({ type: "text", text }, ts);
        continue;
      }

      if (pt === "function_call" || pt === "custom_tool_call") {
        const id = p.call_id ?? p.id ?? uid("call");
        const input =
          pt === "custom_tool_call" ? { input: p.input ?? "" } : argsToInput(p.arguments);
        emittedCallIds.add(id);
        addBlock({ type: "tool_use", id, name: p.name ?? pt, input }, ts);
        continue;
      }

      if (pt === "web_search_call" || pt === "tool_search_call" || pt === "image_generation_call") {
        const input =
          pt === "web_search_call" ? searchActionToInput(p) : argsToInput(p.arguments ?? p.query);
        const id = p.call_id ?? p.id ?? uid("call");
        emittedCallIds.add(id);
        addBlock({ type: "tool_use", id, name: pt.replace(/_call$/, ""), input }, ts);

        // Remember what was searched for: the matching `web_search_end` event
        // shares no id with this record, so it is matched on content.
        if (pt === "web_search_call") call.searchSigs.set(JSON.stringify(input), id);
        continue;
      }

      if (OUTPUT_ITEMS.has(pt)) {
        // A tool result closes the model call it belongs to and becomes input to
        // the next one (exactly Claude's tool_use → tool_result ordering).
        const text = outputToText(p);
        pendingResults.push({
          type: "tool_result",
          tool_use_id: p.call_id ?? p.id ?? "unknown",
          content: text,
          is_error: /^patch rejected|^error\b/i.test(text.trim()),
        });
        continue;
      }

      continue; // ghost_snapshot and other bookkeeping items
    }

    if (type === "event_msg") {
      const pt = p.type;

      if (pt === "user_message") {
        const text = payloadText(p);
        // Codex logs a typed prompt TWICE: once as `response_item message
        // role=user` (the API payload) and again as this UI event. Promote the
        // existing chain entry to the typed prompt instead of pushing a copy, so
        // the full-prompt view doesn't show the user's message twice. The twin
        // may still be deferred if it arrived while a call was in flight.
        const twin = [...events, ...deferredInputs]
          .reverse()
          .slice(0, 4)
          .find((e) => e.type === "user" && e.message?.content === text);
        if (twin) {
          twin.isMeta = false;
          twin.promptSource = "typed";
          twin.promptId = p.turn_id ?? null;
          continue;
        }
        pushOrDefer({
          type: "user",
          timestamp: ts,
          isMeta: false,
          promptSource: "typed",
          promptId: p.turn_id ?? null,
          message: { role: "user", content: text },
        });
        continue;
      }

      if (pt === "agent_reasoning") {
        // Plaintext reasoning summary — the readable stand-in for Codex's
        // encrypted `reasoning` items.
        const text = typeof p.text === "string" ? p.text : payloadText(p);
        if (text) addBlock({ type: "thinking", thinking: text }, ts);
        continue;
      }

      if (pt === "token_count") {
        // Some token_count events carry `info: null` — they only report rate
        // limits, not a completed model call. Treating those as call boundaries
        // would split one loop in two and lose its usage, so skip them.
        const usage = mapUsage(p.info);
        if (usage) closeCall(usage, ts);
        continue;
      }

      if (pt === "web_search_end") {
        // This event duplicates a search that `web_search_call` records already
        // describe — but only some sessions write those, and the two records
        // share no id (web_search_call carries none), so they can't be matched
        // reliably one-by-one. Decide per session: when the authoritative call
        // records exist, this event only contributes results; otherwise it is
        // the sole record of the search and must stand in for it.
        const input = searchActionToInput(p);
        const sig = JSON.stringify(input);
        const results = Array.isArray(p.results) ? p.results : [];
        const body = results.map((r) => `- ${r.domain ?? ""} ${r.snippet ?? r.title ?? ""}`.trim()).join("\n");

        // The search ran as a real tool call, which brings its own output record.
        if (p.call_id && emittedCallIds.has(p.call_id)) continue;

        if (hasSearchCallRecords) {
          // A web_search_call item describes this search (already seen, or still
          // to come) — give it the results rather than adding a second entry.
          const alreadyEmitted = call?.searchSigs.get(sig);
          if (body) {
            if (alreadyEmitted) {
              pendingResults.push({ type: "tool_result", tool_use_id: alreadyEmitted, content: body, is_error: false });
            } else {
              bufferedSearchResults.set(sig, body);
            }
          }
          continue;
        }

        const id = p.call_id ?? uid("search");
        emittedCallIds.add(id);
        addBlock({ type: "tool_use", id, name: "web_search", input }, ts);
        call.searchSigs.set(sig, id);
        pendingResults.push({ type: "tool_result", tool_use_id: id, content: body, is_error: false });
        continue;
      }

      continue; // task_started/complete, patch_apply_end, telemetry, …
    }
  }

  closeCall(null, null);
  flushResults(null);
  return events;
}

// ── session load ────────────────────────────────────────────────────────────

export function readRollout(file) {
  const raw = fs.readFileSync(file, "utf8");
  const records = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Tolerate a partially-written final line in a live session.
    }
  }
  return records;
}

/**
 * Load a Codex rollout into the same session model `loadSession` returns for
 * Claude, so every downstream consumer works unchanged.
 */
export function loadSession(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`Session not found: ${abs}`);

  const records = readRollout(abs);
  const meta = records.find((r) => r?.type === "session_meta")?.payload ?? {};
  const sessionId = meta.session_id ?? path.basename(abs, ".jsonl");
  const events = translateRollout(records);
  const main = indexAgent(events, "main");

  const userPrompts = events
    .filter((e) => e.type === "user" && !e.isMeta && e.promptSource === "typed")
    .map((e) => ({
      timestamp: e.timestamp,
      promptId: e.promptId ?? null,
      content: truncate(
        typeof e.message?.content === "string" ? e.message.content : "",
        160
      ),
    }));

  return {
    provider: "codex",
    sessionId,
    sessionPath: abs,
    main,
    // Codex does not write separate sub-agent transcripts.
    subagents: [],
    spawns: [],
    userPrompts,
    queued: [],
    meta: {
      cwd: meta.cwd ?? null,
      cliVersion: meta.cli_version ?? null,
      originator: meta.originator ?? null,
      model: records.find((r) => r?.type === "turn_context")?.payload?.model ?? null,
      git: meta.git ?? null,
      contextWindow:
        records.find((r) => r?.type === "event_msg" && r.payload?.type === "task_started")?.payload
          ?.model_context_window ?? null,
    },
  };
}

export function extractPrompts(file) {
  return extractPromptsFromEvents(translateRollout(readRollout(path.resolve(file))));
}
