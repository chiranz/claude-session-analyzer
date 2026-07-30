#!/usr/bin/env node
/**
 * agent-analyzer — Agent Session Analyzer CLI (Claude Code + Codex).
 *
 * Library does the work; this file only parses args, dispatches, and prints.
 * stdout = human output, stderr = errors. Exit codes: 0 ok, 1 user error,
 * 2 internal/parse error (spec §4).
 */

import os from "node:os";
import path from "node:path";
import { truncate } from "../lib/session-index.mjs";
import fs from "node:fs";
import { getAgentIndex, resolveAgent } from "../lib/session-loader.mjs";
import { formatPromptMarkdown } from "../lib/prompt-builder.mjs";
import { serve } from "../lib/serve.mjs";
import { table, shortTime, isoSeconds, ktok } from "../lib/format/terminal.mjs";
import { getProvider, resolveProviderName, PROVIDER_IDS } from "../lib/providers/index.mjs";

// The active provider (Claude Code by default, Codex with --codex). Set once in
// main(); every command reads its session data through this object so nothing
// below has to know which on-disk format it is looking at.
let PV = getProvider("claude");

// ── tiny arg parser ───────────────────────────────────────────────────────────

/** Split argv into { command, positionals, flags }. Flags take the next token
 *  as a value unless they are known booleans. Short flags expand to long keys. */
