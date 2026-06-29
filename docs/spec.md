# CSA — Claude Session Analyzer
## Complete MVP Specification

**Tool name:** `csa` (Claude Session Analyzer)  
**Purpose:** Review Claude Code sessions from your terminal, using your **current working directory** to find the right session folder — without memorizing UUID filenames.

**Status:** Spec for implementation. Core parsing logic already exists in `scripts/claude-session-analyzer.mjs` and `scripts/lib/prompt-builder.mjs`.

---

## 1. What problem this solves

Claude Code stores sessions under `~/.claude/projects/` using encoded folder names and UUID session files. That makes debugging hard:

```
f266fcfb-5a91-4e46-b6b2-04c9d47c41bc.jsonl   ← what session is this?
```

CSA should let you run this from your repo:

```bash
cd /Users/chiranjibipoudyal/programming/learn/WETH10
csa sessions
```

…and see:

```
#  Date        Loops  Subs  Session       First prompt
1  Jun 29      10     1     f266fcfb…     Audit @contracts/external/gvToken/GvToken.sol …
2  Jun 25      76     5     c7963f42…     Use spec extraction skill and extract the spec …
```

---

## 2. Claude Code filesystem layout

### 2.1 Top-level Claude directories

```
~/.claude/
├── projects/                    ← session transcripts (per project)
│   └── -Users-you-project-name/ ← encoded project path (see §3)
├── sessions/                    ← live CLI session registry (pid → cwd)
│   └── 19960.json
├── memory/                      ← NOT used; project memory is under projects/<hash>/memory/
└── history.jsonl                ← global command history (out of scope for MVP)
```

### 2.2 Per-project folder

Claude creates **one folder per project root** (where you started Claude Code):

```
~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10/
├── <sessionId>.jsonl                    ← main agent log
├── <sessionId>/                         ← session-scoped artifacts
│   ├── subagents/
│   │   ├── agent-<id>.meta.json         ← links spawn → sub-agent
│   │   └── agent-<id>.jsonl             ← sub-agent sidechain log
│   └── tool-results/                    ← optional large tool outputs
├── memory/                              ← cross-session project memory
│   ├── MEMORY.md
│   └── gvtoken-nversion-audit.md
└── (your scripts, exports, etc.)        ← not created by Claude; safe to add
```

### 2.3 Session ID naming

| Artifact | Pattern | Created by |
|----------|---------|------------|
| Main log | `{uuid}.jsonl` | Claude Code |
| Sub-agent log | `{sessionId}/subagents/agent-{hex}.jsonl` | Claude Code |
| Sub-agent meta | `{sessionId}/subagents/agent-{hex}.meta.json` | Claude Code |
| Session map | `{sessionId}-session-map.md` | CSA (optional export) |
| Prompt dump | `{sessionId}-turn-{N}-prompt.md` | CSA (optional export) |

**MVP rule:** CSA prints to **terminal by default**. Files are written only with `--out`.

### 2.4 What lives inside a JSONL line

Each line is one JSON event. Important fields:

| Field | Meaning |
|-------|---------|
| `type` | `user`, `assistant`, `attachment`, `queue-operation`, etc. |
| `sessionId` | UUID tying all files together |
| `requestId` | One LLM API call (may span multiple `assistant` lines) |
| `parentUuid` | Conversation graph link |
| `promptSource: "typed"` | Real user message (not tool result) |
| `cwd` | Project path when event was recorded |
| `isSidechain: true` | Sub-agent event (only in sub-agent JSONL) |

**Terminology (used consistently in CSA):**

- **Loop** = one LLM API call = one `requestId` = one “turn” in the current analyzer
- **Segment** = work between user typed messages (or queued notifications)
- **Spawn** = main agent calling `Agent` / `Task` tool

---

## 3. Project folder naming (Claude Code encoding)

Claude Code maps an absolute project path to a folder name under `~/.claude/projects/`.

### 3.1 Encoding algorithm

```javascript
function encodeProjectPath(absolutePath) {
  // Resolve symlinks and normalize (path.resolve)
  return absolutePath.replace(/[/ ~_]/g, "-");
}
```

**Rules:**
1. Start from the **absolute** path (resolve `.`, `..`, symlinks).
2. Replace every `/`, space, `~`, and `_` with `-`.
3. The leading `/` becomes a leading `-`.

**Examples:**

