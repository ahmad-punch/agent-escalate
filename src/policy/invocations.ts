import { basename } from "node:path";
import { isKeyword, parseShell, type SimpleCommand } from "./shell.js";

/** One program run, after env prefixes, wrappers such as `sudo`, and `sh -c` are peeled off. */
export interface Invocation {
  program: string;
  /** Program and arguments, quotes removed, with the program's own global options dropped. */
  text: string;
  /** Every word as written, for checks that must see all of them. */
  words: string[];
  redirects: string[];
}

export interface ParsedCommand {
  invocations: Invocation[];
  /** All invocations on one line, plus text fed to them on stdin. */
  text: string;
}

const MAX_DEPTH = 8;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh", "su"]);
const INLINE_INTERPRETERS = new Set([
  "node",
  "nodejs",
  "deno",
  "bun",
  "python",
  "python3",
  "ruby",
  "perl",
  "php",
  "osascript",
]);
const INLINE_FLAGS = new Set(["-e", "-c", "-p", "-E", "--eval", "--print"]);

/** Options that take a value, for wrappers whose command follows their own options. */
const WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--user", "--group", "--chdir"],
  doas: ["-u", "-C"],
  env: ["-u", "-C", "--unset", "--chdir"],
  nice: ["-n", "--adjustment"],
  ionice: ["-c", "-n", "-p"],
  stdbuf: ["-i", "-o", "-e"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  xargs: ["-I", "-n", "-P", "-d", "-L", "-E", "-s", "-a", "--max-args", "--max-procs"],
  exec: ["-a"],
  nohup: [],
  time: [],
  command: [],
  builtin: [],
  setsid: [],
  caffeinate: [],
  unbuffer: [],
};

/**
 * Tools whose subcommand follows options of their own. Rules for the others (`aws`, `gcloud`,
 * `vercel`) look for the subcommand anywhere in the line instead.
 */
const GLOBAL_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  git: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"],
  docker: ["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"],
  podman: ["-H", "--host", "--context", "--connection", "-c", "--log-level"],
  kubectl: [
    "-n",
    "--namespace",
    "--context",
    "--cluster",
    "--kubeconfig",
    "--user",
    "-s",
    "--server",
  ],
  helm: ["-n", "--namespace", "--kube-context", "--kubeconfig"],
  terraform: [],
  tofu: [],
  terragrunt: [],
  npm: ["--prefix", "-C", "--workspace", "-w", "--registry", "--userconfig"],
  pnpm: ["--filter", "-F", "-C", "--dir", "--workspace-dir", "--registry"],
  yarn: ["--cwd", "--registry"],
  bun: ["--cwd", "--registry"],
};

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

export function parseCommand(source: string): ParsedCommand {
  const commands = parseShell(source);
  const invocations = commands.flatMap((command) => peel(command, 0));
  const stdin = commands.map((command) => command.stdin).filter((text) => text.trim() !== "");
  return { invocations, text: [...invocations.map((item) => item.text), ...stdin].join(" ; ") };
}

function peel(command: SimpleCommand, depth: number): Invocation[] {
  if (depth > MAX_DEPTH) throw new Error("the command is nested too deeply to analyse");
  const words = dropLeading(command.words);
  const program = words[0] === undefined ? "" : programName(words[0]);
  if (program === "") return [];
  const rest = words.slice(1);

  const wrapped = Object.hasOwn(WRAPPERS, program) ? unwrap(program, rest) : null;
  if (wrapped?.kind === "script") return nested(wrapped.script, depth);
  if (wrapped?.kind === "words") {
    return peel({ ...command, words: wrapped.words }, depth + 1).concat(
      own(command, words, program),
    );
  }
  const launcher = launcherTarget(program, rest);
  if (launcher)
    return peel({ ...command, words: launcher }, depth + 1).concat(own(command, words, program));
  const scripts = embeddedScripts(program, rest, command.stdin);
  return [own(command, words, program), ...scripts.flatMap((script) => nested(script, depth))];
}

function nested(script: string, depth: number): Invocation[] {
  return parseShell(script, depth + 1).flatMap((command) => peel(command, depth + 1));
}

function own(command: SimpleCommand, words: string[], program: string): Invocation {
  const rest = stripGlobalOptions(program, words.slice(1));
  return {
    program,
    text: [program, ...rest].join(" "),
    words: command.words,
    redirects: command.redirects,
  };
}

