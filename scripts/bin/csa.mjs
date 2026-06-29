#!/usr/bin/env node
/**
 * csa — Claude Session Analyzer CLI.
 *
 * Library does the work; this file only parses args, dispatches, and prints.
 * stdout = human output, stderr = errors. Exit codes: 0 ok, 1 user error,
 * 2 internal/parse error (spec §4).
 */

import os from "node:os";
import path from "node:path";
import { resolveProject } from "../lib/project-resolver.mjs";
import { indexSessions, selectSession, truncate } from "../lib/session-index.mjs";
import fs from "node:fs";
import { loadSession, getAgentIndex, getContext, extractPrompts } from "../lib/session-loader.mjs";
import { buildLoopReport } from "../lib/loop-report.mjs";
import { formatPromptMarkdown } from "../lib/prompt-builder.mjs";
import { table, shortTime, shortId, isoSeconds } from "../lib/format/terminal.mjs";

// ── tiny arg parser ───────────────────────────────────────────────────────────

/** Split argv into { command, positionals, flags }. Flags take the next token
 *  as a value unless they are known booleans. Short flags expand to long keys. */
const BOOLEAN_FLAGS = new Set(["--latest", "--json", "--no-pager", "--help", "--full", "--tools", "--include-response"]);
const SHORT_VALUE = { "-s": "session" }; // -s N  →  flags.session = N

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
        `\n\nUse: csa --project /exact/root <command>\n`
    );
  } else {
    const tried = res.tried ? res.tried.join(", ") : "encode(cwd) and parent directories";
    process.stderr.write(
      `Error: No Claude project folder for this directory.\n\n` +
        `  cwd:       ${res.cwd}\n` +
        `  tried:     ${tried}\n` +
        `  expected:  ${tildify(res.root)}/-Users-you-...\n\n` +
        `Start Claude Code once in this repo, or pass:\n` +
        `  csa --project /path/to/repo <command>\n`
    );
  }
  process.exit(1);
}

/** Resolve project or exit 1 with a typed error. */
function mustResolve(flags) {
  const res = resolveProject({ project: flags.project });
  if (!res.ok) failResolution(res);
  return res;
}