| Real project path | Claude projects folder |
|-------------------|------------------------|
| `/Users/chiranjibipoudyal/programming/learn/WETH10` | `-Users-chiranjibipoudyal-programming-learn-WETH10` |
| `/Users/chiranjibipoudyal/programming/side_projects/auoditr` | `-Users-chiranjibipoudyal-programming-side-projects-auoditr` |
| `/Users/.../Library/Mobile Documents/iCloud~md~obsidian/Documents/my-vault` | `-Users-...-Library-Mobile-Documents-iCloud-md-obsidian-Documents-my-vault` |

Note: `_` in `side_projects` becomes `-` in the folder name. Always use the encoding above; do not guess.

### 3.2 How CSA resolves “which project folder?”

Resolution order (first match wins):

```
1. --project <path>           explicit override
2. CSA_PROJECT_DIR env var    explicit override
3. cwd is already inside ~/.claude/projects/<encoded>/  → use that folder directly
4. encode(cwd) exists         → use it
5. Walk up parent directories, encode each, until one exists
6. Fallback: scan *.jsonl in all project dirs for matching event.cwd (prefix match)
7. Fail with clear error (see §8)
```

**Example — deep subdirectory:**

```bash
cd /Users/chiranjibipoudyal/programming/learn/WETH10/contracts/external/gvToken
csa sessions
# resolves to: ~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10
```

**Example — already in Claude project dir (your playground):**

```bash
cd ~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10
csa sessions
# detects this IS the project dir; no walk needed
```

**Example — explicit override:**

```bash
csa --project /Users/chiranjibipoudyal/programming/learn/WETH10 sessions
CSA_PROJECT_DIR=~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10 csa loops
```

### 3.3 What CSA cannot know from cwd alone

| Situation | What CSA knows | What it does not know |
|-----------|----------------|------------------------|
| cwd = project root | Exact project dir | Which session you mean → default `--latest` or REPL pick |
| cwd = subfolder of project | Project dir via walk-up | Same |
| cwd = unrelated directory | Nothing without fallback scan | May find wrong project if scan matches |
| Never opened Claude in this repo | No project folder | No sessions |
| Monorepo with multiple Claude roots | Closest ancestor with a folder | Sibling packages each have their own folder |
| Session started elsewhere, cwd changed mid-session | `event.cwd` in JSONL may differ from current cwd | Use session file’s recorded cwd for display only |

CSA **never** needs a running Claude process. It only reads files on disk.

---

## 4. Architecture (keep it simple)

```
scripts/
├── bin/csa.mjs                 # CLI entry + REPL
├── lib/
│   ├── project-resolver.mjs    # §3 resolution + errors
│   ├── session-index.mjs       # discover + summarize sessions
│   ├── session-loader.mjs      # loadSession, indexAgent (from analyzer)
│   ├── loop-report.mjs         # loops / segments
│   ├── prompt-builder.mjs      # existing
│   └── format/
│       └── terminal.mjs        # tables, truncate, pager
└── claude-session-analyzer.mjs # thin legacy wrapper → csa
```

**Design rules:**
- **Library does work; CLI prints.** No business logic in `bin/csa.mjs`.
- **Stdout = human output; stderr = errors/diagnostics.**
- **Exit codes:** `0` success, `1` user error, `2` internal/parse error.
- **No silent file writes.** Only write when `--out` is passed.
- **Pure functions where possible.** Pass paths in; return data out.

---

## 5. Global flags (all commands)

```
csa [global flags] <command> [command args]

Global flags:
  --project <path>     Project root (default: infer from cwd)
  --session <id|index> Session selector (partial UUID or list index)
  --latest             Most recently modified session (default if one command)
  --json               Machine-readable output
  --no-pager           Never pipe to less
  --help               Show help
```

**Session selection priority:** `--session` > REPL active session > `--latest` > error “no session selected”.

---

## 6. Commands (MVP)

### 6.1 `csa where`

Shows how CSA resolved the project (debug resolution).

**Example:**

```bash
$ cd ~/programming/learn/WETH10/contracts
$ csa where

Project root:  /Users/chiranjibipoudyal/programming/learn/WETH10
Claude dir:    ~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10
Resolved via:  parent walk (3 levels up from cwd)
Sessions:      4 jsonl files
```

---

### 6.2 `csa sessions` (alias: `list`)

Lists sessions for the resolved project.

**Example:**

```bash
$ csa sessions

Project: WETH10
Claude dir: ~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10

 #  Last active   Loops  Subs  Session          First prompt
── ───────────── ────── ───── ──────────────── ─────────────────────────────────────────
 1  Jun 29 05:35     10     1  f266fcfb…        Audit @contracts/external/gvToken/GvToken.sol …
 2  Jun 25 04:10     76     5  c7963f42…        Use spec extraction skill and extract the spec …
 3  Jun 24 14:12      4     0  2cee89a3…        chiranjibipoudyal@Mac WETH10 % slither . …

Use: csa --session 1 loops
```