/** Env assignments and shell keywords can precede the command. */
function dropLeading(words: string[]): string[] {
  let start = 0;
  while (start < words.length) {
    const word = words[start] as string;
    if (!ASSIGNMENT.test(word) && !isKeyword(word)) break;
    start++;
  }
  return words.slice(start);
}

function programName(word: string): string {
  return basename(word);
}

type Unwrapped = { kind: "words"; words: string[] } | { kind: "script"; script: string };

function unwrap(program: string, rest: string[]): Unwrapped | null {
  const withValue = WRAPPERS[program] as readonly string[];
  if (program === "env" && rest[0] === "-S" && rest[1] !== undefined) {
    return { kind: "script", script: rest[1] };
  }
  let words = skipOptions(rest, withValue);
  if (program === "timeout") words = words.slice(1);
  if (program === "env" || program === "sudo" || program === "doas") words = dropAssignments(words);
  return { kind: "words", words };
}

function dropAssignments(words: string[]): string[] {
  let start = 0;
  while (start < words.length && ASSIGNMENT.test(words[start] as string)) start++;
  return words.slice(start);
}

function skipOptions(words: string[], withValue: readonly string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i] as string;
    if (word === "--") return words.slice(i + 1);
    if (!word.startsWith("-") || word === "-") break;
    i += withValue.includes(word) ? 2 : 1;
  }
  return words.slice(i);
}

/** `npx pkg ...`, `pnpm dlx pkg ...` and `pnpm exec cmd ...` run another program. */
function launcherTarget(program: string, rest: string[]): string[] | null {
  if (program === "npx" || program === "bunx")
    return withoutVersion(skipOptions(rest, ["-p", "--package"]));
  const [sub, ...after] = skipOptions(rest, GLOBAL_OPTIONS[program] ?? []);
  const runs =
    program === "npm" ? ["exec"] : program === "pnpm" || program === "yarn" ? ["dlx", "exec"] : [];
  if (sub === undefined || !runs.includes(sub)) return null;
  return withoutVersion(skipOptions(after, ["-p", "--package"]));
}

function withoutVersion(words: string[]): string[] {
  const [first, ...rest] = words;
  return first === undefined ? [] : [first.replace(/(?<=.)@[^/@]+$/, ""), ...rest];
}

/** Text that a program will run as code: `sh -c "..."`, `eval ...`, `bash <<EOF`, `node -e "..."`. */
function embeddedScripts(program: string, rest: string[], stdin: string): string[] {
  if (program === "eval" || program === "watch") {
    return [skipOptions(rest, program === "watch" ? ["-n", "--interval"] : []).join(" ")];
  }
  if (SHELLS.has(program)) return shellScript(rest, stdin);
  if (INLINE_INTERPRETERS.has(program)) return inlineScript(rest);
  if (program === "find") return findExec(rest);
  return [];
}

function shellScript(rest: string[], stdin: string): string[] {
  const flag = rest.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word));
  const script = flag === -1 ? undefined : rest[flag + 1];
  if (script !== undefined) return [script];
  return stdin.trim() === "" ? [] : [stdin];
}

/**
 * Code passed inline to an interpreter is not shell, so the best available is to read
 * each string literal in it as a command line. `spawn("git", ["push"])` slips through.
 */
function inlineScript(rest: string[]): string[] {
  const flag = rest.findIndex((word) => INLINE_FLAGS.has(word));
  const code = flag === -1 ? undefined : rest[flag + 1];
  if (code === undefined) return [];
  const literals = [...code.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].map(
    (match) => match[2] as string,
  );
  return [code, ...literals];
}

function findExec(rest: string[]): string[] {
  const scripts: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(rest[i] as string)) continue;
    const end = rest.findIndex((word, index) => index > i && (word === ";" || word === "+"));
    scripts.push(rest.slice(i + 1, end === -1 ? undefined : end).join(" "));
  }
  return scripts;
}

/** `git -C dir -c k=v push` is `git push`. */
function stripGlobalOptions(program: string, args: string[]): string[] {
  const withValue = GLOBAL_OPTIONS[program];
  return withValue ? skipOptions(args, withValue) : args;
}
