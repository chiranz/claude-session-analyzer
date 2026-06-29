# CSA Implementation Plan

Working plan for implementing the spec in [`spec.md`](./spec.md). This is the
reference document — update it as steps complete or decisions change.

## Decisions (locked)

- **Scope:** Plan covers v0.1 + v0.2, but build v0.1 first and ship it usable
  before starting v0.2.
- **Testing:** `node:test` suite with real fixtures (resolver + parsing have
  tricky edge cases).
- **Packaging:** `package.json` + `csa` bin + `npm link` set up up front so
  `csa` works globally while building.

## Where things stand

`scripts/` holds the two existing files (verified identical to the WETH10
playground originals):

- **`scripts/claude-session-analyzer.mjs`** (777 lines) — a working CLI, but it
  takes an **explicit `<session.jsonl>` path** and writes files by default.
  Commands today: `plan`, `summary`, `loops`, `context`, `export-prompt`.
- **`scripts/lib/prompt-builder.mjs`** (372 lines) — full-prompt reconstruction
  from the `parentUuid` graph. Reusable as-is.

The core parsing engine (`indexAgent`, `loadSession`, `discoverSubagents`,
`findAgentSpawns`, `getContext`, `buildLoopReport`, `segmentMainLoops`) already
works correctly against real data. **The gap is everything around it**:
resolving the project folder from cwd, listing/selecting sessions without UUIDs,
the new commands, terminal-first defaults, and the REPL.

The real `~/.claude/projects/` layout matches the spec exactly — subagent meta
files, sidechain jsonl, recorded `cwd` per event. This repo is itself a Claude
project, so it's a built-in test fixture.

**Technical flag:** the spec's `encodeProjectPath` regex `/[/ ~_]/g` does **not**
handle `.` (dots) in paths. No folder on disk currently has dots, so Claude's
real behavior can't be confirmed empirically — verify against a dotted path
during Step 1 rather than guess.

## Target structure (spec §4)

```
package.json                       # NEW — "csa" bin, npm link
scripts/
├── bin/csa.mjs                    # NEW — CLI arg parsing + dispatch + REPL
├── lib/
│   ├── project-resolver.mjs       # NEW — §3 resolution + errors
│   ├── session-index.mjs          # NEW — discover + summarize sessions
│   ├── session-loader.mjs         # EXTRACT from analyzer (loadSession, indexAgent…)
│   ├── loop-report.mjs            # EXTRACT (buildLoopReport, segmentMainLoops)
│   ├── prompt-builder.mjs         # KEEP as-is
│   └── format/terminal.mjs        # NEW — tables, truncate, pager
└── claude-session-analyzer.mjs    # SHRINK to thin legacy wrapper → csa
test/
├── fixtures/                      # small hand-built JSONL + a real session copy
└── *.test.mjs                     # node:test
```

**Design rules (spec §4):** library does work / CLI only prints; stdout =
output, stderr = errors; exit codes 0/1/2; no file writes except `--out`; pure
functions taking paths in, data out.

## Phase 1 — v0.1 (must ship)

Sequenced so the tool is usable as early as possible. Each step ends in
something runnable.

### Step 1 — `project-resolver.mjs` + `csa where` + package.json/bin
- `encodeProjectPath`, plus resolution order: `--project` → `CSA_PROJECT_DIR` →
  already-inside-claude-dir → `encode(cwd)` → parent walk → fallback cwd-scan →
  typed errors (§8.1). Honor `CLAUDE_HOME`.
- Stand up `package.json` + `bin: { csa }` + `npm link` so `csa where` runs
  globally now.
- *Proves folder resolution from any cwd — the headline feature.*
- **Verify:** Claude's real encoding for `.` (dots) before trusting the regex.
- **Tests:** encode table (incl. `_`, space, `~`, dot edge case), walk-up,
  already-in-dir detection, ambiguous-scan error.

### Step 2 — `session-index.mjs` + `csa sessions`
- Scan `*.jsonl` in project dir; per session derive `firstPrompt`, `mainLoops`
  (distinct `requestId`), `subAgents` (count `agent-*.meta.json`), `lastActive`,
  `gitBranch`. Sort by last active.
- `format/terminal.mjs`: aligned table + 120-char truncation.
- *Fixes the UUID-confusion problem — the core value prop.*
- **Tests:** index fields against a fixture session; empty-project error.