**Index fields:**

| Field | Source |
|-------|--------|
| `firstPrompt` | First `type=user`, `promptSource=typed`, string `message.content` |
| `mainLoops` | Count of distinct `requestId` in main JSONL |
| `subAgents` | Count of `subagents/agent-*.meta.json` |
| `lastActive` | Latest event timestamp in JSONL |
| `gitBranch` | From first typed user event if present |

**Flags:**

```
--search <text>    Filter by prompt text
--since 7d         Last activity within window (7d, 24h, or ISO date)
--limit 20         Max rows
```

**Example with search:**

```bash
$ csa sessions --search audit

 1  f266fcfb…  Audit @contracts/external/gvToken/GvToken.sol …
```

---

### 6.3 `csa summary`

One-screen overview of a session.

**Example:**

```bash
$ csa --session f266fcfb summary

Session:     f266fcfb-5a91-4e46-b6b2-04c9d47c41bc
First prompt: Audit @contracts/external/gvToken/GvToken.sol to find bugs. use the nemesis …
Started:     2026-06-29T05:28:01Z
Last active: 2026-06-29T05:35:02Z
Git branch:  main
Main loops:  10
Sub-agents:  1
Spawns:      1
File:        ~/.claude/projects/.../f266fcfb-5a91-4e46-b6b2-04c9d47c41bc.jsonl
```

---

### 6.4 `csa loops` ⭐

LLM loop counts — **terminal output only** (already implemented; wire into `csa`).

**Example (full session):**

```bash
$ csa --session c7963f42 loops

Session: c7963f42-2f3a-4a1c-ba0b-0af41c3f7c3c
Main agent loops:     76
Sub-agent loops:      23 (5 agent(s))
Combined LLM loops:   99
Agent spawns:         5

Main — loops per user message:
  1. 6 loop(s) (turns 1–6)
     Use spec extraction skill and extract the spec for @contracts/external/gvToken/GvToken.sol
  2. 4 loop(s) (turns 7–10)
     Now use nversion-personas skill to write different contracts …
  3. 66 loop(s) (turns 11–76) [queued]
     If you can better implement the gvToken to handle the total supply …

Sub-agents:
  a0560893e9581c03c: 6 loop(s) — Implement GvToken_Dex persona, spawned main turn 22
  …
```

**Flags:**

```
--agent main|<agentId>   Filter to one agent
--json                   Structured report
```

**Example (single agent):**

```bash
$ csa --session f266fcfb loops --agent main

Session: f266fcfb…
Main agent LLM loops: 10

Per user message:
  1. 10 loop(s) (turns 1–10): Audit @contracts/external/gvToken/GvToken.sol …
```

---

### 6.5 `csa turns`

Turn index table (main or sub-agent). Replaces reading `-session-map.md` section 7.

**Example:**

```bash
$ csa --session f266fcfb turns

Main agent — 10 turns

 Turn  Time (UTC)           Stop       Tools
    1  2026-06-29T05:28:05  tool_use   Skill, Read
    2  2026-06-29T05:28:18  tool_use   Read, Grep
   …
   10  2026-06-29T05:35:02  end_turn   Write
```

**Flags:** `--agent main|<id>`, `--tools` (expand tool names)

---

### 6.6 `csa spawns`

Sub-agent spawn table only.

**Example:**

```bash
$ csa --session c7963f42 spawns

| Main turn | Agent ID           | Type             | Description                  | Sub loops |
|-----------|--------------------|------------------|------------------------------|-----------|
| 22        | a11baac047940e8c2  | general-purpose  | Implement GvToken_Mira persona | 5       |
| 22        | a2d1750bfd52484a4  | general-purpose  | Implement GvToken_Gus persona  | 4       |
…
```

---

### 6.7 `csa prompts`

All user-facing messages (typed + queued), not tool results.

**Example:**

```bash
$ csa --session c7963f42 prompts

Segment 1 [typed]  2026-06-25T03:05:11
  Use spec extraction skill and extract the spec for @contracts/external/gvToken/GvToken.sol

Segment 2 [typed]  2026-06-25T03:14:35
  Now use nversion-personas skill to write different contracts …

Segment 3 [queued] 2026-06-25T03:15:17
  If you can better implement the gvToken to handle the total supply …
```

**Flags:** `--full` (no truncation), `--segment 2`

