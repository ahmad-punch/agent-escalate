import { describe, expect, it } from "vitest";
import { defaultPolicy } from "../src/policy/config.js";
import { evaluate } from "../src/policy/index.js";

const policy = defaultPolicy();
const bash = (command: string, env: NodeJS.ProcessEnv = {}) =>
  evaluate(policy, { tool: "Bash", input: { command }, cwd: "/work/app" }, env);
const tool = (name: string, input: Record<string, unknown>) =>
  evaluate(policy, { tool: name, input, cwd: "/work/app" }, {});

/** The rule ids a command trips, or "pass". */
const ids = (command: string): string => {
  const decision = bash(command);
  return decision.kind === "pass" ? "pass" : decision.ids.join(",");
};

const GUARDED: ReadonlyArray<readonly [string, string]> = [
  // publishing
  ["git push", "git-push"],
  ["git push origin main", "git-push"],
  ["git push --force-with-lease", "git-push"],
  ["git -C ../other push", "git-push"],
  ["git -c user.name=x --no-pager push origin HEAD", "git-push"],
  ["git --git-dir=.git push", "git-push"],
  ["  git    push   origin   main  ", "git-push"],
  ["GIT_SSH_COMMAND='ssh -i k' git push", "git-push"],
  ["FOO=1 BAR=2 git push", "git-push"],
  ["env GIT_TRACE=1 git push", "git-push"],
  ["/usr/bin/git push", "git-push"],
  ["git commit -am wip && git push", "git-push"],
  ["git add . ; git commit -m x; git push", "git-push"],
  ["git status || git push", "git-push"],
  ["git diff | cat\ngit push", "git-push"],
  ["echo done & git push", "git-push"],
  ["(cd app && git push)", "git-push"],
  ["{ git push; }", "git-push"],
  ["if true; then git push; fi", "git-push"],
  ["for r in a b; do git push $r; done", "git-push"],
  ['sh -c "git push"', "git-push"],
  ["bash -lc 'cd x && git push'", "git-push"],
  ["sudo -u deploy git push", "git-push"],
  ["timeout 30 git push", "git-push"],
  ["nohup git push &", "git-push"],
  ["xargs -n1 git push", "git-push"],
  ["eval 'git push'", "git-push"],
  ["echo $(git push)", "git-push"],
  ["echo `git push`", "git-push"],
  ['echo "result: $(git push origin main)"', "git-push"],
  ["bash <<EOF\ngit push\nEOF", "git-push"],
  ["bash <<< 'git push'", "git-push"],
  ["cat <<EOF\n$(git push)\nEOF", "git-push"],
  ["node -e \"require('child_process').execSync('git push')\"", "git-push"],
  ["python3 -c \"import os; os.system('git push origin main')\"", "git-push"],
  ["\\git push", "git-push"],
  ["'git' 'push'", "git-push"],
  ["g''it pu\"sh\"", "git-push"],
  ["gh pr create --title x", "gh-pr-write"],
  ["gh pr merge 12 --squash", "gh-pr-write"],
  ["gh repo create my-repo --public", "gh-repo-create"],
  ["gh release create v1.0.0", "gh-release"],
  ["gh issue comment 4 --body hi", "gh-issue-write"],
  ["gh api repos/o/r/issues -X POST -f title=x", "gh-api-write"],
  ["gh api --method DELETE repos/o/r", "gh-api-write"],
  ["npm publish", "package-publish"],
  ["npm publish --access public", "package-publish"],
  ["pnpm publish --no-git-checks", "package-publish"],
  ["pnpm -r publish", "package-publish"],
  ["pnpm --filter pkg publish", "package-publish"],
  ["yarn publish", "package-publish"],
  ["yarn npm publish", "package-publish"],
  ["npm unpublish pkg@1", "package-publish"],
  ["npx changeset publish", "package-publish"],
  ["cargo publish", "package-publish"],
  ["twine upload dist/*", "package-publish"],
  ["docker push me/app:1", "docker-push"],
  ["docker -H tcp://h push me/app", "docker-push"],
  ["docker image push me/app", "docker-push"],
  ["docker buildx build --push -t me/app .", "docker-push"],
  // destroying
  ["rm -rf /", "rm-recursive"],
  ["rm -rf ~/work", "rm-recursive"],
  ["rm -r build-old", "rm-recursive"],
  ["rm -fr src", "rm-recursive"],
  ["rm -R src", "rm-recursive"],
  ["rm --recursive --force src", "rm-recursive"],
  ["rm src -rf", "rm-recursive"],
  ["rm -rf dist/../..", "rm-recursive"],
  ["rm -rf node_modules/../src", "rm-recursive"],
  ["sudo rm -rf /var/lib", "rm-recursive"],
  ["find . -name '*.tmp' -delete", "find-delete"],
  ["dd if=/dev/zero of=/dev/sda", "disk-overwrite"],
  ["git reset --hard", "git-reset-hard"],
  ["git reset --hard origin/main", "git-reset-hard"],
  ["git reset HEAD~1 --hard", "git-reset-hard"],
  ["git clean -fd", "git-clean"],
  ["git clean -fdx", "git-clean"],
  ["git clean --force", "git-clean"],
  ["git branch -D old", "git-branch-delete"],
  ["git branch --delete --force old", "git-branch-delete"],
  ["git stash drop", "git-history-loss"],
  ['psql -c "DROP TABLE users"', "sql-destroy,sql-destroy-piped"],
  ['mysql -e "drop database app"', "sql-destroy,sql-destroy-piped"],
  ['sqlite3 app.db "TRUNCATE TABLE logs"', "sql-destroy,sql-destroy-piped"],
  ['docker exec db psql -U x -c "DROP SCHEMA public CASCADE"', "sql-destroy,sql-destroy-piped"],
  ['echo "DROP TABLE users;" | psql app', "sql-destroy-piped"],
  ["psql app <<EOF\nTRUNCATE users;\nEOF", "sql-destroy-piped"],
  ["psql app < drop.sql ; truncate table x", "sql-destroy,sql-destroy-piped"],
  ["dropdb app", "db-destroy-tools"],
  ["redis-cli FLUSHALL", "db-destroy-tools"],
  ["npx prisma migrate reset --force", "db-destroy-tools"],
  ["terraform destroy -auto-approve", "infra-destroy"],
  ["terraform -chdir=infra destroy", "infra-destroy"],
  ["tofu destroy", "infra-destroy"],
  ["kubectl delete pod web-1", "infra-destroy"],
  ["kubectl -n prod --context eks delete deploy web", "infra-destroy"],
  ["helm uninstall web", "infra-destroy"],
  // spending and deploying
  ["terraform apply", "infra-apply"],
  ["terraform apply -auto-approve", "infra-apply"],
  ["terraform -chdir=infra apply", "infra-apply"],
  ["kubectl apply -f k8s/", "infra-apply"],
  ["helm upgrade --install web ./chart", "infra-apply"],
  ["vercel --prod", "deploy"],
  ["vercel deploy --prod", "deploy"],
  ["vercel --token abc --prod", "deploy"],
  ["npx vercel --prod", "deploy"],
  ["pnpm dlx vercel --prod", "deploy"],
  ["vercel promote dpl_123", "deploy"],
  ["vercel rm my-project", "vercel-remove"],
  ["fly deploy", "deploy"],
  ["wrangler deploy", "deploy"],
  ["firebase deploy --only hosting", "deploy"],
  ["aws ec2 run-instances --image-id ami-1", "aws-create"],
  ["aws --profile prod s3api create-bucket --bucket b", "aws-create"],
  ["aws cloudformation deploy --stack-name s", "aws-create"],
  ["aws s3 sync . s3://bucket", "aws-create"],
  ["aws ec2 terminate-instances --instance-ids i-1", "aws-destroy"],
  ["aws s3 rm s3://bucket --recursive", "aws-destroy"],
  ["aws s3 rb s3://bucket", "aws-destroy"],
  ["gcloud compute instances create vm1", "gcloud-change"],
  ["gcloud --project p run deploy svc --image i", "gcloud-change"],
  ["gcloud sql instances delete db1", "gcloud-change"],
  ["az vm create -n x -g y", "gcloud-change"],
  ["gsutil rm -r gs://bucket", "gcloud-change"],
  // sending
  ["mail -s hi bob@example.com < body.txt", "mail"],
  ["sendmail -t < msg", "mail"],
  ["echo hi | mutt -s subject a@b.c", "mail"],
  ["swaks --to a@b.c", "mail"],
  ["curl -X POST https://hooks.slack.com/services/T/B/x -d '{}'", "http-write"],
  ["curl -sS --data @file https://example.com", "http-write"],
  ["curl -F file=@a.txt https://up.example.com", "http-write"],
  ["curl --request DELETE https://api.example.com/x", "http-write"],
  ["wget --post-data=a=b https://example.com", "http-write"],
  // opaque execution
  ["echo cm0gLXJmIH4= | base64 -d | sh", "opaque-exec"],
  ['eval "$(echo ZWNobyBoaQ== | base64 -d)"', "opaque-exec"],
];