### Step 3 — Extract engine into `lib/session-loader.mjs` + `lib/loop-report.mjs`
- Move `readJsonl`, `indexAgent`, `discoverSubagents`, `findAgentSpawns`,
  `linkSpawnsToSubagents`, `loadSession`, `getContext`, `getAgentIndex` →
  `session-loader.mjs`. Move `buildLoopReport`, `segmentMainLoops` →
  `loop-report.mjs`. No behavior change.
- **Decision (changed from spec):** delete `claude-session-analyzer.mjs`
  entirely rather than keep it as a "thin legacy wrapper". Nothing imports the
  old path-based CLI and `csa` replaces it, so a wrapper would be dead weight.
  The markdown `plan` command and CLI printers are dropped; `csa` reimplements
  display in Steps 4–5.
- **Regression guard used:** before deleting, proved the extracted modules
  produce byte-identical `loops --json` and `context` (delta + full, turns
  1/5/10) output to the old monolith across three real sessions. Then added a
  hermetic synthetic fixture covering spawns, queued segments, and deltas.

### Step 4 — Global flags + session selection + wire `loops`, `summary`, `turns`, `spawns`, `prompts`
- `bin/csa.mjs` parses global flags `--project`, `--session <id|index>`,
  `--latest`, `--json`, `--no-pager`. Session selector resolves partial-UUID
  prefix or list index → jsonl path (priority: `--session` > `--latest` →
  error, §5).
- Terminal formatters for each command (`turns`, `spawns`, `prompts` are new
  printers over existing data; `loops`/`summary` reuse existing logic).
  `prompts` supports `--full`/`--segment`; `turns` supports `--agent`/`--tools`.
- **Tests:** selector resolution (prefix, index, not-found, none-selected
  errors §8.2); `--json` shape for `loops`.

### Step 5 — `context` + flip `export-prompt` to stdout-default
- `context <turn>` default `--mode delta`, `--mode full`; `--agent`; `--json`.
- `export-prompt <turn>` prints to stdout by default, writes only with `--out`
  (inverts current behavior). Keep `--include-response`, `--json`.
- **Tests:** turn-out-of-range and unknown-agent errors (§8.3); `--out` writes,
  bare invocation does not.

### Step 6 — ~~Minimal REPL~~ → Dropped; replaced by env pinning
- **Decision (changed from spec):** the REPL existed only to hold an active
  session + active agent so you didn't retype `--session`/`--agent`. The UX
  redesign already removed that friction (latest-default + `-s N`), and the
  shell is itself a better REPL (history, editing, pipes). Building it would
  also force refactoring every handler off `process.exit`. Net value was low.
- **Replacement:** `CSA_SESSION` and `CSA_AGENT` env vars pin a session/agent
  for the shell — the one real benefit, ~15 lines, composable and testable.
  Priority: `-s`/`--agent` flag > env pin > latest/main.
- **Tests:** env pinning, flag-overrides-env, default-when-unset (CLI suite).

**End of Phase 1:** all v0.1 checkboxes (spec §11), `csa` global, real test
suite, no regressions.

## UX redesign (terminal ergonomics)

Mid-build, reworked the CLI surface for terminal familiarity (the spec's
`--session`-on-every-command shape was correct but clunky). Decisions:

- **Default to the latest session.** Every per-session command (`loops`,
  `turns`, `summary`, `context`, …) operates on the newest session with no
  flag. The common case needs zero flags.
- **`-s N` selects another session** by the number shown in `csa ls` (1 =
  newest). `--session` and UUID prefixes still work for power users / scripts.
  `--latest` kept as a (now-redundant) alias.
- **`csa` (bare) and `csa ls` list sessions.** `ls` joins `sessions`/`list` as
  an alias. The interactive REPL moves to `csa -i` / `csa repl` (Step 6).
- **Listing an empty project is success, not an error** (exit 0, friendly
  message) — like `ls` in an empty directory. Selection commands still error
  when there are genuinely no sessions to act on.
- **Two-tier help:** common commands up top (no flags), advanced flags below.

This keeps every documented capability; it only makes the simple things simple.

### Stable handles + hidden UUIDs (follow-up)

UUIDs are unmemorable and the recency-based `#` drifted (replying in an old
session renumbered everything). Fixed:

- **Stable numbers:** sessions are numbered by **creation order** (oldest = 1)
  in `indexSessions`, so a session keeps its `#` forever. The list still
  displays newest-first, so numbers read descending (newest = highest). `-s N`
  selects by this stable number.