const BOOLEAN_FLAGS = new Set(["--latest", "--json", "--no-pager", "--help", "--full", "--tools", "--tokens", "--include-response", "--no-open", "--claude", "--codex"]);
const SHORT_VALUE = { "-s": "session", "-a": "agent" }; // -s N → session, -a s1 → agent

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      if (BOOLEAN_FLAGS.has(tok)) flags[key] = true;
      else flags[key] = argv[++i];
    } else if (SHORT_VALUE[tok]) {
      flags[SHORT_VALUE[tok]] = argv[++i];
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

/** Display `~/.claude/...` instead of the absolute home path where possible. */
function tildify(p) {
  const home = os.homedir();
  return p.startsWith(home) ? p.replace(home, "~") : p;
}

// ── error formatting (spec §8) ────────────────────────────────────────────────

function failResolution(res) {
  if (res.code === "AMBIGUOUS") {
    process.stderr.write(
      `Error: Ambiguous project match (${res.candidates.length} folders contain sessions with matching cwd).\n\n` +
        res.candidates.map((c, i) => `  ${i + 1}. ${c}`).join("\n") +
        `\n\nUse: agent-analyzer --project /exact/root <command>\n`
    );
  } else if (PV.id === "codex") {
    // Codex stores sessions by date, not by project, so there is no folder to
    // name — we matched on the cwd recorded inside each rollout.
    const tried = res.tried ? res.tried.join(", ") : "session_meta.cwd match";
    process.stderr.write(
      `Error: No Codex sessions recorded for this directory.\n\n` +
        `  cwd:       ${res.cwd}\n` +
        `  tried:     ${tried}\n` +
        `  searched:  ${tildify(res.root)}/YYYY/MM/DD/rollout-*.jsonl\n\n` +
        `Run Codex once in this repo, or pass:\n` +
        `  agent-analyzer --codex --project /path/to/repo <command>\n`
    );
  } else {
    const tried = res.tried ? res.tried.join(", ") : "encode(cwd) and parent directories";
    process.stderr.write(
      `Error: No Claude project folder for this directory.\n\n` +
        `  cwd:       ${res.cwd}\n` +
        `  tried:     ${tried}\n` +
        `  expected:  ${tildify(res.root)}/-Users-you-...\n\n` +
        `Start Claude Code once in this repo, or pass:\n` +
        `  agent-analyzer --project /path/to/repo <command>\n` +
        `\nLooking for Codex sessions instead? Add --codex.\n`
    );
  }
  process.exit(1);
}

/** Resolve project or exit 1 with a typed error. */
function mustResolve(flags) {
  const res = PV.resolveProject({ project: flags.project });
  if (!res.ok) failResolution(res);
  return res;
}

/** What to call the on-disk location in output, per provider. */
function dirLabel() {
  return PV.id === "codex" ? "Codex sessions" : "Claude dir";
}

function failSelection(sel, res) {
  switch (sel.code) {
    case "NO_SESSIONS":
      process.stderr.write(
        `Error: No sessions in project folder.\n\n` +
          `  ${dirLabel()}: ${tildify(res.projectDir)}\n` +
          `  Hint: Run ${PV.label} in this repo first.\n`
      );
      break;
    case "NO_SELECTION":
      process.stderr.write(
        `Error: No session selected.\n\n` +
          `  Use: agent-analyzer --session <id|index> <command>\n` +
          `   Or: agent-analyzer --latest <command>\n`
      );
      break;
    case "NOT_FOUND":
      process.stderr.write(
        `Error: Session not found: "${sel.value}"\n\n` +
          `  Available: ${sel.available.join(", ")}\n` +
          `  Or run: agent-analyzer sessions\n`
      );
      break;
    case "INDEX_OUT_OF_RANGE":
      process.stderr.write(
        `Error: Session index ${sel.value} out of range (1–${sel.max}).\n\n` +
          `  Run: agent-analyzer sessions\n`
      );
      break;
    case "AMBIGUOUS_SESSION":
      process.stderr.write(
        `Error: Ambiguous session prefix "${sel.value}" (matches ${sel.matches.length}).\n\n` +
          `  Matches: ${sel.matches.join(", ")}\n` +
          `  Use more characters to disambiguate.\n`
      );
      break;
    default:
      process.stderr.write(`Error: Could not select a session (${sel.code}).\n`);
  }
  process.exit(1);
}

/** Resolve project + select a session, or exit 1 with a typed error.
 *  -s/--session picks a session (number or UUID prefix); otherwise the latest. */
function mustSelect(flags) {
  const res = mustResolve(flags);
  const selector = flags.session;
  const latest = flags.latest || selector === undefined;
  const sel = PV.selectSession(res.projectDir, { selector, latest });
  if (!sel.ok) failSelection(sel, res);
  return { res, session: sel.session };
}

/** Active agent: --agent/-a, else the fallback (usually "main"). */
function agentOf(flags, fallback) {
  return flags.agent ?? fallback;
}

/** "main, s1, s2" — the addressable agents in a loaded session. */
function agentList(s) {
  return ["main", ...s.subagents.map((x) => x.handle ?? x.agentId)].join(", ");
}

function failUnknownAgent(s, agent, sessionId) {
  process.stderr.write(
    `Error: Unknown agent: "${agent}"\n\n` +
      `  Available: ${agentList(s)}\n` +
      `  Try: agent-analyzer --session ${sessionId.slice(0, 8)} spawns\n`
  );
  process.exit(1);
}

// ── commands ──────────────────────────────────────────────────────────────────

function cmdWhere(flags) {
  const res = mustResolve(flags);
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          provider: PV.id,
          projectRoot: res.projectPath,
          claudeDir: res.projectDir,
          sessionsRoot: res.projectRoot,
          resolvedVia: res.method,
          sessions: res.sessions,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  process.stdout.write(
    `Provider:      ${PV.label}\n` +
      `Project root:  ${res.projectPath ?? "(unknown — no recorded cwd)"}\n` +
      // Short label here so the column lines up with the rows above it.
      `${(PV.id === "codex" ? "Codex dir:" : "Claude dir:").padEnd(15)}${tildify(PV.id === "codex" ? res.projectRoot : res.projectDir)}\n` +
      `Resolved via:  ${res.method}\n` +
      `Sessions:      ${res.sessions} jsonl file${res.sessions === 1 ? "" : "s"}\n`
  );
}

function cmdSessions(flags) {
  const res = mustResolve(flags);
  const limit = flags.limit !== undefined ? Number(flags.limit) : undefined;
  const sessions = PV.indexSessions(res.projectDir, {
    search: flags.search,
    since: flags.since,
    limit: Number.isFinite(limit) ? limit : undefined,
  });

  if (flags.json) {
    process.stdout.write(JSON.stringify(sessions, null, 2) + "\n");
    return;
  }

  if (sessions.length === 0) {
    // Listing an empty thing is not an error — like `ls` in an empty directory.
    const total = PV.indexSessions(res.projectDir).length;
    if (total === 0) {
      process.stdout.write(`No sessions in this project yet.\n`);
      return;
    }
    process.stdout.write(`No sessions match your filter (${total} total).\n`);
    return;
  }

  const projectName = res.projectPath ? path.basename(res.projectPath) : path.basename(res.projectDir);
  process.stdout.write(`Project: ${projectName}  [${PV.label}]\n`);
  process.stdout.write(`${dirLabel()}: ${tildify(PV.id === "codex" ? res.projectRoot : res.projectDir)}\n\n`);

  // Codex has no sub-agent transcripts, so that column would always read 0;
  // show the model it ran instead, which is the useful distinguishing field.
  const codex = PV.id === "codex";

  const rows = sessions.map((s) => [
    String(s.num),
    shortTime(s.lastActive),
    String(s.mainLoops),
    codex ? truncate(s.model ?? "—", 14) : String(s.subAgents),
    truncate(s.firstPrompt ?? "(no typed prompt)", 64),
  ]);

  process.stdout.write(
    table(["#", "Last active", "Loops", codex ? "Model" : "Subs", "First prompt"], rows, {
      align: ["right", "left", "right", codex ? "left" : "right", "left"],
    }) + "\n"
  );
  process.stdout.write(`\nPick by the # above:  agent-analyzer loops -s 2   (or just  agent-analyzer loops  for the latest)\n`);
}

function cmdSummary(flags) {
  const { session } = mustSelect(flags);
  const s = PV.loadSession(session.file);
  const started = s.userPrompts[0]?.timestamp ?? s.main.turns[0]?.timestamp ?? null;

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          num: session.num,
          sessionId: s.sessionId,
          firstPrompt: session.firstPrompt,
          started,
          lastActive: session.lastActive,
          gitBranch: session.gitBranch,
          mainLoops: s.main.turns.length,
          subAgents: s.subagents.length,
          spawns: s.spawns.length,
          file: s.sessionPath,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  const out =
    `Session:      #${session.num}  (${s.sessionId})\n` +
    `First prompt: ${truncate(session.firstPrompt ?? "(no typed prompt)", 100)}\n` +
    `Started:      ${started ?? "—"}\n` +
    `Last active:  ${session.lastActive ?? "—"}\n` +
    `Git branch:   ${session.gitBranch ?? "—"}\n` +
    `Main loops:   ${s.main.turns.length}\n` +
    `Sub-agents:   ${s.subagents.length}\n` +
    `Spawns:       ${s.spawns.length}\n` +
    `File:         ${tildify(s.sessionPath)}\n`;
  process.stdout.write(out);
}

function cmdLoops(flags) {
  const { session } = mustSelect(flags);
  const s = PV.loadSession(session.file);
  const report = PV.buildLoopReport(s);

  if (flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  const rawAgent = agentOf(flags, undefined);
  const canonical = rawAgent ? resolveAgent(s, rawAgent) : undefined;
  if (rawAgent && !canonical) failUnknownAgent(s, rawAgent, session.sessionId);
  const lines = [];

  // A single sub-agent: just its loops.
  if (canonical && canonical !== "main") {
    const sub = report.subagents.find((x) => x.agentId === canonical);
    lines.push(`Session: ${report.sessionId}`);
    lines.push(`Agent: ${sub.handle ?? sub.agentId} (${sub.description})`);
    lines.push(`LLM loops: ${sub.loops}`);
    if (sub.spawnedAtMainTurn) lines.push(`Spawned at main turn: ${sub.spawnedAtMainTurn}`);
    process.stdout.write(lines.join("\n") + "\n");
    return;
  }

  const segs = (report.main.segments ?? []).map((seg) => {
    const range = seg.turnRange ? ` (turns ${seg.turnRange[0]}–${seg.turnRange[1]})` : "";
    const tag = seg.kind === "queued" ? " [queued]" : "";
    return { seg, range, tag };
  });

  // Main only.
  if (canonical === "main") {
    lines.push(`Session: ${report.sessionId}`);
    lines.push(`Main agent LLM loops: ${report.main.loops}`);
    if (segs.length) {
      lines.push("", "Per user message:");
      for (const { seg, range, tag } of segs) {
        lines.push(`  ${seg.segment}. ${seg.loops} loop(s)${range}${tag}: ${truncate(seg.trigger, 90)}`);
      }
    }
    process.stdout.write(lines.join("\n") + "\n");
    return;
  }

  // Combined (default).
  lines.push(`Session: ${report.sessionId}`);
  lines.push(`Main agent loops:     ${report.totals.main}`);
  lines.push(`Sub-agent loops:      ${report.totals.subagents} (${report.subagents.length} agent(s))`);
  lines.push(`Combined LLM loops:   ${report.totals.combined}`);
  if (report.spawns) lines.push(`Agent spawns:         ${report.spawns}`);
  if (segs.length) {
    lines.push("", "Main — loops per user message:");
    for (const { seg, range, tag } of segs) {
      lines.push(`  ${seg.segment}. ${seg.loops} loop(s)${range}${tag}`);
      lines.push(`     ${truncate(seg.trigger, 100)}`);
    }
  }
  if (report.subagents.length) {
    lines.push("", "Sub-agents (drill in with -a):");
    for (const x of report.subagents) {
      const at = x.spawnedAtMainTurn ? `, spawned main turn ${x.spawnedAtMainTurn}` : "";
      lines.push(`  ${x.handle ?? x.agentId}: ${x.loops} loop(s) — ${x.description}${at}`);
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
}

function cmdTurns(flags) {
  const { session } = mustSelect(flags);
  const s = PV.loadSession(session.file);
  const agent = agentOf(flags, "main");
  const index = getAgentIndex(s, agent);
  if (!index) failUnknownAgent(s, agent, session.sessionId);

  // Context size sent on a turn ≈ fresh input + cached context the model read.
  const ctxIn = (u) =>
    (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        index.turns.map((t) => ({
          turn: t.turn,
          timestamp: t.timestamp,
          stopReason: t.stopReason,
          tools: t.toolUses.map((u) => u.name),
          usage: t.usage ?? null,
          contextInTokens: t.usage ? ctxIn(t.usage) : null,
        })),
        null,
        2
      ) + "\n"
    );
    return;
  }

  const label = agent === "main" ? "Main agent" : `Agent ${agent}`;
  process.stdout.write(`${label} — ${index.turns.length} turns\n\n`);
  const toolWidth = flags.tools ? 9999 : 40;

  if (flags.tokens) {
    // Context-rot lens: watch the input context grow loop over loop.
    const rows = index.turns.map((t) => {
      const u = t.usage;
      return [
        String(t.turn),
        isoSeconds(t.timestamp),
        ktok(u ? ctxIn(u) : 0),
        ktok(u?.cache_read_input_tokens),
        ktok(u?.input_tokens),
        ktok(u?.output_tokens),
        truncate(t.toolUses.map((x) => x.name).join(", ") || "—", toolWidth),
      ];
    });
    process.stdout.write(
      table(["Turn", "Time (UTC)", "Ctx in", "Cached", "Fresh", "Out", "Tools"], rows, {
        align: ["right", "left", "right", "right", "right", "right", "left"],
      }) + "\n"
    );
    process.stdout.write(`\nCtx in = total input context (cached + fresh). Watch it climb to spot context rot.\n`);
    return;
  }

  const rows = index.turns.map((t) => [
    String(t.turn),
    isoSeconds(t.timestamp),
    t.stopReason ?? "?",
    truncate(t.toolUses.map((u) => u.name).join(", ") || "—", toolWidth),
  ]);
  process.stdout.write(
    table(["Turn", "Time (UTC)", "Stop", "Tools"], rows, { align: ["right", "left", "left", "left"] }) + "\n"
  );
}

function cmdSpawns(flags) {
  const { session } = mustSelect(flags);
  const s = PV.loadSession(session.file);

  const data = s.spawns.map((sp) => {
    const sub = sp.linkedAgent?.agentId
      ? s.subagents.find((x) => x.agentId === sp.linkedAgent.agentId)
      : null;
    return {
      handle: sub?.handle ?? null,
      mainTurn: sp.turn,
      agentId: sub?.agentId ?? null,
      type: sp.subagentType ?? null,
      description: sp.description ?? "",
      subLoops: sub?.index.turns.length ?? null,
      task: sp.prompt || sp.promptPreview || "",
      answer: sub?.answer ?? "",
    };
  });

  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    return;
  }

  if (data.length === 0) {
    process.stdout.write("No Agent/Task spawns in this session.\n");
    return;
  }

  // The hand-off is the useful bit: what each sub-agent was asked, and what it
  // returned. Truncated by default; --full shows the complete task and answer.
  const field = (label, text) => {
    if (!text) return `    ${label} (none)`;
    if (!flags.full) return `    ${label} ${truncate(text, 200)}`;
    const body = String(text).split("\n").map((l) => "      " + l).join("\n");
    return `    ${label}\n${body}`;
  };

  const blocks = data.map((d) => {
    const head = `${d.handle ?? "—"}  [${d.type ?? "?"}]  ${d.description}`;
    const meta = `    spawned main turn ${d.mainTurn}` + (d.subLoops != null ? ` · ${d.subLoops} loops` : "");
    return [head, meta, field("Task:  ", d.task), field("Answer:", d.answer)].join("\n");
  });

  process.stdout.write(blocks.join("\n\n") + "\n");
  process.stdout.write(`\nDrill in:  agent-analyzer context 1 -a ${data[0].handle ?? "s1"}   (its first loop)\n`);
}

function cmdPrompts(flags) {
  const { session } = mustSelect(flags);
  let prompts = PV.extractPrompts(session.file);

  if (flags.segment !== undefined) {
    const n = Number(flags.segment);
    prompts = prompts.filter((p) => p.segment === n);
    if (prompts.length === 0) {
      process.stderr.write(`Error: Segment ${flags.segment} not found.\n\n  Run: agent-analyzer --session ${session.sessionId.slice(0, 8)} prompts\n`);
      process.exit(1);
    }
  }

  if (flags.json) {
    process.stdout.write(JSON.stringify(prompts, null, 2) + "\n");
    return;
  }

  if (prompts.length === 0) {
    process.stdout.write("No user-facing messages in this session.\n");
    return;
  }

  const blocks = prompts.map((p) => {
    const head = `Segment ${p.segment} [${p.kind}]  ${isoSeconds(p.timestamp)}`;
    const body = flags.full ? p.content : truncate(p.content, 200);
    return `${head}\n  ${body.replace(/\n/g, "\n  ")}`;
  });
  process.stdout.write(blocks.join("\n\n") + "\n");
}

function cmdTree(flags) {
  const { session } = mustSelect(flags);
  const s = PV.loadSession(session.file);
  const report = PV.buildLoopReport(s);

  // Group spawns by the main turn that launched them.
  const byTurn = new Map();
  for (const sp of s.spawns) {
    const sub = sp.linkedAgent?.agentId ? s.subagents.find((x) => x.agentId === sp.linkedAgent.agentId) : null;
    if (!byTurn.has(sp.turn)) byTurn.set(sp.turn, []);
    byTurn.get(sp.turn).push({
      handle: sub?.handle ?? "—",
      type: sp.subagentType ?? "?",
      description: sp.description ?? "",
      loops: sub?.index.turns.length ?? null,
      answerLen: (sub?.answer ?? "").length,
    });
  }

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          sessionId: s.sessionId,
          num: session.num,
          mainLoops: report.totals.main,
          subAgents: report.subagents.length,
          combined: report.totals.combined,
          spawns: [...byTurn.entries()].map(([turn, kids]) => ({ turn, agents: kids })),
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  const out = [];
  out.push(
    `Session #${session.num}  ${s.sessionId}` +
      `\n  ${report.totals.main} main loops · ${report.subagents.length} sub-agents · ${report.totals.combined} combined LLM loops\n`
  );
  out.push(`main (${report.totals.main} loops)`);
  const turns = [...byTurn.keys()].sort((a, b) => a - b);
  turns.forEach((turn, ti) => {
    const kids = byTurn.get(turn);
    const lastTurn = ti === turns.length - 1;
    const branch = lastTurn ? "└─" : "├─";
    const pipe = lastTurn ? "   " : "│  ";
    out.push(`${branch} turn ${turn}: spawned ${kids.length} agent${kids.length === 1 ? "" : "s"}`);
    kids.forEach((k, ki) => {
      const kb = ki === kids.length - 1 ? "└─" : "├─";
      const ret = k.answerLen ? `  → returned ${formatChars(k.answerLen)}` : "";
      const loops = k.loops != null ? `${k.loops} loops` : "? loops";
      out.push(`${pipe}${kb} ${k.handle}  ${k.description}  (${loops})${ret}`);
    });
  });
  if (turns.length === 0) out.push("(no sub-agents spawned)");
  process.stdout.write(out.join("\n") + "\n");
  if (turns.length) process.stdout.write(`\nDrill in:  agent-analyzer loops -a s1   ·   agent-analyzer context 1 -a s1\n`);
}

/** Human chars: 2765 → "2.7k chars". */
function formatChars(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k chars` : `${n} chars`;
}

/** Shared turn-number parse + getContext error handling for context/export. */
function loadContext(flags, positionals, mode) {
  const turnArg = positionals[1];
  const turn = Number(turnArg);
  if (turnArg === undefined || !Number.isInteger(turn)) {
    process.stderr.write(`Error: This command needs a turn number.\n\n  Try: agent-analyzer --session <id> ${positionals[0]} 1\n`);
    process.exit(1);
  }
  const { session } = mustSelect(flags);
  const s = PV.loadSession(session.file);
  const agent = agentOf(flags, "main");
  const result = PV.getContext(s, turn, agent, mode);

  if (result.error) {
    if (/Unknown agent/.test(result.error)) {
      failUnknownAgent(s, agent, session.sessionId);
    }
    process.stderr.write(
      `Error: Turn ${turn} not found.\n\n` +
        `  Agent: ${agent}\n` +
        `  Max turn: ${result.maxTurn}\n` +
        `  Try: agent-analyzer --session ${session.sessionId.slice(0, 8)} turns\n`
    );
    process.exit(1);
  }
  return { session, result, agent };
}

/** Print this turn's assistant output (text + tool calls), trimmed for the terminal. */
function writeAssistantResponse(result) {
  if (!result.response) return;
  process.stdout.write(`\n--- Assistant response (turn ${result.turn}) ---\n\n`);
  process.stdout.write(result.response.slice(0, 3000));
  if (result.response.length > 3000) {
    process.stdout.write("\n… (truncated; use: export-prompt " + result.turn + " --include-response --out FILE)");
  }
  process.stdout.write("\n");
}

function cmdContext(flags, positionals) {
  const mode = flags.mode ?? "delta";
  const { result } = loadContext(flags, positionals, mode);

  if (flags.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  const header =
    `Agent: ${result.agent} | Turn: ${result.turn} | Model: ${result.model ?? "?"}\n` +
    `Request: ${result.requestId} | Time: ${result.timestamp}\n`;

  if (mode === "delta") {
    const out = [header, `\n--- Delta (${result.deltaPrompt.length} new blocks this turn) ---\n`];
    for (const [i, block] of result.deltaPrompt.entries()) {
      out.push(`[${i + 1}] role=${block.role}${block.isMeta ? " (meta)" : ""}`);
      const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
      out.push(content.length > 2000 ? content.slice(0, 2000) + "\n… (truncated; use --mode full or export-prompt)" : content);
      out.push("");
    }
    process.stdout.write(out.join("\n"));
    writeAssistantResponse(result);
    return;
  }

  // full
  process.stdout.write(header + "\n");
  process.stdout.write(formatPromptMarkdown(result.fullPrompt, { includeResponse: false }));
  process.stdout.write("\n");
  writeAssistantResponse(result);
}

function cmdExportPrompt(flags, positionals) {
  const { result } = loadContext(flags, positionals, "full");
  const includeResponse = !!flags["include-response"];

  const payload = flags.json
    ? JSON.stringify({ ...result.fullPrompt, response: result.response }, null, 2)
    : formatPromptMarkdown(result.fullPrompt, { includeResponse });

  if (flags.out) {
    fs.writeFileSync(flags.out, payload);
    process.stdout.write(`Wrote ${flags.out}\n`);
    return;
  }
  // MVP default: print to stdout (no silent file writes)
  process.stdout.write(payload + (payload.endsWith("\n") ? "" : "\n"));
}

async function cmdServe(flags) {
  const res = mustResolve(flags);
  const projectName = res.projectPath ? path.basename(res.projectPath) : path.basename(res.projectDir);
  const port = flags.port !== undefined ? Number(flags.port) : 4500;

  const { url } = await serve({
    provider: PV.id,
    projectDir: res.projectDir,
    projectName,
    port: Number.isFinite(port) ? port : 4500,
    open: !flags["no-open"],
  });

  process.stdout.write(
    `agent-analyzer serve — ${projectName}  [${PV.label}]\n` +
      `  ${res.sessions} session${res.sessions === 1 ? "" : "s"} · ${tildify(PV.id === "codex" ? res.projectRoot : res.projectDir)}\n\n` +
      `  Open:  ${url}\n` +
      (flags["no-open"] ? "" : `  (opening in your default browser…)\n`) +
      `\nPress Ctrl-C to stop.\n`
  );

  // Hold the process open until interrupted.
  return new Promise(() => {});
}

function printUsage() {
  process.stdout.write(
    `agent-analyzer — Agent Session Analyzer\n` +
      `Review Claude Code (default) or Codex sessions for the project in your current folder.\n\n` +
      `Pick the agent whose sessions you want to read:\n` +
      `  agent-analyzer serve             Claude Code sessions (default)\n` +
      `  agent-analyzer --codex serve     Codex sessions (~/.codex/sessions)\n` +
      `  agent-analyzer --claude serve    Claude Code, stated explicitly\n\n` +
      `Common commands (operate on the latest session by default):\n` +
      `  agent-analyzer                   List sessions here (same as 'agent-analyzer ls')\n` +
      `  agent-analyzer ls                List sessions, newest first, numbered 1,2,3…\n` +
      `  agent-analyzer summary           Overview of the latest session\n` +
      `  agent-analyzer loops             How many LLM loops it ran\n` +
      `  agent-analyzer turns             Per-turn table (model, stop reason, tools)\n` +
      `  agent-analyzer tree              Session as a tree: main + sub-agents it spawned\n` +
      `  agent-analyzer spawns            Sub-agents it launched (task given → answer returned)\n` +
      `  agent-analyzer prompts           Your messages to it (typed + queued)\n` +
      `  agent-analyzer context <turn>    What the model saw before a turn + its reply\n` +
      `  agent-analyzer serve             Open a web UI to click through sessions visually\n\n` +
      `Pick a different session with -s, or drill into a sub-agent with -a:\n` +
      `  agent-analyzer loops -s 3        Loops of session #3 (number from 'agent-analyzer ls')\n` +
      `  agent-analyzer loops -a s1       Drill into sub-agent s1 (handle from 'agent-analyzer tree'/'spawns')\n` +
      `  agent-analyzer context 5 -a s1   Turn 5 of sub-agent s1\n` +
      `  agent-analyzer turns --tokens    Per-loop context size — watch for context rot\n\n` +
      `Advanced:\n` +
      `  --claude / --codex    Which agent's sessions to read (default: --claude)\n` +
      `  export-prompt <turn>  Full cumulative prompt (stdout; --out FILE to write)\n` +
      `  serve [--port N]      Web UI for this project (--no-open to skip browser)\n` +
      `  where                 Show how agent-analyzer found this project (debug)\n` +
      `  -s, --session <n|id>  Select session by list number or UUID prefix\n` +
      `  -a, --agent main|s1|<id>  loops/turns/context: focus main or a sub-agent\n` +
      `  --project <path>      Use another repo instead of the current folder\n` +
      `  --mode delta|full     context: delta (default) or full cumulative\n` +
      `  --full / --segment N  prompts/spawns: no truncation / only segment N\n` +
      `  --tools               turns: don't truncate tool names\n` +
      `  --tokens              turns: show per-loop context size (rot lens)\n` +
      `  --include-response    export-prompt: append the assistant reply\n` +
      `  --search / --since / --limit   ls: filter the session list\n` +
      `  --json                Machine-readable output (for scripts)\n` +
      `  --help                Show this help\n` +
      `\nEnvironment:\n` +
      `  AGENT_ANALYZER_PROVIDER=claude|codex         Default provider when no flag is given\n` +
      `  CLAUDE_ANALYZER_PROJECT_DIR=path  Use this Claude project folder, skip cwd lookup\n` +
      `  CLAUDE_HOME=path                  Use this dir instead of ~/.claude\n` +
      `  CODEX_ANALYZER_PROJECT_DIR=path   Use this project path for --codex, skip cwd lookup\n` +
      `  CODEX_HOME=path                   Use this dir instead of ~/.codex\n` +
      `\nNotes for --codex:\n` +
      `  Codex stores sessions by DATE (~/.codex/sessions/YYYY/MM/DD), not by project;\n` +
      `  they're matched to your folder via the cwd recorded in each session. Codex has\n` +
      `  no sub-agent transcripts (so tree/spawns are empty) and its reasoning is\n` +
      `  encrypted — you see its reasoning summaries instead.\n`
  );
}

