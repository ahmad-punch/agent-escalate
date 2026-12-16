# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-16

### Added

- A queue for questions and single-use approvals, with `inbox`, `answer`, `decisions` and `retire`.
- A `PreToolUse` hook with built-in rules for publishing, destroying, deploying, spending and sending, configurable in `.agent-escalate.json`.
- An MCP server with `ask_human`, `check_request` and `list_decisions`.
- A loop runner that waits for answers, resumes the same session, and survives a restart.
- A recorder and full-text search for Claude Code transcripts, with credentials redacted before storage.
- Standing instructions and a brief that is loaded when a session starts.
- `install` and `uninstall` for the hooks and the MCP server.