- **UUIDs hidden from `csa ls`:** the raw-UUID column is gone; the full UUID
  shows only in `csa summary` (alongside `#N`) and `--json`.
- Slugs and custom nicknames were considered and declined for now.

## Sub-agents as first-class (auditing)

Research finding: a session is a **tree of agent timelines**. Each sub-agent
lives in `<sessionId>/subagents/agent-<hex>.{jsonl,meta.json}`, is structurally
a full session (user/assistant, `isSidechain:true`, requestId loops), and the
hand-off is fully recoverable — the `Agent` tool_use carries the task prompt,
`meta.toolUseId` links to the child, and the child's **final assistant message
is byte-identical to the `tool_result`** returned to the parent. All real data
is `spawnDepth:1` (flat, no nesting yet).

Made sub-agents first-class for debugging (incl. context rot):

- **Short stable handles** `s1, s2, …` by spawn order, usable as `-a s1`
  (mirrors the session-number fix). `resolveAgent` accepts handle / full id /
  prefix; `getAgentIndex` resolves it. `loops`/`turns`/`context`/`export-prompt`
  all take `-a`.
- **`csa tree`** — the session as main + spawned children, grouped by the main
  turn that launched them, with loops and returned size per child.
- **`csa spawns` enriched** — shows the task each sub-agent was given and the
  answer it returned (the hand-off), `--full` for untruncated, `--json` structured.
- **`csa turns --tokens`** — per-loop context size (cached + fresh input) so you
  can watch context climb and spot rot. Works for main and sub-agents.

## Phase 2 — v0.2 (after v0.1 ships)

- **`memory`** command + `memory show` — list project memory files (link via
  `originSessionId` where present), paginated content.
- **`--search`** (filter prompt text) and **`--since`** (`7d`/`24h`/ISO) on
  `sessions`, plus `--limit`.
- **Pager** in `format/terminal.mjs` — auto `less -R` when output > 8000 chars /
  > 40 lines; respects `--no-pager` and `CSA_NO_PAGER`.
- npm link polish / `csa --help` documenting env overrides (§8.5) and known
  limitations (§10).

**Out of scope (spec §11):** web UI, SQLite, cross-project search, editing/replay,
Cursor adapter.

## Risks / things to watch

1. **Dot-in-path encoding** — verify Claude's real encoding before trusting the
   regex (Step 1).
2. **Refactor regression** — golden-output tests on a real session before/after
   extraction (Step 3) are the safety net.
3. **Timestamp-based segmenting** — `segmentMainLoops` slices turns by timestamp
   windows; keep existing logic, cover with a fixture that has both typed and
   queued boundaries.
4. **Partial-UUID ambiguity** — if a prefix matches 2+ sessions, error clearly
   rather than pick.

## Progress log

- [x] Step 1 — resolver + `csa where` + package.json/bin (npm-linked; 16 resolver tests pass)
- [x] Step 2 — session-index + `csa sessions` (table + --search/--since/--limit/--json; 10 index tests pass)
- [x] Step 3 — extract engine into lib/session-loader + lib/loop-report; deleted the monolith (proven byte-identical on 3 real sessions; 7 loader tests; 33 total)
- [x] Step 4 — global flags (--session/--latest) + selector + loops/summary/turns/spawns/prompts wired end-to-end (44 tests; verified against real WETH10 sessions)
- [x] Step 5 — context (delta default / full) + export-prompt flipped to stdout-default (--out to write); 10 CLI integration tests; 54 total
- [x] Step 6 — REPL dropped; replaced by CSA_SESSION/CSA_AGENT env pinning (63 tests)
- [x] **v0.1 shipped** — all 9 commands, terminal-friendly ergonomics, env pins
- [x] `csa serve` — zero-dep web UI (Dark IDE theme) for visual users. A Node
  `http` server (`lib/serve.mjs`) reuses the existing engine (indexSessions /
  loadSession / buildLoopReport / extractPrompts) plus a new `lib/transcript.mjs`
  that pairs each tool CALL with its tool RESULT. Static assets in `scripts/web/`.
  One scrollable transcript per agent with the typed prompts as anchored blocks;
  sub-agents are first-class — agent tabs + inline `↳ open sN` spawn links drill
  in. Verified end-to-end in-browser against a 76-loop / 5-sub-agent session.
  4 transcript tests added (78 total). (Spec §11 listed Web UI as out-of-scope;
  pulled in by explicit request.)
- [ ] Phase 2 — memory, search/since already partly in, pager, help polish