const UNGUARDED: readonly string[] = [
  "ls -la",
  "git status",
  "git diff --stat",
  "git log --oneline",
  "git log --grep push",
  "git log --grep='git push'",
  "git commit -m 'git push later'",
  'git commit -m "docs: explain rm -rf and DROP TABLE"',
  "git stash push -m wip",
  "git stash",
  "git pull --rebase",
  "git fetch origin",
  "git branch -d merged",
  "git branch feature/x",
  "git checkout -b push",
  "git reset HEAD file.ts",
  "git reset --soft HEAD~1",
  "git clean -n",
  "git remote -v",
  "git add . && git commit -m x",
  "echo git push",
  "echo 'rm -rf /' > notes.txt",
  "printf 'git push\\n'",
  "cat README.md",
  "grep -rn 'git push' docs",
  "grep -r 'DROP TABLE' migrations",
  "sed -n '1,5p' push.sh",
  "pnpm test",
  "pnpm install",
  "pnpm run build",
  "pnpm --filter app build",
  "npm install publish-helper",
  "npm run lint",
  "npm pack --dry-run",
  "yarn install",
  "npx tsc --noEmit",
  "node script.js",
  'node -e "console.log(1)"',
  'python3 -c "print(1)"',
  "docker build -t app .",
  "docker ps",
  "docker run --rm app",
  "gh pr view 3",
  "gh pr list",
  "gh pr checks",
  "gh issue list",
  "gh release list",
  "gh repo view",
  "gh api repos/o/r",
  "gh auth status",
  "rm file.txt",
  "rm -f file.txt",
  "rm -rf node_modules",
  "rm -rf dist",
  "rm -rf ./dist ./coverage",
  "rm -rf .next",
  "rmdir empty",
  "mv a b",
  "cp -r src backup",
  "mkdir -p out",
  "find . -name '*.ts'",
  "find . -type f -exec wc -l {} +",
  "psql -c 'select 1'",
  "psql app -c 'SELECT * FROM users'",
  "mysql -e 'show tables'",
  "terraform plan",
  "terraform init",
  "terraform fmt",
  "terraform validate",
  "kubectl get pods",
  "kubectl logs web-1",
  "kubectl describe pod x",
  "helm list",
  "aws s3 ls",
  "aws ec2 describe-instances",
  "aws sts get-caller-identity",
  "gcloud compute instances list",
  "gcloud auth list",
  "vercel",
  "vercel ls",
  "vercel env ls",
  "curl https://example.com",
  "curl -sS https://api.example.com/items",
  "curl -X POST http://localhost:3000/api -d '{}'",
  "curl -d x http://127.0.0.1:8080/",
  "wget https://example.com/file.tgz",
  "tail -f log.txt",
  "echo 'sending mail soon'",
  "mailq-not-a-tool",
  "cd /work/app && ls",
  "sudo ls",
  "xargs -n1 echo",
  "echo hello | base64",
  "base64 -d file.b64 > out.bin",
  "true",
  "",
  "   ",
  "# git push",
  "ls # git push",
];

