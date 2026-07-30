/**
 * `agent-analyzer serve` — a tiny zero-dependency HTTP server that opens a web UI for
 * browsing the sessions in one Claude project. It reuses the same lib the CLI
 * uses (indexSessions, loadSession, buildLoopReport, extractPrompts) and adds
 * the transcript shape the UI renders. No frameworks, no build step.
 *
 * Library does the work; this file is the thin web adapter (the web analogue of
 * bin/agent-analyzer.mjs). Static assets live in scripts/web/.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import { getProvider } from "./providers/index.mjs";
import { contentToPlainText } from "./prompt-builder.mjs";

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

// ── data assembly ─────────────────────────────────────────────────────────────

/** Map each user-facing prompt to the loop it triggered (first step at/after it). */
function mapSegmentsToTurns(prompts, mainSteps) {
  return prompts.map((p) => {
    const step = mainSteps.find((s) => (s.timestamp ?? "") >= (p.timestamp ?? "￿"));
    return { ...p, turn: step ? step.turn : null };
  });
}

/** Everything the UI needs for one session, in a single response. */
function buildSessionView(pv, session, num) {
  const report = pv.buildLoopReport(session);

  // Agents: main first, then sub-agents in spawn order (s1, s2, …).
  const agents = [
    { id: "main", handle: "main", label: "main", description: null, type: null, loops: report.totals.main, spawnedAtMainTurn: null },
    ...report.subagents.map((s) => ({
      id: s.handle ?? s.agentId,
      handle: s.handle ?? s.agentId,
      label: s.handle ?? s.agentId,
      description: s.description ?? null,
      type:
        session.subagents.find((x) => x.agentId === s.agentId)?.meta?.agentType ?? null,
      loops: s.loops,
      spawnedAtMainTurn: s.spawnedAtMainTurn ?? null,
    })),
  ];

  // Build a transcript for every agent up front (one loadSession already paid for).
  const transcripts = {};
  for (const a of agents) {
    const t = pv.buildTranscript(session, a.id);
    if (t) transcripts[a.id] = t.steps;
  }

  const prompts = pv.extractPrompts(session.sessionPath);
  const segments = mapSegmentsToTurns(prompts, transcripts.main ?? []);

  const started = session.userPrompts[0]?.timestamp ?? session.main.turns[0]?.timestamp ?? null;
  const lastActive = session.main.turns.at(-1)?.timestamp ?? started;

  return {
    summary: {
      num,
      provider: pv.id,
      sessionId: session.sessionId,
      firstPrompt: prompts.find((p) => p.kind === "typed")?.content ?? null,
      started,
      lastActive,
      mainLoops: report.totals.main,
      subAgents: report.subagents.length,
      combined: report.totals.combined,
      spawns: report.spawns,
      file: session.sessionPath,
      // Codex records these; Claude sessions leave them null.
      model: session.meta?.model ?? session.main.turns[0]?.model ?? null,
      contextWindow: session.meta?.contextWindow ?? null,
      cliVersion: session.meta?.cliVersion ?? null,
    },
    agents,
    segments,
    transcripts,
  };
}

/**
 * The full cumulative prompt the model saw before one loop (the web analogue of
 * `agent-analyzer context <turn> --mode full`), or the per-loop delta. Each message is
 * flattened to plain text so the UI can render and size it.
 */
function buildContextView(pv, session, turn, agent, mode) {
  const wanted = mode === "delta" ? "delta" : "full";
  const result = pv.getContext(session, turn, agent, wanted);
  if (result.error) return { error: result.error, maxTurn: result.maxTurn ?? null };

  const header = {
    agent: result.agent,
    turn: result.turn,
    model: result.model ?? null,
    timestamp: result.timestamp,
    requestId: result.requestId,
    usage: result.usage ?? null,
    response: result.response ?? "",
  };

  if (wanted === "delta") {
    const blocks = result.deltaPrompt ?? [];
    return {
      ...header,
      mode: "delta",
      messages: blocks.map((b, i) => {
        const text = typeof b.content === "string" ? b.content : JSON.stringify(b.content, null, 2);
        return { index: i, role: b.role, kind: b.kind ?? null, isMeta: !!b.isMeta, timestamp: b.timestamp ?? null, text, chars: text.length };
      }),
      stats: { messageCount: blocks.length },
    };
  }

  const fp = result.fullPrompt;
  return {
    ...header,
    mode: "full",
    system: { note: fp.systemEstimate.note, missing: fp.systemEstimate.missing },
    stats: fp.stats,
    messages: fp.messages.map((m, i) => {
      const text = contentToPlainText(m.content);
      return {
        index: i,
        role: m.role,
        kind: m.kind ?? null,
        subtype: m.subtype ?? null,
        isMeta: !!m.isMeta,
        promptId: m.promptId ?? null,
        requestId: m.requestId ?? null,
        timestamp: m.timestamp ?? null,
        text,
        chars: text.length,
      };
    }),
  };
}

