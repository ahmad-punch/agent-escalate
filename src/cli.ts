#!/usr/bin/env node
// Node prints an experimental warning when node:sqlite loads, which would end up in hook
// output. Filter that one warning, then load the program.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: never[]) => {
  if (String(warning).includes("SQLite is an experimental feature")) return;
  emitWarning(warning, ...rest);
}) as typeof process.emitWarning;

// Exit 2 matters: run as the approval hook, that blocks the call instead of letting it pass.
if (Number(process.versions.node.split(".")[0]) < 24) {
  process.stderr.write(
    `error: agent-escalate needs Node 24 or later, and this is ${process.version}. Older versions may lack SQLite full-text search.\n`,
  );
  process.exit(2);
}

const { createContext, main } = await import("./main.js");
const { context, close } = createContext();
process.exitCode = await main(process.argv.slice(2), context);
close();
