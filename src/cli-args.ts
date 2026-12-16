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

export function parseCount(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new UsageError(`${name} must be a whole number from 1 to 1000, not "${value}".`);
  }
  return count;
}
