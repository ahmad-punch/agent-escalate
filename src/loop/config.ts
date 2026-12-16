import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { describeIssues } from "../policy/config.js";

export const DEFAULT_AGENT: readonly string[] = [
  "claude",
  "-p",
  "{prompt}",
  "--session-id",
  "{session}",
];
export const DEFAULT_RESUME: readonly string[] = [
  "claude",
  "-p",
  "{prompt}",
  "--resume",
  "{session}",
];

const argv = z.array(z.string().min(1)).min(1);
const minutes = z.number().positive();

const configSchema = z
  .strictObject({
    name: z.string().min(1),
    prompt: z.string().min(1),
    until: z.string().min(1).optional(),
    maxIterations: z.number().int().positive(),
    maxMinutes: minutes,
    maxWaitMinutes: minutes.default(720),
    iterationTimeoutMinutes: minutes.default(30),
    pollSeconds: z.number().positive().default(2),
    agent: argv.optional(),
    resume: argv.optional(),
  })
  .superRefine((config, context) => {
    const missing = (key: "agent" | "resume", placeholder: string, list: string[] | undefined) => {
      if (list && !list.some((word) => word.includes(placeholder))) {
        context.addIssue({ code: "custom", path: [key], message: `must contain ${placeholder}` });
      }
    };
    missing("agent", "{prompt}", config.agent);
    missing("agent", "{session}", config.agent);
    missing("resume", "{prompt}", config.resume);
    missing("resume", "{session}", config.resume);
    if (config.agent && !config.resume) {
      context.addIssue({
        code: "custom",
        path: ["resume"],
        message: "is required when `agent` is set, so a waiting run can continue the same session",
      });
    }
  });

export interface LoopConfig {
  name: string;
  prompt: string;
  until: string | null;
  maxIterations: number;
  maxMinutes: number;
  maxWaitMinutes: number;
  iterationTimeoutMinutes: number;
  pollSeconds: number;
  agent: string[];
  resume: string[];
  /** True when the agent is not Claude Code, so it would not run the approval hook anyway. */
  customAgent: boolean;
}

const FIXES: Readonly<Record<string, string>> = {
  name: "Give the run a short name.",
  prompt: "Say what the agent should do each iteration.",
  until: "Use a shell command that exits 0 when the work is done, or remove the key.",
  maxIterations: "Use a whole number such as 10. It is required so a loop cannot run forever.",
  maxMinutes: "Use a number of minutes such as 120. It is required so a loop cannot run forever.",
  maxWaitMinutes: "Use a number of minutes, such as 720.",
  iterationTimeoutMinutes: "Use a number of minutes, such as 30.",
  pollSeconds: "Use a number of seconds, such as 2.",
  agent:
    'Use an argv array containing {prompt} and {session}, for example ["claude","-p","{prompt}","--session-id","{session}","--model","opus"].',
  resume:
    'Use an argv array containing {prompt} and {session}, for example ["claude","-p","{prompt}","--resume","{session}","--model","opus"].',
};

export function loadLoopConfig(path: string): LoopConfig {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const reason =
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "does not exist"
        : (error as Error).message;
    throw new Error(
      `Loop config ${path} could not be read: ${reason}. Create it, or pass the path to a config file.`,
    );
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      describeIssues(
        path,
        parsed.error.issues,
        FIXES,
        "allowed keys are name, prompt, until, maxIterations, maxMinutes, maxWaitMinutes, iterationTimeoutMinutes, pollSeconds, agent, resume",
      ),
    );
  }
  const { agent, resume, until, ...rest } = parsed.data;
  return {
    ...rest,
    until: until ?? null,
    agent: agent ?? [...DEFAULT_AGENT],
    resume: resume ?? [...DEFAULT_RESUME],
    customAgent: agent !== undefined && basename(agent[0] as string) !== "claude",
  };
}

/** Fills the `{prompt}` and `{session}` placeholders in one pass, so a prompt that mentions `{session}` is left alone. */
export function fillArgv(
  template: string[],
  values: { prompt: string; session: string },
): string[] {
  return template.map((word) =>
    word.replace(/\{(prompt|session)\}/g, (_match, key: "prompt" | "session") => values[key]),
  );
}
