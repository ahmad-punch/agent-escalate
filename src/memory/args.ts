import { type ParseArgsConfig, parseArgs } from "node:util";
import { UsageError } from "../command.js";

type Options = NonNullable<ParseArgsConfig["options"]>;

/** parseArgs, with its failures reported as a mistake in how the command was called. */
export function parseOptions<T extends Options>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

export function parseCount(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new UsageError(`${name} must be a whole number from 1 to 1000, not "${value}".`);
  }
  return count;
}