---

### 6.8 `csa context <turn>`

What the model saw before a specific loop.

**Default:** `--mode delta` (new blocks this turn only — easier to read).

**Example:**

```bash
$ csa --session f266fcfb context 1

Agent: main | Turn: 1 | Model: claude-opus-4-8
Request: msg_01… | Time: 2026-06-29T05:28:05Z

--- Delta (3 new blocks this turn) ---

[1] role=user
Audit @contracts/external/gvToken/GvToken.sol to find bugs …

[2] role=attachment
[attachment: file] contracts/external/gvToken/GvToken.sol
…

[3] role=attachment
[attachment: skill_listing] 24 skills
…
```

**Full cumulative prompt (large → pager):**

```bash
$ csa --session f266fcfb context 10 --mode full
# pipes to `less -R` when output > 8000 chars
```

**Flags:** `--agent main|<id>`, `--mode delta|full`, `--json`

---

### 6.9 `csa export-prompt <turn>`

Same data as `context --mode full`, with optional file export.

**MVP default = stdout** (inverted from current analyzer):

```bash
# Print to terminal
$ csa --session f266fcfb export-prompt 10

# Write file only when asked
$ csa --session f266fcfb export-prompt 10 --out /tmp/turn-10.md
Wrote /tmp/turn-10.md

$ csa --session f266fcfb export-prompt 10 --json --out /tmp/turn-10.json
```

**Flags:** `--include-response`, `--agent`, `--out`, `--json`

---

### 6.10 `csa memory`

Project memory files linked to a session.

**Example:**

```bash
$ csa --session c7963f42 memory

Project memory (originSessionId = c7963f42…):
  gvtoken-nversion-audit.md       — GvToken N-version audit …
  gvtoken-totalsupply-redesign.md — GvTokenV2 totalSupply redesign …

$ csa memory show gvtoken-nversion-audit
# prints file content (paginated)
```

---

### 6.11 Interactive REPL (default when no command)

```bash
$ cd ~/programming/learn/WETH10
$ csa

csa v0.1 — Claude Session Analyzer
Project:  WETH10
Claude:   ~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10
Sessions: 4 found. Type `sessions` or `use <n>`.

csa> sessions
  …

csa> use 1
Active session: f266fcfb… (10 main loops)

csa> loops
  …

csa> turns
  …

csa> context 3
  …

csa> agent ad09681
Active agent: ad09681ed18f31289 (sub, 9 loops)

csa> context 1 --mode delta
  …

csa> where
  …

csa> help
csa> quit
```

**REPL state:** `projectDir`, `activeSession`, `activeAgent` (default `main`).

**REPL-only commands:** `use`, `agent`, `back` (agent → main), `where`, `help`, `quit`.

---

## 7. End-to-end workflow examples

### Audit session debug (your WETH10 case)

```bash
cd /Users/chiranjibipoudyal/programming/learn/WETH10

csa sessions --search audit
csa --session f266fcfb summary
csa --session f266fcfb loops
csa --session f266fcfb turns
csa --session f266fcfb context 1 --mode delta
csa --session f266fcfb context 10 --mode full
csa --session f266fcfb spawns
csa --session f266fcfb --agent ad09681 loops
csa --session f266fcfb --agent ad09681 context 1
```

### Playground development (inside Claude project dir)

```bash
cd ~/.claude/projects/-Users-chiranjibipoudyal-programming-learn-WETH10
node scripts/bin/csa.mjs sessions   # or csa after npm link
```

### Scripting with JSON

```bash
csa --session f266fcfb loops --json | jq '.totals.combined'
csa --session f266fcfb context 1 --json --mode delta > turn-1-delta.json
```

---

## 8. Error handling

Errors go to **stderr**. Message = what went wrong + **one** suggested next step.

### 8.1 Project resolution errors

**No Claude project folder found:**

```
Error: No Claude project folder for this directory.

  cwd:       /Users/you/some/random/path
  tried:     encode(cwd) and 5 parent directories
  expected:  ~/.claude/projects/-Users-you-...

Start Claude Code once in this repo, or pass:
  csa --project /path/to/repo <command>
```

**Multiple candidates from cwd scan (rare):**

```
Error: Ambiguous project match (2 folders contain sessions with matching cwd).

  1. -Users-you-monorepo-apps-api
  2. -Users-you-monorepo

Use: csa --project /exact/root <command>
```

### 8.2 Session errors

**No sessions in project:**

```
Error: No sessions in project folder.

  Claude dir: ~/.claude/projects/-Users-you-project-
  Hint: Run Claude Code in this repo first.
```