function failSelection(sel, res) {
  switch (sel.code) {
    case "NO_SESSIONS":
      process.stderr.write(
        `Error: No sessions in project folder.\n\n` +
          `  Claude dir: ${tildify(res.projectDir)}\n` +
          `  Hint: Run Claude Code in this repo first.\n`
      );
      break;
    case "NO_SELECTION":
      process.stderr.write(
        `Error: No session selected.\n\n` +
          `  Use: csa --session <id|index> <command>\n` +
          `   Or: csa --latest <command>\n` +
          `   Or: csa   (interactive)\n`
      );
      break;
    case "NOT_FOUND":
      process.stderr.write(
        `Error: Session not found: "${sel.value}"\n\n` +
          `  Available: ${sel.available.join(", ")}\n` +
          `  Or run: csa sessions\n`
      );
      break;
    case "INDEX_OUT_OF_RANGE":
      process.stderr.write(
        `Error: Session index ${sel.value} out of range (1–${sel.max}).\n\n` +
          `  Run: csa sessions\n`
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
 *  Selection priority: -s/--session  >  CSA_SESSION env (pin)  >  latest.
 *  So the common case needs no flag, and you can `export CSA_SESSION=3` to pin
 *  one session for your shell. UUID prefixes work everywhere a number does. */
function mustSelect(flags) {
  const res = mustResolve(flags);
  const selector = flags.session ?? (process.env.CSA_SESSION || undefined);
  const latest = flags.latest || selector === undefined;
  const sel = selectSession(res.projectDir, { selector, latest });
  if (!sel.ok) failSelection(sel, res);
  return { res, session: sel.session };
}

/** Active agent: --agent  >  CSA_AGENT env (pin)  >  fallback. */
function agentOf(flags, fallback) {
  return flags.agent ?? (process.env.CSA_AGENT || undefined) ?? fallback;
}

// ── commands ──────────────────────────────────────────────────────────────────

function cmdWhere(flags) {
  const res = mustResolve(flags);
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          projectRoot: res.projectPath,
          claudeDir: res.projectDir,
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
    `Project root:  ${res.projectPath ?? "(unknown — no recorded cwd)"}\n` +
      `Claude dir:    ${tildify(res.projectDir)}\n` +
      `Resolved via:  ${res.method}\n` +
      `Sessions:      ${res.sessions} jsonl file${res.sessions === 1 ? "" : "s"}\n`
  );
}

function cmdSessions(flags) {
  const res = mustResolve(flags);
  const limit = flags.limit !== undefined ? Number(flags.limit) : undefined;
  const sessions = indexSessions(res.projectDir, {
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
    const total = indexSessions(res.projectDir).length;
    if (total === 0) {
      process.stdout.write(`No sessions in this project yet.\n`);
      return;
    }
    process.stdout.write(`No sessions match your filter (${total} total).\n`);
    return;
  }

  const projectName = res.projectPath ? path.basename(res.projectPath) : path.basename(res.projectDir);
  process.stdout.write(`Project: ${projectName}\n`);
  process.stdout.write(`Claude dir: ${tildify(res.projectDir)}\n\n`);

  const rows = sessions.map((s, i) => [
    String(i + 1),
    shortTime(s.lastActive),
    String(s.mainLoops),
    String(s.subAgents),
    shortId(s.sessionId),
    truncate(s.firstPrompt ?? "(no typed prompt)", 60),
  ]);

  process.stdout.write(
    table(["#", "Last active", "Loops", "Subs", "Session", "First prompt"], rows, {
      align: ["right", "left", "right", "right", "left", "left"],
    }) + "\n"
  );
  process.stdout.write(`\nPick by the # above:  csa loops -s 2   (or just  csa loops  for the latest)\n`);
}

function cmdSummary(flags) {
  const { session } = mustSelect(flags);
  const s = loadSession(session.file);
  const started = s.userPrompts[0]?.timestamp ?? s.main.turns[0]?.timestamp ?? null;

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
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
    `Session:      ${s.sessionId}\n` +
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
  const report = buildLoopReport(loadSession(session.file));

  if (flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  const agent = agentOf(flags, undefined);
  const lines = [];

  if (agent && agent !== "main") {
    const sub = report.subagents.find((x) => x.agentId === agent);
    if (!sub) {
      process.stderr.write(
        `Error: Unknown agent: "${agent}"\n\n` +
          `  Available: main, ${report.subagents.map((x) => x.agentId).join(", ") || "(none)"}\n` +
          `  Try: csa --session ${session.sessionId.slice(0, 8)} spawns\n`
      );
      process.exit(1);
    }
    lines.push(`Session: ${report.sessionId}`);
    lines.push(`Agent: ${sub.agentId} (${sub.description})`);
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

  if (agent === "main") {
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
    lines.push("", "Sub-agents:");
    for (const x of report.subagents) {
      const at = x.spawnedAtMainTurn ? `, spawned main turn ${x.spawnedAtMainTurn}` : "";
      lines.push(`  ${x.agentId}: ${x.loops} loop(s) — ${x.description}${at}`);
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
}

function cmdTurns(flags) {
  const { session } = mustSelect(flags);
  const s = loadSession(session.file);
  const agent = agentOf(flags, "main");
  const index = getAgentIndex(s, agent);
  if (!index) {
    process.stderr.write(
      `Error: Unknown agent: "${agent}"\n\n` +
        `  Available: main, ${s.subagents.map((x) => x.agentId).join(", ") || "(none)"}\n` +
        `  Try: csa --session ${session.sessionId.slice(0, 8)} spawns\n`
    );
    process.exit(1);
  }

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        index.turns.map((t) => ({
          turn: t.turn,
          timestamp: t.timestamp,
          stopReason: t.stopReason,
          tools: t.toolUses.map((u) => u.name),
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
  const s = loadSession(session.file);

  const data = s.spawns.map((sp) => {
    const agentId = sp.linkedAgent?.agentId ?? null;
    const subLoops = agentId
      ? s.subagents.find((x) => x.agentId === agentId)?.index.turns.length ?? null
      : null;
    return {
      mainTurn: sp.turn,
      agentId,
      type: sp.subagentType ?? null,
      description: sp.description ?? "",
      subLoops,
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

  const rows = data.map((d) => [
    String(d.mainTurn),
    d.agentId ?? "—",
    d.type ?? "?",
    truncate(d.description, 40),
    d.subLoops === null ? "?" : String(d.subLoops),
  ]);
  process.stdout.write(
    table(["Main turn", "Agent ID", "Type", "Description", "Sub loops"], rows, {
      align: ["right", "left", "left", "left", "right"],
    }) + "\n"
  );
}

function cmdPrompts(flags) {
  const { session } = mustSelect(flags);
  let prompts = extractPrompts(session.file);

  if (flags.segment !== undefined) {
    const n = Number(flags.segment);
    prompts = prompts.filter((p) => p.segment === n);
    if (prompts.length === 0) {
      process.stderr.write(`Error: Segment ${flags.segment} not found.\n\n  Run: csa --session ${session.sessionId.slice(0, 8)} prompts\n`);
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

/** Shared turn-number parse + getContext error handling for context/export. */
function loadContext(flags, positionals, mode) {
  const turnArg = positionals[1];
  const turn = Number(turnArg);
  if (turnArg === undefined || !Number.isInteger(turn)) {
    process.stderr.write(`Error: This command needs a turn number.\n\n  Try: csa --session <id> ${positionals[0]} 1\n`);
    process.exit(1);
  }
  const { session } = mustSelect(flags);
  const s = loadSession(session.file);
  const agent = agentOf(flags, "main");
  const result = getContext(s, turn, agent, mode);

  if (result.error) {
    if (/Unknown agent/.test(result.error)) {
      process.stderr.write(
        `Error: Unknown agent: "${agent}"\n\n` +
          `  Available: main, ${s.subagents.map((x) => x.agentId).join(", ") || "(none)"}\n` +
          `  Try: csa --session ${session.sessionId.slice(0, 8)} spawns\n`
      );
    } else {
      process.stderr.write(
        `Error: Turn ${turn} not found.\n\n` +
          `  Agent: ${agent}\n` +
          `  Max turn: ${result.maxTurn}\n` +
          `  Try: csa --session ${session.sessionId.slice(0, 8)} turns\n`
      );
    }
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

function printUsage() {
  process.stdout.write(
    `csa — Claude Session Analyzer\n` +
      `Review Claude Code sessions for the project in your current folder.\n\n` +
      `Common commands (operate on the latest session by default):\n` +
      `  csa                   List sessions here (same as 'csa ls')\n` +
      `  csa ls                List sessions, newest first, numbered 1,2,3…\n` +
      `  csa summary           Overview of the latest session\n` +
      `  csa loops             How many LLM loops it ran\n` +
      `  csa turns             Per-turn table (model, stop reason, tools)\n` +
      `  csa spawns            Sub-agents it launched\n` +
      `  csa prompts           Your messages to it (typed + queued)\n` +
      `  csa context <turn>    What the model saw before a turn + its reply\n\n` +
      `Pick a different session with -s and the number from 'csa ls':\n` +
      `  csa loops -s 3        Loops of session #3\n` +
      `  csa context 5 -s 3    Turn 5 of session #3\n\n` +
      `Advanced:\n` +
      `  export-prompt <turn>  Full cumulative prompt (stdout; --out FILE to write)\n` +
      `  where                 Show how csa found this project (debug)\n` +
      `  -s, --session <n|id>  Select session by list number or UUID prefix\n` +
      `  --project <path>      Use another repo instead of the current folder\n` +
      `  --agent main|<id>     loops/turns/context: focus one agent\n` +
      `  --mode delta|full     context: delta (default) or full cumulative\n` +
      `  --full / --segment N  prompts: no truncation / only segment N\n` +
      `  --tools               turns: don't truncate tool names\n` +
      `  --include-response    export-prompt: append the assistant reply\n` +
      `  --search / --since / --limit   ls: filter the session list\n` +
      `  --json                Machine-readable output (for scripts)\n` +
      `  --help                Show this help\n` +
      `\nEnvironment (pin defaults for your shell):\n` +
      `  CSA_SESSION=3         Use session #3 unless -s overrides it\n` +
      `  CSA_AGENT=<id>        Focus a sub-agent unless --agent overrides it\n` +
      `  CSA_PROJECT_DIR=path  Use this Claude project folder, skip cwd lookup\n`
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
      case "prompts":
        cmdPrompts(flags);
        break;
      case "context":
        cmdContext(flags, positionals);
        break;
      case "export-prompt":
        cmdExportPrompt(flags, positionals);
        break;
      case undefined:
        // Bare `csa` lists the folder's sessions — the most common thing.
        cmdSessions(flags);
        break;
      default:
        process.stderr.write(`Error: Unknown command: ${command}\n\nRun: csa --help\n`);
        process.exit(1);
    }
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }
}

main();
