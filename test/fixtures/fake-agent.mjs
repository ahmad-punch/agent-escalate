// A stand-in for a coding agent. argv: behavior phase session prompt cli
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const [behavior, phase, session, prompt, cli] = process.argv.slice(2);
const note = (file, text) => appendFileSync(file, `${text}\n`);

note(
  "runs.log",
  `${phase} ${session} loop=${process.env.AGENT_ESCALATE_LOOP_RUN} argc=${process.argv.length}`,
);
writeFileSync(`prompt-${phase}.txt`, prompt);
note("stdin.log", JSON.stringify(readFileSync(0, "utf8")));

function hook(tool_name, tool_input) {
  const result = spawnSync(process.execPath, [cli, "hook-pre-tool-use"], {
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: session,
      cwd: process.cwd(),
      tool_name,
      tool_input,
    }),
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`hook failed: ${result.stderr}`);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
}

const push = () => hook("Bash", { command: "git push origin main" });

if (behavior === "ok") {
  process.exit(0);
}

if (behavior === "crash") {
  console.error("boom: the agent crashed");
  process.exit(1);
}

if (behavior === "slow") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync("grandchild.pid", String(child.pid));
  setTimeout(() => process.exit(0), 60_000);
} else if (behavior === "push" || behavior === "refuse") {
  if (phase === "fresh") {
    const verdict = push();
    note("verdicts.log", `fresh ${verdict?.permissionDecision}`);
    console.log("held for approval; ending my turn");
  } else if (behavior === "refuse") {
    note("verdicts.log", `resume ${/REFUSED/.test(prompt)}`);
    if (!/REFUSED/.test(prompt)) process.exit(1);
    writeFileSync("refused.txt", prompt);
  } else {
    if (!/APPROVED/.test(prompt)) process.exit(1);
    const verdict = push();
    note("verdicts.log", `resume ${verdict?.permissionDecision}`);
    if (verdict?.permissionDecision !== "allow") process.exit(1);
    writeFileSync("pushed.txt", "pushed\n");
  }
} else if (behavior === "ask") {
  if (phase === "fresh") {
    const result = spawnSync(
      process.execPath,
      [cli, "ask", "Which database?", "--option", "postgres", "--option", "sqlite"],
      { encoding: "utf8" },
    );
    note("verdicts.log", `ask exit ${result.status}`);
  } else {
    const match = /answered: (\S+)/.exec(prompt);
    if (!match) process.exit(1);
    writeFileSync("chosen.txt", match[1]);
  }
} else {
  console.error(`unknown behavior ${behavior}`);
  process.exit(9);
}
