import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { UsageError } from "./command.js";

/** Parses flags with node:util, turning its errors into a usage error (exit 2). */
export function parseFlags<const T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

export function parseId(text: string | undefined, what: string): number {
  if (text === undefined || !/^\d+$/.test(text) || Number(text) < 1) {
    throw new UsageError(`Give the ${what} as a number, for example 3.`);
  }
  return Number(text);
}
