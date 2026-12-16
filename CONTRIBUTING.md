# Contributing

Thanks for helping. Setup takes a minute with Node 22.13+ and pnpm:

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

Tests use temporary directories and databases, and a fake agent in `test/fixtures/`. They never touch your own Claude Code settings or sessions.

## Changing what needs a person

1. Built-in rules are in `src/policy/defaults.ts`. Rules that protect the queue itself, which no policy file can disable, are in `src/policy/protected.ts`.
2. Add cases to the tables in `test/policy.test.ts`: commands the rule must catch, and similar ones it must leave alone.
3. If you find a way round the guard that cannot be closed, add it to the "known gaps" table so it stays documented.

Never paste a real transcript into a test or an issue. Write a synthetic one with the helpers in `test/transcripts.ts`.
