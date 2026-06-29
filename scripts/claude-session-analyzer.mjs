#!/usr/bin/env node
/**
 * Claude Code session analyzer — maps main agent + sub-agents, LLM turns, and spawn links.
 *
 * Usage:
 *   node scripts/claude-session-analyzer.mjs plan <session.jsonl> [--out path.md]
 *   node scripts/claude-session-analyzer.mjs summary <session.jsonl>
 *   node scripts/claude-session-analyzer.mjs loops <session.jsonl> [--agent main|<agentId>] [--json]
 */

import fs from "node:fs";
import path from "node:path";
import {
  buildFullPromptForTurn,
  formatPromptMarkdown,
} from "./lib/prompt-builder.mjs";

// ── JSONL parsing ───────────────────────────────────────────────────────────

function readJsonl(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON at ${filePath}:${index + 1}`);
    }
  });
}

function truncate(s, n = 120) {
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

function indexAgent(events, label) {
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
      })),
    });
  }

  return { label, events: events.length, turns, byUuid };
}

// ── Sub-agent discovery ─────────────────────────────────────────────────────

function discoverSubagents(sessionJsonlPath) {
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

function findAgentSpawns(mainIndex) {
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
          promptPreview: truncate(tu.input?.prompt ?? "", 200),
        });
      }
    }
  }
  return spawns;
}

function linkSpawnsToSubagents(spawns, subagents) {
  const byToolUseId = new Map(subagents.map((a) => [a.meta.toolUseId, a]));
  return spawns.map((s) => ({
    ...s,
    linkedAgent: byToolUseId.get(s.toolUseId) ?? null,
  }));
}

// ── Session load ────────────────────────────────────────────────────────────

function loadSession(sessionJsonlPath) {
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
    sessionId,
    sessionPath: abs,
    main,
    subagents: subIndexes,
    spawns,
    userPrompts,
    queued,
  };
}

// ── get_context ─────────────────────────────────────────────────────────────

function getAgentIndex(session, agentLabel) {
  if (agentLabel === "main") return session.main;
  const sub = session.subagents.find((s) => s.agentId === agentLabel);
  if (!sub) return null;
  return sub.index;
}

function getContext(session, turnNum, agentLabel = "main", mode = "full") {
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
  const fullPrompt = buildFullPromptForTurn(turn, index.byUuid);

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

// ── Loop count ──────────────────────────────────────────────────────────────

function segmentMainLoops(session) {
  const boundaries = [
    ...session.userPrompts.map((p) => ({ ...p, kind: "typed" })),
    ...session.queued.map((q) => ({ ...q, kind: "queued", promptId: null })),
  ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const turns = session.main.turns;
  if (!boundaries.length) {
    return [
      {
        segment: 1,
        kind: "start",
        timestamp: turns[0]?.timestamp ?? null,
        promptId: null,
        trigger: turns.length ? "(session start)" : "(no LLM calls)",
        loops: turns.length,
        turnRange: turns.length ? [1, turns.length] : null,
      },
    ];
  }

  return boundaries.map((b, i) => {
    const start = b.timestamp;
    const end = boundaries[i + 1]?.timestamp ?? "9999";
    const segTurns = turns.filter((t) => start <= t.timestamp && t.timestamp < end);
    return {
      segment: i + 1,
      kind: b.kind,
      timestamp: b.timestamp,
      promptId: b.promptId ?? null,
      trigger: b.content,
      loops: segTurns.length,
      turnRange: segTurns.length
        ? [segTurns[0].turn, segTurns[segTurns.length - 1].turn]
        : null,
    };
  });
}

function buildLoopReport(session) {
  const subTotal = session.subagents.reduce((n, s) => n + s.index.turns.length, 0);
  const mainLoops = session.main.turns.length;

  return {
    sessionId: session.sessionId,
    main: {
      loops: mainLoops,
      segments: segmentMainLoops(session),
    },
    subagents: session.subagents.map((s) => ({
      agentId: s.agentId,
      description: s.meta.description ?? s.meta.agentType,
      loops: s.index.turns.length,
      spawnedAtMainTurn: session.spawns.find((sp) => sp.linkedAgent?.agentId === s.agentId)
        ?.turn ?? null,
    })),
    spawns: session.spawns.length,
    totals: {
      main: mainLoops,
      subagents: subTotal,
      combined: mainLoops + subTotal,
    },
  };
}

function printLoopCount(session, agentFilter = null) {
  const report = buildLoopReport(session);

  if (agentFilter && agentFilter !== "main") {
    const sub = report.subagents.find((s) => s.agentId === agentFilter);
    if (!sub) {
      console.log(`Unknown agent: ${agentFilter}`);
      console.log(`Available: main, ${report.subagents.map((s) => s.agentId).join(", ") || "(none)"}`);
      process.exit(1);
    }
    console.log(`Session: ${report.sessionId}`);
    console.log(`Agent: ${sub.agentId} (${sub.description})`);
    console.log(`LLM loops: ${sub.loops}`);
    if (sub.spawnedAtMainTurn) console.log(`Spawned at main turn: ${sub.spawnedAtMainTurn}`);
    return report;
  }

  if (agentFilter === "main") {
    console.log(`Session: ${report.sessionId}`);
    console.log(`Main agent LLM loops: ${report.main.loops}`);
    if (report.main.segments.length) {
      console.log("\nPer user message:");
      for (const seg of report.main.segments) {
        const range = seg.turnRange ? ` (turns ${seg.turnRange[0]}–${seg.turnRange[1]})` : "";
        const tag = seg.kind === "queued" ? " [queued]" : "";
        console.log(`  ${seg.segment}. ${seg.loops} loop(s)${range}${tag}: ${seg.trigger}`);
      }
    }
    return report;
  }

  console.log(`Session: ${report.sessionId}`);
  console.log(`Main agent loops:     ${report.totals.main}`);
  console.log(`Sub-agent loops:      ${report.totals.subagents} (${report.subagents.length} agent(s))`);
  console.log(`Combined LLM loops:   ${report.totals.combined}`);
  if (report.spawns) console.log(`Agent spawns:         ${report.spawns}`);

  if (report.main.segments.length) {
    console.log("\nMain — loops per user message:");
    for (const seg of report.main.segments) {
      const range = seg.turnRange ? ` (turns ${seg.turnRange[0]}–${seg.turnRange[1]})` : "";
      const tag = seg.kind === "queued" ? " [queued]" : "";
      console.log(`  ${seg.segment}. ${seg.loops} loop(s)${range}${tag}`);
      console.log(`     ${seg.trigger}`);
    }
  }

  if (report.subagents.length) {
    console.log("\nSub-agents:");
    for (const s of report.subagents) {
      const at = s.spawnedAtMainTurn ? `, spawned main turn ${s.spawnedAtMainTurn}` : "";
      console.log(`  ${s.agentId}: ${s.loops} loop(s) — ${s.description}${at}`);
    }
  }

  return report;
}

// ── Markdown plan generator ─────────────────────────────────────────────────

function generatePlanMarkdown(session) {
  const { sessionId, main, subagents, spawns, userPrompts, queued } = session;
  const totalSubLlm = subagents.reduce((n, s) => n + s.index.turns.length, 0);

  const lines = [];
  const ln = (s = "") => lines.push(s);

  ln(`# Claude Code Session Map & Debug Plan`);
  ln();
  ln(`**Session ID:** \`${sessionId}\``);
  ln(`**Generated:** ${new Date().toISOString()}`);
  ln(`**Main LLM calls:** ${main.turns.length}`);
  ln(`**Sub-agent LLM calls:** ${totalSubLlm} (${subagents.length} agents)`);
  ln(`**Combined LLM calls:** ${main.turns.length + totalSubLlm}`);
  ln();

  ln(`## 1. Session filesystem layout`);
  ln();
  ln("```");
  ln(`~/.claude/projects/<project-hash>/`);
  ln(`├── ${sessionId}.jsonl              ← main agent event log (isSidechain=false only)`);
  ln(`├── ${sessionId}/`);
  ln(`│   └── subagents/`);
  ln(`│       ├── agent-<id>.meta.json    ← spawn metadata + link to parent tool_use`);
  ln(`│       └── agent-<id>.jsonl        ← sub-agent isolated event log (isSidechain=true)`);
  ln(`├── ${sessionId}-llm-extract.json   ← optional: reconstructed turns (if generated)`);
  ln(`└── memory/                         ← optional: cross-session memory files`);
  ln("```");
  ln();

  ln(`## 2. How sub-agents are spawned`);
  ln();
  ln(`The main agent calls the **\`Agent\`** tool (older sessions may use \`Task\`). Each spawn creates:`);
  ln();
  ln(`1. An \`Agent\` tool_use block in the **main** JSONL (with \`description\`, \`prompt\`, \`subagent_type\`)`);
  ln(`2. A \`agent-<randomId>.meta.json\` linking \`toolUseId\` → \`agentId\``);
  ln(`3. A separate \`agent-<randomId>.jsonl\` sidechain with its own LLM loop`);
  ln(`4. Eventually a \`tool_result\` in main JSONL containing a **summary only** (not full sub-agent transcript)`);
  ln();
  ln(`> **Key insight:** Sub-agent events do **not** appear in the main JSONL. \`isSidechain: true\` events live only in sub-agent files.`);
  ln();

  ln(`## 3. Architecture diagram`);
  ln();
  ln("```mermaid");
  ln("flowchart TB");
  ln("  User[User message] --> Main[Main agent JSONL]");
  ln("  Main --> LLM1[LLM call N]");
  ln("  LLM1 --> Tools{Tool execution}");
  ln("  Tools -->|Read/Bash/Skill| LLM2[LLM call N+1]");
  ln("  Tools -->|Agent tool x5 parallel| Spawn[Spawn sub-agents]");
  ln("  Spawn --> Meta[agent-*.meta.json]");
  ln("  Spawn --> SubJSONL[agent-*.jsonl sidechains]");
  ln("  SubJSONL --> SubLLM[Sub-agent LLM loops]");
  ln("  SubLLM --> Summary[tool_result summary]");
  ln("  Summary --> Main");
  ln("  LLM2 --> Main");
  ln("```");
  ln();

  ln(`## 4. Linking keys (parent ↔ child)`);
  ln();
  ln(`| Key | Where | Purpose |`);
  ln(`|-----|-------|---------|`);
  ln(`| \`sessionId\` | All files | Same UUID ties main + all sub-agents together |`);
  ln(`| \`toolUseId\` | meta.json + main Agent tool_use | **Primary link** parent spawn → child agent |`);
  ln(`| \`agentId\` | sub-agent jsonl events | Identifies which sidechain file |`);
  ln(`| \`spawnDepth\` | meta.json | Nesting level (1 = direct child of main) |`);
  ln(`| \`promptId\` | user events | Groups messages from same user input |`);
  ln(`| \`requestId\` | assistant events | One LLM API call (may span multiple JSONL lines) |`);
  ln(`| \`parentUuid\` | every event | Linked-list conversation graph within one agent |`);
  ln();

  ln(`## 5. User prompt segments (main agent)`);
  ln();
  if (userPrompts.length === 0 && queued.length === 0) {
    ln(`_No typed user prompts found (session may be empty or /clear only)._`);
  } else {
    for (const p of userPrompts) {
      ln(`- **${p.timestamp}** (\`${p.promptId}\`): ${p.content}`);
    }
    for (const q of queued) {
      ln(`- **${q.timestamp}** _(queued)_: ${q.content}`);
    }
  }
  ln();

  ln(`## 6. Sub-agent spawn table`);
  ln();
  if (spawns.length === 0) {
    ln(`_No Agent/Task spawns in this session._`);
  } else {
    ln(`| Main turn | Tool use ID | Agent ID | Type | Description | Sub LLM calls |`);
    ln(`|-----------|-------------|----------|------|-------------|---------------|`);
    for (const s of spawns) {
      const agentId = s.linkedAgent?.agentId ?? "—";
      const subTurns = s.linkedAgent
        ? subagents.find((x) => x.agentId === agentId)?.index.turns.length ?? "?"
        : "?";
      ln(
        `| ${s.turn} | \`${s.toolUseId}\` | \`${agentId}\` | ${s.subagentType ?? "?"} | ${s.description ?? ""} | ${subTurns} |`
      );
    }
  }
  ln();

  ln(`## 7. Main agent LLM turn index`);
  ln();
  ln(`| Turn | Timestamp | Model | Stop | Delta blocks | Tools called |`);
  ln(`|------|-----------|-------|------|--------------|--------------|`);
  for (const t of main.turns) {
    const tools = t.toolUses.map((x) => x.name).join(", ") || "—";
    ln(
      `| ${t.turn} | ${t.timestamp} | ${t.model ?? "?"} | ${t.stopReason ?? "?"} | ${t.deltaPrompt.length} | ${truncate(tools, 60)} |`
    );
  }
  ln();

  ln(`## 8. Sub-agent turn indexes`);
  ln();
  for (const sub of subagents) {
    ln(`### Agent \`${sub.agentId}\` — ${sub.meta.description ?? sub.meta.agentType}`);
    ln();
    ln(`- **meta:** type=\`${sub.meta.agentType}\`, spawnDepth=${sub.meta.spawnDepth}, toolUseId=\`${sub.meta.toolUseId}\``);
    ln(`- **file:** \`${sub.jsonlPath}\``);
    ln(`- **LLM calls:** ${sub.index.turns.length}`);
    ln();
    ln(`| Turn | Timestamp | Stop | Delta blocks | Tools |`);
    ln(`|------|-----------|------|--------------|-------|`);
    for (const t of sub.index.turns) {
      const tools = t.toolUses.map((x) => x.name).join(", ") || "—";
      ln(`| ${t.turn} | ${t.timestamp} | ${t.stopReason ?? "?"} | ${t.deltaPrompt.length} | ${truncate(tools, 40)} |`);
    }
    ln();
  }

  ln(`## 9. Exporting actual prompts`);
  ln();
  ln(`| Command | Output |`);
  ln(`|---------|--------|`);
  ln(`\`loops\` | LLM loop counts (main + sub-agents, per user message) |`);
  ln(`\`export-prompt ... 1\` | Full cumulative prompt for turn 1 (.md) |`);
  ln(`\`export-prompt ... 1 --json\` | Same, plus machine-readable .json |`);
  ln(`\`export-prompt ... 1 --include-response\` | Prompt + assistant reply |`);
  ln(`\`context ... 1 --mode delta\` | New blocks only since prior turn |`);
  ln();
  ln(`### What's still missing from JSONL`);
  ln();
  ln(`- Base Claude Code **system prompt**`);
  ln(`- Full tool JSON schemas`);
  ln(`- Server-side cached context (visible only as token counts)`);
  ln();
  ln(`### Recommended CLI commands`);
  ln();
  ln("```bash");
  ln(`node scripts/claude-session-analyzer.mjs plan ${sessionId}.jsonl`);
  ln(`node scripts/claude-session-analyzer.mjs loops ${sessionId}.jsonl`);
  ln(`node scripts/claude-session-analyzer.mjs export-prompt ${sessionId}.jsonl 1`);
  ln(`node scripts/claude-session-analyzer.mjs export-prompt ${sessionId}.jsonl 1 --include-response`);
  ln(`node scripts/claude-session-analyzer.mjs export-prompt ${sessionId}.jsonl 22`);
  ln("```");
  ln();

  ln(`## 10. Debugging workflow`);
  ln();
  ln(`1. **\`plan\`** — turn index + sub-agent spawn table (navigation only)`);
  ln(`2. **\`export-prompt <n>\`** — full prompt the model saw before turn N`);
  ln(`3. **Turn 22** — main agent spawning 5 parallel sub-agents`);
  ln(`4. **Sub-agent file** — \`export-prompt ... 1 --agent <id>\` for sidechain prompts`);
  ln();

  return lines.join("\n");
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function printSummary(session) {
  console.log(`Session: ${session.sessionId}`);
  console.log(`Main LLM calls: ${session.main.turns.length}`);
  console.log(`Sub-agents: ${session.subagents.length}`);
  for (const s of session.subagents) {
    console.log(`  - ${s.agentId}: ${s.index.turns.length} LLM calls (${s.meta.description ?? ""})`);
  }
  console.log(`Agent spawns: ${session.spawns.length}`);
  for (const sp of session.spawns) {
    console.log(`  turn ${sp.turn}: ${sp.toolUseId} → ${sp.linkedAgent?.agentId ?? "unlinked"}`);
  }
}

function usage() {
  console.log(`Usage:
  node scripts/claude-session-analyzer.mjs plan <session.jsonl> [--out file.md]
  node scripts/claude-session-analyzer.mjs summary <session.jsonl>
  node scripts/claude-session-analyzer.mjs loops <session.jsonl> [--agent main|<agentId>] [--json]
  node scripts/claude-session-analyzer.mjs loop-count <session.jsonl>   (alias for loops)
  node scripts/claude-session-analyzer.mjs context <session.jsonl> <turn> [--agent main|<agentId>] [--mode full|delta] [--json]
  node scripts/claude-session-analyzer.mjs export-prompt <session.jsonl> <turn> [--agent main|<agentId>] [--include-response] [--json] [--out file.md]`);
}

const args = process.argv.slice(2);
if (args.length === 0) {
  usage();
  process.exit(1);
}

const cmd = args[0];

try {
  if (cmd === "plan") {
    const sessionPath = args[1];
    if (!sessionPath) throw new Error("Missing session.jsonl path");
    const outIdx = args.indexOf("--out");
    const outPath =
      outIdx >= 0
        ? args[outIdx + 1]
        : sessionPath.replace(/\.jsonl$/, "-session-map.md");

    const session = loadSession(sessionPath);
    const md = generatePlanMarkdown(session);
    fs.writeFileSync(outPath, md);
    console.log(`Wrote ${outPath}`);
    printSummary(session);
  } else if (cmd === "summary") {
    const session = loadSession(args[1]);
    printSummary(session);
  } else if (cmd === "loops" || cmd === "loop-count") {
    const sessionPath = args[1];
    if (!sessionPath) throw new Error("Missing session.jsonl path");
    const agentIdx = args.indexOf("--agent");
    const agent = agentIdx >= 0 ? args[agentIdx + 1] : null;
    const asJson = args.includes("--json");

    const session = loadSession(sessionPath);
    const report = buildLoopReport(session);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printLoopCount(session, agent);
    }
  } else if (cmd === "context") {
    const sessionPath = args[1];
    const turn = parseInt(args[2], 10);
    const agentIdx = args.indexOf("--agent");
    const agent = agentIdx >= 0 ? args[agentIdx + 1] : "main";
    const modeIdx = args.indexOf("--mode");
    const mode = modeIdx >= 0 ? args[modeIdx + 1] : "full";
    const asJson = args.includes("--json");

    const session = loadSession(sessionPath);
    const result = getContext(session, turn, agent, mode);

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.error) {
      console.log(`Error: ${result.error}`);
      console.log(`Agent "${result.agent}" has ${result.maxTurn} LLM call(s).`);
    } else if (mode === "delta") {
      console.log(`Agent: ${result.agent} | Turn: ${result.turn} | Model: ${result.model}`);
      console.log(`Request: ${result.requestId} | Time: ${result.timestamp}`);
      console.log(`\n--- Delta only (${result.deltaPrompt.length} new blocks this turn) ---\n`);
      for (const [i, block] of result.deltaPrompt.entries()) {
        console.log(`[${i + 1}] role=${block.role}${block.isMeta ? " (meta)" : ""}`);
        console.log(typeof block.content === "string" ? block.content.slice(0, 2000) : block.content);
        console.log();
      }
    } else {
      console.log(formatPromptMarkdown(result.fullPrompt, { includeResponse: true }));
      console.log(`\n--- Assistant response (turn ${result.turn}) ---\n`);
      console.log(result.response.slice(0, 3000));
      if (result.response.length > 3000) console.log("\n… (truncated in terminal; use export-prompt for full file)");
    }
  } else if (cmd === "export-prompt") {
    const sessionPath = args[1];
    const turn = parseInt(args[2], 10);
    const agentIdx = args.indexOf("--agent");
    const agent = agentIdx >= 0 ? args[agentIdx + 1] : "main";
    const outIdx = args.indexOf("--out");
    const includeResponse = args.includes("--include-response");
    const writeJson = args.includes("--json");

    const session = loadSession(sessionPath);
    const result = getContext(session, turn, agent, "full");

    if (result.error) {
      console.error(`Error: ${result.error} (max turn: ${result.maxTurn})`);
      process.exit(1);
    }

    const base = sessionPath.replace(/\.jsonl$/, "");
    const suffix = agent === "main" ? "" : `-${agent}`;
    const mdPath =
      outIdx >= 0 ? args[outIdx + 1] : `${base}-turn-${turn}${suffix}-prompt.md`;

    fs.writeFileSync(
      mdPath,
      formatPromptMarkdown(result.fullPrompt, { includeResponse })
    );
    console.log(`Wrote ${mdPath}`);
    if (writeJson) {
      const jsonPath = mdPath.replace(/\.md$/, ".json");
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({ ...result.fullPrompt, response: result.response }, null, 2)
      );
      console.log(`Wrote ${jsonPath}`);
    }
    console.log(
      `Messages: ${result.fullPrompt.stats.messageCount}, ~${result.fullPrompt.stats.approxChars.toLocaleString()} chars`
    );
  } else {
    usage();
    process.exit(1);
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