**Session not found:**

```
Error: Session not found: "abc123"

  Available: f266fcfb, c7963f42, 2cee89a3
  Or run: csa sessions
```

**No session selected (non-interactive):**

```
Error: No session selected.

  Use: csa --session <id|index> <command>
   Or: csa --latest <command>
   Or: csa   (interactive)
```

### 8.3 Turn / agent errors

**Turn out of range:**

```
Error: Turn 99 not found.

  Agent: main
  Max turn: 10
  Try: csa --session f266fcfb turns
```

**Unknown sub-agent:**

```
Error: Unknown agent: "xyz"

  Available: main, ad09681ed18f31289
  Try: csa --session f266fcfb spawns
```

### 8.4 File / parse errors

**Missing JSONL:**

```
Error: Session file not found.

  Expected: ~/.claude/projects/.../f266fcfb-....jsonl
```

**Corrupt JSONL line:**

```
Error: Invalid JSON at line 42 in f266fcfb-....jsonl
```

Exit code `2`.

### 8.5 Environment overrides (always documented in `--help`)

| Variable | Effect |
|----------|--------|
| `CSA_PROJECT_DIR` | Skip resolution; use this Claude project folder |
| `CSA_NO_PAGER=1` | Never invoke `less` |
| `CLAUDE_HOME` | Default `~/.claude` if set |

---

## 9. Output and UX conventions

1. **List views:** truncate prompts to 120 chars + `…`
2. **Detail views:** `--full` disables truncation
3. **Large output:** auto-pager via `less -R` (>8000 chars or >40 lines)
4. **Colors:** optional; never required for functionality
5. **Partial UUID:** match prefix (`f266fcfb` matches full UUID)
6. **Index selection:** `--session 1` = first row in latest `sessions` list

---

## 10. Known limitations (show in `csa help`)

Document honestly — do not pretend CSA reconstructs everything:

| Not in JSONL | Impact |
|--------------|--------|
| Base Claude Code system prompt | Full prompt is incomplete |
| Full tool JSON schemas | Tool definitions approximated from deltas |
| Server-side cache contents | Only token counts visible |
| Sub-agent full transcript in main log | Main log gets summary `tool_result` only |
| Cursor agent transcripts | Different path/format; out of MVP scope |

**Queued messages** (`queue-operation`) look like user input but are system-injected (e.g. task notifications). CSA labels them `[queued]`.

---

## 11. MVP scope

### Must ship (v0.1)

- [ ] `project-resolver.mjs` with encoding + walk-up + “already in claude dir” detection
- [ ] `session-index.mjs` with first-prompt listing
- [ ] Commands: `where`, `sessions`, `summary`, `loops`, `turns`, `spawns`, `prompts`, `context`, `export-prompt`
- [ ] Terminal-first defaults (no auto `.md` files)
- [ ] `--session`, `--latest`, `--project`, `--json`
- [ ] Minimal REPL
- [ ] Refactor existing analyzer into `lib/` without behavior regression

### Should ship (v0.2)

- [ ] `memory` command
- [ ] `--search`, `--since`
- [ ] Pager integration
- [ ] `npm link` / global `csa` bin

### Out of scope

- Web UI, SQLite index, cross-project search
- Editing/replaying sessions
- Cursor transcript adapter

---

## 12. Implementation order

1. **`project-resolver.mjs`** + `csa where` — proves folder resolution from any cwd  
2. **`session-index.mjs`** + `csa sessions` — fixes UUID confusion  
3. **Extract `lib/session-loader.mjs` + `lib/loop-report.mjs`** from current analyzer  
4. **Wire `loops`, `summary`, `turns`, `spawns`, `prompts`** with terminal formatters  
5. **Flip `export-prompt` to stdout-by-default**  
6. **REPL** on top of the same command handlers  

---

## 13. Quick reference

```bash
csa where
csa sessions [--search TEXT]
csa --session ID summary
csa --session ID loops [--agent main|AGENT]
csa --session ID turns [--agent main|AGENT]
csa --session ID spawns
csa --session ID prompts [--segment N]
csa --session ID context TURN [--mode delta|full] [--agent main|AGENT]
csa --session ID export-prompt TURN [--out FILE] [--include-response]
csa    # interactive
```

---

This spec is intentionally flat: one resolver, one session index, one set of commands, terminal-first output, and explicit errors when cwd alone is not enough. If you want the next step, I can implement **§12 step 1–2** (`project-resolver` + `session-index` + `csa where` / `csa sessions`) in your `scripts/` folder.