// ── session cache ───────────────────────────────────────────────────────────
// loadSession re-reads the main JSONL + every sub-agent log; cache by file and
// invalidate on mtime so repeated session opens and per-loop context clicks are
// snappy, while a still-writing live session is reloaded when it changes.

const sessionCache = new Map(); // provider:sessionId → { match, mtimeMs, session }

function getLoadedSession(pv, projectDir, id) {
  const match = pv.indexSessions(projectDir).find((s) => s.sessionId === id || s.sessionId.startsWith(id));
  if (!match) return null;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(match.file).mtimeMs;
  } catch {
    /* fall through to a fresh load */
  }
  // Key by provider too: Claude and Codex session ids come from different
  // namespaces and could otherwise collide in one cache.
  const key = `${pv.id}:${match.sessionId}`;
  const cached = sessionCache.get(key);
  if (cached && cached.mtimeMs === mtimeMs) return cached;
  const entry = { match, mtimeMs, session: pv.loadSession(match.file) };
  sessionCache.set(key, entry);
  return entry;
}

// ── request handling ──────────────────────────────────────────────────────────

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": MIME[".json"], "cache-control": "no-store" });
  res.end(body);
}

function sendStatic(res, urlPath) {
  // Default document, and never escape the web dir.
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const filePath = path.join(WEB_DIR, rel);
  if (!filePath.startsWith(WEB_DIR) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
}

function handler(ctx) {
  return (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const route = url.pathname;

    try {
      if (route === "/api/sessions") {
        const sessions = ctx.pv.indexSessions(ctx.projectDir).map((s) => ({
          num: s.num,
          sessionId: s.sessionId,
          firstPrompt: s.firstPrompt,
          mainLoops: s.mainLoops,
          subAgents: s.subAgents,
          lastActive: s.lastActive,
          gitBranch: s.gitBranch,
          model: s.model ?? null,
        }));
        return sendJson(res, 200, {
          project: ctx.projectName,
          projectDir: ctx.projectDir,
          // The UI adapts its labels to these: no sub-agent tab for Codex,
          // "reasoning summary" instead of "thinking", provider badge.
          provider: ctx.pv.id,
          providerLabel: ctx.pv.label,
          capabilities: ctx.pv.capabilities,
          sessions,
        });
      }

      if (route === "/api/session") {
        const id = url.searchParams.get("id");
        if (!id) return sendJson(res, 400, { error: "Missing ?id=<sessionId>" });
        const loaded = getLoadedSession(ctx.pv, ctx.projectDir, id);
        if (!loaded) return sendJson(res, 404, { error: `Session not found: ${id}` });
        return sendJson(res, 200, buildSessionView(ctx.pv, loaded.session, loaded.match.num));
      }

      if (route === "/api/context") {
        const id = url.searchParams.get("id");
        const turn = Number(url.searchParams.get("turn"));
        const agent = url.searchParams.get("agent") || "main";
        const mode = url.searchParams.get("mode") || "full";
        if (!id || !Number.isInteger(turn)) {
          return sendJson(res, 400, { error: "Need ?id=<sessionId>&turn=<n>" });
        }
        const loaded = getLoadedSession(ctx.pv, ctx.projectDir, id);
        if (!loaded) return sendJson(res, 404, { error: `Session not found: ${id}` });
        const view = buildContextView(ctx.pv, loaded.session, turn, agent, mode);
        return sendJson(res, view.error ? 404 : 200, view);
      }

      return sendStatic(res, route);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  };
}

// ── lifecycle ─────────────────────────────────────────────────────────────────

function openBrowser(url) {
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
  } catch {
    /* opening is best-effort; the URL is printed regardless */
  }
}

/**
 * Start the server. Tries `port`, walking forward if it's taken.
 * @returns {Promise<{ url: string, port: number, close: () => void }>}
 */
export function serve({ provider = "claude", projectDir, projectName, port = 4500, open = true, maxTries = 25 } = {}) {
  const pv = getProvider(provider);
  if (!pv) throw new Error(`Unknown provider: ${provider}`);
  const server = http.createServer(handler({ pv, projectDir, projectName }));

  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = (p) => {
      server.once("error", (err) => {
        if (err.code === "EADDRINUSE" && attempt < maxTries) {
          attempt++;
          tryListen(p + 1);
        } else {
          reject(err);
        }
      });
      server.listen(p, "127.0.0.1", () => {
        const actual = server.address().port;
        const url = `http://localhost:${actual}`;
        if (open) openBrowser(url);
        resolve({ url, port: actual, close: () => server.close() });
      });
    };
    tryListen(port);
  });
}
