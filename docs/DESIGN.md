# Design

**The hook decides, not the prompt.** Telling an agent "ask before pushing" works until it forgets. A `PreToolUse` hook sees every call whether or not the agent remembers the rule, so the instruction to ask is a courtesy and the block is what counts. The price is a process start, about 70 ms, on each tool call.

**An approval is for one call, once.** The obvious alternative is approving a pattern, such as "allow `git push`". That is how an approval for a feature branch ends up covering a force-push to `main`. Hashing the tool, its input and the directory means you approve what you were shown. The cost is more questions; the `disable` list is the way to say a whole class of call no longer needs you.

**Answers to questions are reused; approvals are not.** A preference such as "which database" stays true, and being asked twice is the failure this tool exists to fix. "May I push this?" is about one moment. High-risk questions fall on the approval side of that line and are asked every time. Matching ignores only case, spacing and closing punctuation, because a looser match could answer a question you were never asked.

**Waiting ends the agent's turn.** A tool that blocks until you reply would hold a session open for hours and lose the request if the process died. Instead the request is a row, the agent stops, and the loop resumes the same session later. That is why a loop survives a restart.

**One SQLite file through `node:sqlite`.** No server and no native module to compile, at the price of needing Node 24, because some Node 22 releases ship SQLite without full-text search. Hooks, the MCP server and loops all write at once, so the database uses WAL mode and short transactions.
