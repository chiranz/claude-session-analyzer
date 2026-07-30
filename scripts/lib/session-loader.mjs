/**
 * Loads a Claude Code session JSONL into an indexed model: main-agent turns,
 * sub-agent sidechains, spawn links, and per-turn delta/full prompts.
 *
 * Pure functions — paths in, data out.
 */

import fs from "node:fs";
import path from "node:path";
import { buildFullPromptForTurn } from "./prompt-builder.mjs";

// ── JSONL parsing ───────────────────────────────────────────────────────────

export function readJsonl(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON at ${filePath}:${index + 1}`);
    }
  });
}

export function truncate(s, n = 120) {
  if (!s) return "";
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length <= n ? t : `${t.slice(0, n)}…`;
}

function extractUserContent(event) {
  const c = event.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (b.type === "tool_result") {
          const body =
            typeof b.content === "string"
              ? b.content
              : JSON.stringify(b.content).slice(0, 200);
          return `[tool_result ${b.tool_use_id}] ${body}`;
        }
        if (b.type === "text") return b.text;
        return JSON.stringify(b);
      })
      .join("\n");
  }
  return "";
}

function extractAssistantBlocks(event) {
  const content = event.message?.content;
  if (!Array.isArray(content)) return [];
  return content.map((b) => ({
    type: b.type,
    text: b.text,
    name: b.name,
    id: b.id,
    input: b.input,
  }));
}

function mergeAssistantResponse(blocks) {
  const parts = [];
  for (const b of blocks) {
    if (b.type === "text" && b.text) parts.push(b.text);
    if (b.type === "tool_use") {
      parts.push(`[tool_use: ${b.name}] ${JSON.stringify(b.input ?? {}).slice(0, 500)}`);
    }
  }
  return parts.join("\n\n");
}

function normalizeAttachment(event) {
  const a = event.attachment ?? {};
  const type = a.type ?? "unknown";
  if (type === "file") {
    const fp = a.filename ?? a.content?.file?.filePath ?? "?";
    const content = a.content?.file?.content ?? "";
    return `[attachment: file] ${fp}\n${truncate(content, 400)}`;
  }
  if (type === "hook_additional_context") {
    const items = Array.isArray(a.content) ? a.content : [a.content];
    return `[attachment: hook_additional_context]\n${truncate(items.join("\n"), 400)}`;
  }
  if (type === "deferred_tools_delta") {
    const names = a.addedNames ?? a.addedLines ?? [];
    return `[attachment: deferred_tools_delta] ${names.length} tools\n${truncate(names.slice(0, 8).join(", "), 200)}`;
  }
  if (type === "skill_listing") {
    return `[attachment: skill_listing] ${a.skillCount ?? "?"} skills\n${truncate(a.content, 300)}`;
  }
  return `[attachment: ${type}]\n${truncate(JSON.stringify(a), 300)}`;
}

// ── Turn indexing ───────────────────────────────────────────────────────────

export function indexAgent(events, label) {
  const byUuid = new Map();
  for (const e of events) {
    if (e.uuid) byUuid.set(e.uuid, e);
  }

  const consumed = new Set();
  const turns = [];

  // Group assistant events by requestId
  const byRequest = new Map();
  for (const e of events) {
    if (e.type !== "assistant" || !e.requestId) continue;
    if (!byRequest.has(e.requestId)) byRequest.set(e.requestId, []);
    byRequest.get(e.requestId).push(e);
  }

  const sortedRequests = [...byRequest.entries()].sort((a, b) => {
    const ta = a[1][0]?.timestamp ?? "";
    const tb = b[1][0]?.timestamp ?? "";
    return ta.localeCompare(tb);
  });

  for (const [requestId, chunk] of sortedRequests) {
    chunk.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));

    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    const allBlocks = chunk.flatMap((e) => extractAssistantBlocks(e));
    const msg = first.message ?? {};
    const stopReason = last.message?.stop_reason ?? msg.stop_reason ?? null;

    // Walk parentUuid chain backward collecting unconsumed input nodes
    const delta = [];
    let cur = first.parentUuid;
    const chain = [];
    while (cur && byUuid.has(cur)) {
      chain.push(byUuid.get(cur));
      cur = byUuid.get(cur).parentUuid;
    }
    chain.reverse();

    for (const node of chain) {
      if (consumed.has(node.uuid)) continue;
      if (node.type === "user") {
        consumed.add(node.uuid);
        delta.push({
          role: "user",
          isMeta: !!node.isMeta,
          promptId: node.promptId ?? null,
          timestamp: node.timestamp,
          content: extractUserContent(node),
        });
      } else if (node.type === "attachment") {
        consumed.add(node.uuid);
        delta.push({
          role: "attachment",
          timestamp: node.timestamp,
          content: normalizeAttachment(node),
        });
      }
    }

    turns.push({
      turn: turns.length + 1,
      agent: label,
      requestId,
      messageId: msg.id,
      timestamp: first.timestamp,
      model: msg.model,
      stopReason,
      usage: msg.usage ?? null,
      deltaPrompt: delta,
      response: mergeAssistantResponse(allBlocks),
      toolUses: allBlocks.filter((b) => b.type === "tool_use").map((b) => ({
        id: b.id,
        name: b.name,
        description: b.input?.description,
        subagentType: b.input?.subagent_type,
        prompt: b.input?.prompt,
      })),
    });
  }

  return { label, events: events.length, turns, byUuid };
}

// ── Sub-agent discovery ─────────────────────────────────────────────────────

export function discoverSubagents(sessionJsonlPath) {
  const sessionId = path.basename(sessionJsonlPath, ".jsonl");
  const subDir = path.join(path.dirname(sessionJsonlPath), sessionId, "subagents");
  if (!fs.existsSync(subDir)) return [];

  const agents = [];
  for (const file of fs.readdirSync(subDir)) {
    if (!file.endsWith(".meta.json")) continue;
    const agentId = file.replace("agent-", "").replace(".meta.json", "");
    const meta = JSON.parse(fs.readFileSync(path.join(subDir, file), "utf8"));
    const jsonlPath = path.join(subDir, `agent-${agentId}.jsonl`);
    agents.push({
      agentId,
      meta,
      jsonlPath: fs.existsSync(jsonlPath) ? jsonlPath : null,
    });
  }
  return agents.sort((a, b) => a.agentId.localeCompare(b.agentId));
}

export function findAgentSpawns(mainIndex) {
  const spawns = [];
  for (const turn of mainIndex.turns) {
    for (const tu of turn.toolUses) {
      if (tu.name === "Agent" || tu.name === "Task") {
        spawns.push({
          turn: turn.turn,
          requestId: turn.requestId,
          timestamp: turn.timestamp,
          toolUseId: tu.id,
          name: tu.name,
          description: tu.input?.description ?? tu.description,
          subagentType: tu.input?.subagent_type ?? tu.subagentType,
          prompt: tu.input?.prompt ?? tu.prompt ?? "",
          promptPreview: truncate(tu.input?.prompt ?? tu.prompt ?? "", 200),
        });
      }
    }
  }
  return spawns;
}

export function linkSpawnsToSubagents(spawns, subagents) {
  const byToolUseId = new Map(subagents.map((a) => [a.meta.toolUseId, a]));
  return spawns.map((s) => ({
    ...s,
    linkedAgent: byToolUseId.get(s.toolUseId) ?? null,
  }));
}

// ── Session load ────────────────────────────────────────────────────────────

export function loadSession(sessionJsonlPath) {
  const abs = path.resolve(sessionJsonlPath);
  if (!fs.existsSync(abs)) throw new Error(`Session not found: ${abs}`);

  const mainEvents = readJsonl(abs);
  const sessionId = path.basename(abs, ".jsonl");
  const main = indexAgent(mainEvents, "main");
  const subagents = discoverSubagents(abs);

  const subIndexes = subagents
    .filter((a) => a.jsonlPath)
    .map((a) => {
      const events = readJsonl(a.jsonlPath);
      const idx = indexAgent(events, a.agentId);
      return { ...a, index: idx };
    });

  const spawns = linkSpawnsToSubagents(findAgentSpawns(main), subagents);

  // Give each sub-agent a short, stable handle (s1, s2, …) by SPAWN ORDER, and
  // capture its hand-off: the task it was given (the spawn prompt) and the
  // answer it returned (its final assistant message). This is what makes
  // sub-agents addressable and auditable without long hex ids.
  const subById = new Map(subIndexes.map((s) => [s.agentId, s]));
  let handleN = 0;
  const lastResponse = (sub) => sub.index.turns.at(-1)?.response ?? "";
  for (const sp of spawns) {
    const sub = sp.linkedAgent?.agentId ? subById.get(sp.linkedAgent.agentId) : null;
    if (sub && !sub.handle) {
      sub.handle = `s${++handleN}`;
      sub.spawnedAtMainTurn = sp.turn;
      sub.task = sp.prompt || sp.promptPreview || "";
      sub.answer = lastResponse(sub);
    }
  }
  // Any sub-agent files without a matching spawn (orphans) still get a handle.
  for (const sub of subIndexes) {
    if (!sub.handle) {
      sub.handle = `s${++handleN}`;
      sub.spawnedAtMainTurn = sub.spawnedAtMainTurn ?? null;
      sub.task = sub.task ?? "";
      sub.answer = lastResponse(sub);
    }
  }

  // User prompt boundaries in main session
  const userPrompts = mainEvents
    .filter(
      (e) =>
        e.type === "user" &&
        !e.isMeta &&
        typeof e.message?.content === "string" &&
        e.promptSource === "typed"
    )
    .map((e) => ({
      timestamp: e.timestamp,
      promptId: e.promptId,
      content: truncate(e.message.content, 160),
    }));

  const queued = mainEvents
    .filter((e) => e.type === "queue-operation" && e.operation === "enqueue")
    .map((e) => ({ timestamp: e.timestamp, content: truncate(e.content, 160) }));

  return {
    provider: "claude",
    sessionId,
    sessionPath: abs,
    main,
    subagents: subIndexes,
    spawns,
    userPrompts,
    queued,
  };
}

// ── Prompt segments ───────────────────────────────────────────────────────────

/**
 * All user-facing messages — typed prompts + queued notifications, not tool
 * results — with FULL (untruncated) content, ordered by timestamp (spec §6.7).
 * The CLI truncates for display unless --full is passed.
 */
export function extractPrompts(sessionJsonlPath) {
  return extractPromptsFromEvents(readJsonl(path.resolve(sessionJsonlPath)));
}

/**
 * Same as extractPrompts but for events already in memory. Codex sessions are
 * translated into this event shape rather than read from a Claude JSONL, so
 * they reuse this directly instead of re-reading the file.
 */
export function extractPromptsFromEvents(events) {
  const typed = events
    .filter(
      (e) =>
        e.type === "user" &&
        !e.isMeta &&
        typeof e.message?.content === "string" &&
        e.promptSource === "typed"
    )
    .map((e) => ({ kind: "typed", timestamp: e.timestamp, promptId: e.promptId ?? null, content: e.message.content }));

  const queued = events
    .filter((e) => e.type === "queue-operation" && e.operation === "enqueue")
    .map((e) => ({ kind: "queued", timestamp: e.timestamp, promptId: null, content: e.content ?? "" }));

  return [...typed, ...queued]
    .sort((a, b) => String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? "")))
    .map((p, i) => ({ segment: i + 1, ...p }));
}

// ── Context retrieval ─────────────────────────────────────────────────────────

/**
 * Resolve an agent reference to its canonical id. Accepts "main", a short
 * handle ("s1"), a full agentId, or an agentId prefix. Returns "main", the
 * agentId, or null if nothing matches.
 */
export function resolveAgent(session, label) {
  if (label == null || label === "") return null;
  if (label === "main") return "main";
  const subs = session.subagents;
  const hit =
    subs.find((s) => s.handle === label) ||
    subs.find((s) => s.agentId === label) ||
    subs.find((s) => s.agentId.startsWith(label));
  return hit ? hit.agentId : null;
}

export function getAgentIndex(session, agentLabel) {
  if (agentLabel === "main") return session.main;
  const id = resolveAgent(session, agentLabel);
  if (!id) return null;
  if (id === "main") return session.main;
  return session.subagents.find((s) => s.agentId === id)?.index ?? null;
}

export function getContext(session, turnNum, agentLabel = "main", mode = "full") {
  const index = getAgentIndex(session, agentLabel);
  if (!index) return { error: `Unknown agent: ${agentLabel}` };

  if (turnNum < 1 || turnNum > index.turns.length) {
    return {
      error: `Loop ${turnNum} never reached.`,
      agent: agentLabel,
      maxTurn: index.turns.length,
    };
  }

  const turn = index.turns[turnNum - 1];
  const fullPrompt = buildFullPromptForTurn(turn, index.byUuid, {
    provider: session.provider ?? "claude",
  });

  const base = {
    agent: agentLabel,
    turn: turnNum,
    requestId: turn.requestId,
    timestamp: turn.timestamp,
    model: turn.model,
    usage: turn.usage,
    response: turn.response,
  };

  if (mode === "delta") {
    return { ...base, mode: "delta", deltaPrompt: turn.deltaPrompt };
  }

  return { ...base, mode: "full", fullPrompt, deltaPrompt: turn.deltaPrompt };
}
