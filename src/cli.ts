#!/usr/bin/env node
// Node prints an experimental warning when node:sqlite loads, which would end up in hook
// output. Filter that one warning, then load the program.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: never[]) => {
  if (String(warning).includes("SQLite is an experimental feature")) return;
  emitWarning(warning, ...rest);
}) as typeof process.emitWarning;

const { createContext, main } = await import("./main.js");
const { context, close } = createContext();
process.exitCode = await main(process.argv.slice(2), context);
close();