// ── dispatch ──────────────────────────────────────────────────────────────────

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];

  if (flags.help || command === "help") {
    printUsage();
    process.exit(0);
  }

  const picked = resolveProviderName(flags);
  if (!picked.ok) {
    if (picked.code === "CONFLICT") {
      process.stderr.write(`Error: Pass either --claude or --codex, not both.\n`);
    } else {
      process.stderr.write(
        `Error: Unknown provider: "${picked.value}"\n\n  Known: ${PROVIDER_IDS.join(", ")}\n`
      );
    }
    process.exit(1);
  }
  PV = getProvider(picked.id);

  try {
    switch (command) {
      case "where":
        cmdWhere(flags);
        break;
      case "sessions":
      case "list":
      case "ls":
        cmdSessions(flags);
        break;
      case "summary":
        cmdSummary(flags);
        break;
      case "loops":
        cmdLoops(flags);
        break;
      case "turns":
        cmdTurns(flags);
        break;
      case "spawns":
        cmdSpawns(flags);
        break;
      case "tree":
        cmdTree(flags);
        break;
      case "prompts":
        cmdPrompts(flags);
        break;
      case "context":
        cmdContext(flags, positionals);
        break;
      case "export-prompt":
        cmdExportPrompt(flags, positionals);
        break;
      case "serve":
      case "web":
        cmdServe(flags).catch((err) => {
          process.stderr.write(`Error: ${err.message}\n`);
          process.exit(2);
        });
        break;
      case undefined:
        // Bare `agent-analyzer` lists the folder's sessions — the most common thing.
        cmdSessions(flags);
        break;
      default:
        process.stderr.write(`Error: Unknown command: ${command}\n\nRun: agent-analyzer --help\n`);
        process.exit(1);
    }
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }
}

main();
