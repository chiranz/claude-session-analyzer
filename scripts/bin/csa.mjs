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
import { indexSessions, truncate } from "../lib/session-index.mjs";
import { table, shortTime, shortId } from "../lib/format/terminal.mjs";

// ── tiny arg parser ───────────────────────────────────────────────────────────

/** Split argv into { command, positionals, flags }. Flags take the next token
 *  as a value unless they are known booleans. */
const BOOLEAN_FLAGS = new Set(["--latest", "--json", "--no-pager", "--help", "--full", "--tools", "--include-response"]);

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      if (BOOLEAN_FLAGS.has(tok)) {
        flags[key] = true;
      } else {
        flags[key] = argv[++i];
      }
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
    // Distinguish "no sessions at all" from "filter matched nothing" (spec §8.2).
    const total = indexSessions(res.projectDir).length;
    if (total === 0) {
      process.stderr.write(
        `Error: No sessions in project folder.\n\n` +
          `  Claude dir: ${tildify(res.projectDir)}\n` +
          `  Hint: Run Claude Code in this repo first.\n`
      );
      process.exit(1);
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
  process.stdout.write(`\nUse: csa --session 1 loops\n`);
}

function printUsage() {
  process.stdout.write(
    `csa — Claude Session Analyzer\n\n` +
      `Usage: csa [global flags] <command> [args]\n\n` +
      `Commands:\n` +
      `  where                 Show how csa resolved the project\n` +
      `  sessions (list)       List sessions for the resolved project\n` +
      `\nGlobal flags:\n` +
      `  --project <path>      Project root (default: infer from cwd)\n` +
      `  --json                Machine-readable output\n` +
      `  --help                Show help\n` +
      `\nsessions flags:\n` +
      `  --search <text>       Filter by first-prompt text\n` +
      `  --since <7d|24h|ISO>  Last active within window\n` +
      `  --limit <n>           Max rows\n`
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
        cmdSessions(flags);
        break;
      case undefined:
        // REPL lands here later; for now show usage.
        printUsage();
        process.exit(1);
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
