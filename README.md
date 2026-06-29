# claude-session-analyzer (`claude-analyzer`)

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
# installs the `claude-analyzer` command globally
npm install -g github:chiranz/claude-session-analyzer

# …or run it without installing
npx github:chiranz/claude-session-analyzer serve
```

From source: `git clone https://github.com/chiranz/claude-session-analyzer && cd claude-session-analyzer && npm link`

## Use

```bash
cd ~/your/repo         # one you've used Claude Code in

claude-analyzer                    # list this repo's sessions, newest first
claude-analyzer summary            # overview of the latest session
claude-analyzer loops              # how many LLM loops it ran (main + sub-agents)
claude-analyzer context <turn>     # the full context the model saw before a loop, and its reply
claude-analyzer serve              # open the visual session viewer in your browser
```

Commands default to the latest session — pick another with `-s <n>`, or focus a
sub-agent with `-a s1`. Run `claude-analyzer --help` for everything else.

## License

[MIT](LICENSE) © Chiranjibi Poudyal
