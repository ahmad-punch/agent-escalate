# agent-escalate

Memory and a human decision queue for coding agents. Let an agent run in a loop, have it stop and ask before anything risky, and never answer the same question twice.

[![CI](https://github.com/ahmad-punch/agent-escalate/actions/workflows/ci.yml/badge.svg)](https://github.com/ahmad-punch/agent-escalate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24+](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)

```console
$ agent-escalate inbox
2 open requests in /work/app

#1  MEDIUM  question  just now
    Which database should the jobs table live in?
    Context:
        Two workers will write to it at once.
    Options: 1) postgres  2) sqlite
    Recommended: postgres
    Reply: agent-escalate answer 1 1-2 or your own answer

#2  HIGH  approval  just now
    Allow Bash?
    Why: Publishes commits to a remote repository.
    Exact call:
        npm test && git push origin main
    Reply: agent-escalate answer 2 approve|deny
```

## Why

An agent left running has two problems. It forgets: each session starts without what you said in the last one. And it cannot tell which decisions are yours: it either stops for everything or pushes to `main` at 3 a.m.

agent-escalate keeps one local SQLite file with every session, every standing instruction and every decision you have made. A hook holds risky tool calls until you approve them, and a loop runner pauses the agent while you think, then resumes the same session with your answer.

## Install

Needs Node 24 or later and [pnpm](https://pnpm.io). There is no npm release yet, so install from a clone:

```bash
git clone https://github.com/ahmad-punch/agent-escalate.git ~/agent-escalate
cd ~/agent-escalate && pnpm install      # also builds it
alias agent-escalate="node ~/agent-escalate/dist/cli.js"
```

Add the alias to your shell profile to keep it. The hooks do not depend on it: `install` writes the full path.

Then, in a project where you use Claude Code:

```bash
agent-escalate install            # add --dry-run to see the changes first
```

This adds three hooks to `.claude/settings.json` and an MCP server to `.mcp.json`. Nothing else in those files changes, and `agent-escalate uninstall` removes exactly what was added.

## Usage

### Answer what is waiting

```bash
agent-escalate inbox
agent-escalate answer 1 postgres --note "we already run it"
agent-escalate answer 2 approve
```

An answer to a question is remembered for the project, so the same question gets the same answer without asking you. High-risk questions are always asked again. `agent-escalate decisions` lists what is remembered and `agent-escalate retire <id>` forgets one.

An approval covers one exact call, in one directory, once, within 24 hours. A refusal holds for the rest of that session or loop run.

### Run a loop

```json
{
  "name": "fix-types",
  "prompt": "Fix the next type error, then commit. Use ask_human if a fix changes behaviour.",
  "until": "pnpm typecheck",
  "maxIterations": 20,
  "maxMinutes": 120
}
```

```bash
agent-escalate loop start fix-types.json
```

Each iteration starts a fresh session. The loop ends when `until` exits 0, or at either limit; both limits are required. When the agent files a request, the loop waits, then resumes that same session with your answer. Waiting does not use up `maxMinutes`. If the terminal closes or the machine restarts, `agent-escalate loop resume <id>` carries on.

In print mode Claude Code refuses tools it would normally prompt for, so allow the ones the work needs, for example by setting `agent` and `resume` in the config: see [examples/loop.json](examples/loop.json).

### Give it a memory

```bash
agent-escalate sync                                  # record every past session
agent-escalate search "retry upload"                 # find where something was discussed
agent-escalate remember "use pnpm, never npm"        # --global for every project
agent-escalate brief                                 # what a new session is told
```

After `install`, sessions are recorded as they end, and each start catches up on any that were cut off. New sessions begin with your standing instructions, past decisions, open requests and the last few things you asked for.

### Choose what needs you

The built-in rules cover publishing (`git push`, pull requests, releases, packages, images), destroying (`rm -r`, `git reset --hard`, `DROP TABLE`, `terraform destroy`), deploying, creating paid cloud resources, and sending messages. Change them in `.agent-escalate.json` at the project root:

```json
{
  "disable": ["gh-issue-write"],
  "rules": [
    {
      "id": "migrations",
      "tool": "Bash",
      "match": "^pnpm (?:run )?db:migrate",
      "reason": "Changes the shared database schema.",
      "risk": "high"
    }
  ],
  "notify": ["sh", "-c", "osascript -e 'display notification \"A request needs you\" with title \"agent-escalate\"'"]
}
```

`notify` runs when a loop starts waiting, with `AGENT_ESCALATE_ID`, `AGENT_ESCALATE_QUESTION` and `AGENT_ESCALATE_RISK` in its environment.

### Other agents

Any MCP client can use the `ask_human`, `check_request` and `list_decisions` tools from `agent-escalate mcp`. Shell-based agents can run `agent-escalate ask`, which exits 3 while an answer is pending. The approval hook and the recorder only support Claude Code today.

## What it does not promise

- **The guard is not a sandbox.** It reads each command before it runs, and an agent set on getting round it can: by running a script written earlier, or by building a command from variables. It stops an agent doing its job from doing something you would have wanted to see first. For untrusted code, use a container and withhold the credentials.
- **Only a person can answer, within limits.** `answer` refuses to run inside an agent session or without a terminal, and the hook blocks agents from calling it. An agent running as your user, outside the hook, could still reach the database file.
- **Recording is complete; recall is not.** Everything is stored and searchable, but a session only starts with the brief, capped at 8,000 characters, and a model can still overlook what it was told.
- **Redaction is pattern-based.** Known key formats are removed before anything is stored. An unusual secret can get through, so treat the database as sensitive. It is readable only by you, and nothing leaves your machine.

## How it works

1. `SessionStart` prints the brief, which Claude Code adds to the session's context. `SessionEnd` records the transcript.
2. `PreToolUse` runs before every tool call. It splits a Bash command into the programs it would run, looking inside `sh -c`, pipes and `$()`, and checks each against the rules. With no match it stays silent, and Claude Code's own permissions decide.
3. A match files a request keyed by a hash of the exact call and its directory, and blocks the call. Once you approve, the same call passes once.
4. If the hook cannot read the call, the policy or the queue, it blocks. A broken policy file means everything except read-only tools asks.

The database lives at `~/.local/share/agent-escalate/agent-escalate.db`; set `AGENT_ESCALATE_DB` to move it. The main decisions are explained in [docs/DESIGN.md](docs/DESIGN.md).

## Roadmap

- Record and guard other agents, starting with Codex CLI.
- Retention: drop old tool output while keeping prompts and decisions.
- Answer from a phone through a small self-hosted page.

## Contributing

Bug reports and pull requests are welcome, especially commands the guard should have caught. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Related tools

[ccrider](https://github.com/neilberkman/ccrider) and [claudex](https://github.com/kunwar-shah/claudex) go further on browsing past sessions. [claudectl](https://github.com/mercurialsolo/claudectl) orchestrates many sessions and lets a local model decide approvals. agent-escalate is narrower: one queue, and the answers come from you.

## License

MIT. See [LICENSE](LICENSE).
