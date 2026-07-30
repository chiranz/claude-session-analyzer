# agent-session-analyzer (`agent-analyzer`)

Browse and understand your **Claude Code** and **Codex** sessions — in the
terminal or a local web UI. Run it inside any repo you've used either agent in and
it finds the right sessions for you, so you never dig through
`~/.claude/projects/…/<uuid>.jsonl` or `~/.codex/sessions/2026/07/30/rollout-…jsonl`
by hand.

It shows what the agent actually did each loop — the prompt, the model's reasoning
and reply, and every tool call **with its result** — drills into sub-agents, and
flags where context bloats. Pure Node, **zero dependencies**, reads files only
(nothing leaves your machine). Requires **Node ≥ 18**.

## Install

```bash
# installs the `agent-analyzer` command globally
npm install -g github:chiranz/agent-session-analyzer

# …or run it without installing
npx github:chiranz/agent-session-analyzer serve
```

From source: `git clone https://github.com/chiranz/agent-session-analyzer && cd agent-session-analyzer && npm link`

## Use

```bash
cd ~/your/repo         # one you've used Claude Code or Codex in

agent-analyzer                    # list this repo's sessions, newest first
agent-analyzer summary            # overview of the latest session
agent-analyzer loops              # how many LLM loops it ran (main + sub-agents)
agent-analyzer context <turn>     # the full context the model saw before a loop, and its reply
agent-analyzer serve              # open the visual session viewer in your browser
```

Commands default to the latest session — pick another with `-s <n>`, or focus a
sub-agent with `-a s1`. Run `agent-analyzer --help` for everything else.

## Claude Code or Codex

Every command reads Claude Code sessions by default. Add `--codex` to read Codex
sessions instead (`--claude` states the default explicitly):

```bash
agent-analyzer --codex              # this repo's Codex sessions
agent-analyzer --codex serve        # the same visual viewer, on Codex data
agent-analyzer --codex turns --tokens   # per-loop context growth
```

Set `AGENT_ANALYZER_PROVIDER=codex` to make Codex the default without typing the flag.

The two agents store sessions very differently, and the tool hides the difference:

| | Claude Code | Codex |
|---|---|---|
| Location | `~/.claude/projects/<encoded-path>/` | `~/.codex/sessions/YYYY/MM/DD/` |
| Found by | encoding your repo path into a folder name | the `cwd` recorded inside each session |
| Override home | `CLAUDE_HOME` | `CODEX_HOME` |
| Sub-agents | separate transcripts you can drill into | not recorded — `tree`/`spawns` are empty |
| Reasoning | logged verbatim | encrypted; you see its reasoning summaries |
| System prompt | not logged (reconstructed) | logged verbatim, so `context --mode full` is exact |

A "loop" means the same thing for both: one model API call, with the tools it
called and the context it read.

## License

[MIT](LICENSE) © Chiranjibi Poudyal