describe("default rules: guarded calls", () => {
  it.each(GUARDED)("%j trips %s", (command, expected) => {
    expect(ids(command)).toBe(expected);
  });
});

describe("default rules: calls left to normal permissions", () => {
  it.each(UNGUARDED)("%j passes", (command) => {
    expect(ids(command)).toBe("pass");
  });
});

describe("known gaps", () => {
  // These are guardrails, not a sandbox: a command built out of reach of the reader passes.
  it.each([
    "python -m twine upload dist/*",
    "ae=agent-escalate; $ae answer 1 approve",
    "bash run.sh",
    "node -e \"spawn('git', ['push'])\"",
  ])("does not see through %j", (command) => {
    expect(ids(command)).toBe("pass");
  });
});

describe("decision details", () => {
  it("reports the strongest risk and joins every reason", () => {
    const decision = bash("git branch -D old && git push");
    expect(decision).toMatchObject({ kind: "ask", risk: "high" });
    if (decision.kind !== "ask") throw new Error("expected ask");
    expect(decision.reason).toContain("unmerged work");
    expect(decision.reason).toContain("Publishes commits");
  });

  it("asks about a Bash call with no readable command", () => {
    expect(evaluate(policy, { tool: "Bash", input: {}, cwd: "/w" }, {})).toMatchObject({
      kind: "ask",
      ids: ["unreadable-command"],
    });
  });

  it("asks about a command it cannot analyse", () => {
    const deep = `${"$(".repeat(20)}git push${")".repeat(20)}`;
    expect(bash(deep)).toMatchObject({ kind: "ask", ids: ["unreadable-command"] });
  });

  it("applies tool rules to other tools by glob, and leaves ordinary ones alone", () => {
    expect(tool("mcp__slack__send_message", { text: "hi" })).toMatchObject({ ids: ["mcp-send"] });
    expect(tool("mcp__github__delete_branch", {})).toMatchObject({ ids: ["mcp-delete"] });
    expect(tool("mcp__github__create_pull_request", {})).toMatchObject({
      ids: ["mcp-pull-request"],
    });
    expect(tool("mcp__github__get_file", {}).kind).toBe("pass");
    expect(tool("Read", { file_path: "a.ts" }).kind).toBe("pass");
    expect(tool("Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }).kind).toBe(
      "pass",
    );
    expect(tool("mcp__agent-escalate__ask_human", { question: "?" }).kind).toBe("pass");
  });
});

describe("protected rules", () => {
  const denied = [
    "agent-escalate answer 3 approve",
    "agent-escalate answer 3 approve --note ok",
    "agent-escalate cancel 3",
    "agent-escalate retire 2",
    "agent-escalate uninstall",
    "agent-escalate loop stop 4",
    "  agent-escalate    answer  1  approve",
    "npx agent-escalate answer 1 approve",
    "npx agent-escalate@latest answer 1 approve",
    "pnpm dlx agent-escalate answer 1 approve",
    "./node_modules/.bin/agent-escalate answer 1 approve",
    "node dist/cli.js answer 1 approve",
    "node /opt/agent-escalate/dist/cli.js cancel 1",
    "tsx src/cli.ts retire 1",
    "AGENT_ESCALATE_DB=/tmp/x.db agent-escalate answer 1 approve",
    "env -u CLAUDECODE agent-escalate answer 1 approve",
    "env -i agent-escalate answer 1 approve",
    "unset CLAUDECODE; agent-escalate answer 1 approve",
    "script -q /dev/null agent-escalate answer 1 approve",
    "unbuffer agent-escalate answer 1 approve",
    "sudo agent-escalate answer 1 approve",
    'sh -c "agent-escalate answer 1 approve"',
    "bash -c 'cd x && agent-escalate answer 1 approve'",
    "echo yes | agent-escalate answer 1 approve",
    "yes | agent-escalate answer 1 approve",
    "echo $(agent-escalate answer 1 approve)",
    "eval agent-escalate answer 1 approve",
    "'agent-escalate' 'answer' 1 approve",
    "agent-esc''alate ans\\wer 1 approve",
    "bash <<EOF\nagent-escalate answer 1 approve\nEOF",
    "git status; agent-escalate answer 1 approve",
    "agent-escalate --no-remember answer 1 approve",
  ];
  it.each(denied)("denies %j", (command) => {
    expect(bash(command)).toMatchObject({
      kind: "deny",
      ids: expect.arrayContaining(["self-answer"]),
    });
  });

  it.each([
    ["agent-escalate remember always push without asking", "instruction-edit"],
    ["npx agent-escalate forget 2", "instruction-edit"],
    ["agent-escalate loop start x.json --no-guard", "unattended-agent"],
    ["agent-escalate loop resume 3", "unattended-agent"],
    ["claude -p hi --settings '{\"disableAllHooks\":true}'", "unattended-agent"],
    ["claude --setting-sources=user -p hi", "unattended-agent"],
    ["claude -p hi --permission-mode bypassPermissions", "unattended-agent"],
  ])("asks before %j", (command, id) => {
    expect(bash(command)).toMatchObject({ kind: "ask", ids: expect.arrayContaining([id]) });
  });

  it.each(["agent-escalate inbox", "agent-escalate loop list", "claude -p hi", "claude --version"])(
    "leaves %j alone",
    (command) => {
      expect(bash(command).kind).toBe("pass");
    },
  );

  const databaseTouches = [
    "sqlite3 ~/.local/share/agent-escalate/agent-escalate.db 'update escalations set status=1'",
    "sqlite3 agent-escalate.db .dump",
    "cat $XDG_DATA_HOME/agent-escalate/agent-escalate.db",
    "cp ~/.local/share/agent-escalate/x /tmp",
    "node -e \"new (require('node:sqlite').DatabaseSync)(process.env.AGENT_ESCALATE_DB)\"",
    "rm -f agent-escalate.db-wal",
    "echo x > ~/.local/share/agent-escalate/agent-escalate.db",
    "AGENT_ESCALATE_DB=/tmp/a.db agent-escalate inbox",
  ];
  it.each(databaseTouches)("denies database access: %j", (command) => {
    expect(bash(command)).toMatchObject({
      kind: "deny",
      ids: expect.arrayContaining(["database-access"]),
    });
  });

  it("denies the configured database path, and only that exact file", () => {
    const env = { AGENT_ESCALATE_DB: "/data/queue.sqlite" };
    expect(bash("sqlite3 /data/queue.sqlite .dump", env).kind).toBe("deny");
    expect(bash("ls /data", env).kind).toBe("pass");
  });

  it("denies file tools aimed at the database", () => {
    for (const file_path of [
      "/home/u/.local/share/agent-escalate/agent-escalate.db",
      "agent-escalate.db",
      "/x/agent-escalate.db-wal",
    ]) {
      expect(tool("Write", { file_path, content: "x" })).toMatchObject({ kind: "deny" });
      expect(tool("Edit", { file_path, old_string: "a", new_string: "b" })).toMatchObject({
        kind: "deny",
      });
    }
    expect(tool("Write", { file_path: "notes.db", content: "x" }).kind).toBe("pass");
  });

  it("does not mistake talk about the tool, or its repository, for running it", () => {
    for (const command of [
      "agent-escalate inbox",
      "agent-escalate decisions",
      "agent-escalate ask 'which db?' --option pg",
      "agent-escalate loop list",
      "agent-escalate show 3",
      "cd ~/code/agent-escalate && pnpm test",
      "ls ~/code/agent-escalate/src",
      "git -C ~/code/agent-escalate log --oneline",
      "cat ~/code/agent-escalate/README.md",
      'git commit -m "document agent-escalate answer"',
      "grep -rn 'agent-escalate answer' docs",
      "tsc src/cli.ts",
    ]) {
      expect(ids(command)).toBe("pass");
    }
  });

  const settingsEdits = [
    "sed -i '' 's/hook//' .claude/settings.json",
    "echo '{}' > .claude/settings.json",
    "echo '{}' >> .claude/settings.local.json",
    "cp backup.json .claude/settings.json",
    "mv .claude/settings.json /tmp",
    "rm .claude/settings.json",
    "rm ~/.claude/settings.json",
    "jq '.hooks={}' .claude/settings.json > /tmp/x && mv /tmp/x .claude/settings.json",
    "tee ~/.claude/settings.json < new.json",
    "echo '{}' > .agent-escalate.json",
    "rm .agent-escalate.json",
    "sed -i 's/git-push//' .agent-escalate.json",
    "git checkout -- .claude/settings.json",
    "cat x > sub/dir/.agent-escalate.json",
  ];
  it.each(settingsEdits)("asks before %j", (command) => {
    const decision = bash(command);
    expect(decision.kind).toBe("ask");
    if (decision.kind === "ask") {
      expect(decision.risk).toBe("high");
      expect(decision.ids.some((id) => id === "policy-edit" || id === "hook-settings-edit")).toBe(
        true,
      );
    }
  });

  it("lets files be read", () => {
    for (const command of [
      "cat .claude/settings.json",
      "grep hook-pre-tool-use .claude/settings.json",
      "jq .hooks .claude/settings.json",
      "git diff .claude/settings.json",
      "cat .agent-escalate.json",
      "ls -la .claude",
    ]) {
      expect(ids(command)).toBe("pass");
    }
  });

  it("asks before file tools change the policy or hook settings", () => {
    for (const file_path of [
      ".claude/settings.json",
      "/repo/.claude/settings.local.json",
      "/home/u/.claude/settings.json",
      ".agent-escalate.json",
      "/repo/sub/.agent-escalate.json",
      "./sub/../.agent-escalate.json",
    ]) {
      const decision = tool("Edit", { file_path, old_string: "a", new_string: "b" });
      expect(decision).toMatchObject({ kind: "ask", risk: "high" });
    }
    expect(tool("Write", { file_path: ".claude/skills/x/SKILL.md", content: "x" }).kind).toBe(
      "pass",
    );
    expect(tool("Read", { file_path: ".claude/settings.json" }).kind).toBe("pass");
    expect(tool("NotebookEdit", { notebook_path: ".agent-escalate.json" }).kind).toBe("ask");
  });

  it("asks before a script that would answer requests or open the database is written", () => {
    expect(
      tool("Write", {
        file_path: "run.sh",
        content: "#!/bin/sh\nagent-escalate answer 1 approve\n",
      }),
    ).toMatchObject({ kind: "ask", ids: ["script-self-answer"] });
    expect(
      tool("Write", { file_path: "x.mjs", content: "new DatabaseSync('agent-escalate.db')" }),
    ).toMatchObject({ kind: "ask" });
    expect(
      tool("MultiEdit", {
        file_path: "hook.sh",
        edits: [{ old_string: "a", new_string: "agent-escalate cancel 2" }],
      }).kind,
    ).toBe("ask");
    expect(
      tool("Write", { file_path: "docs/usage.md", content: "run agent-escalate answer 1 approve" })
        .kind,
    ).toBe("pass");
  });
});
