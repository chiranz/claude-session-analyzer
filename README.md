# claude-session-analyzer (`csa`)

Browse and understand your **Claude Code** sessions — in the terminal or a local
web UI. Run it inside any repo where you've used Claude Code and it finds the
right session for you, so you never dig through `~/.claude/projects/…/<uuid>.jsonl`
by hand.

It shows what the agent actually did each loop — the prompt, the model's thinking
and reply, and every tool call **with its result** — drills into sub-agents, and
flags where context bloats. Pure Node, **zero dependencies**, reads files only
(nothing leaves your machine). Requires **Node ≥ 18**.

## Install

```bash
# installs the `csa` command globally
npm install -g github:chiranz/claude-session-analyzer

# …or run it without installing
npx github:chiranz/claude-session-analyzer serve
```

From source: `git clone https://github.com/chiranz/claude-session-analyzer && cd claude-session-analyzer && npm link`

## Use

```bash
cd ~/your/repo         # one you've used Claude Code in

csa                    # list this repo's sessions, newest first
csa summary            # overview of the latest session
csa loops              # how many LLM loops it ran (main + sub-agents)
csa context <turn>     # the full context the model saw before a loop, and its reply
csa serve              # open the visual session viewer in your browser
```

Commands default to the latest session — pick another with `-s <n>`, or focus a
sub-agent with `-a s1`. Run `csa --help` for everything else.

## License

[MIT](LICENSE) © Chiranjibi Poudyal
