import type { Rule } from "./rules.js";

const INERT = String.raw`^(?:echo|printf|git|grep|egrep|fgrep|rg|ag|cat|head|tail|less|man|sed|awk|ls|wc|diff|true)\b`;

const SQL_CLIENTS = `psql|mysql|mariadb|sqlite3?|sqlcmd|mongosh?|redis-cli|clickhouse-client|cockroach|snowsql|bq|duckdb|turso|prisma|drizzle-kit|knex|sequelize|typeorm`;
const SQL_DESTROY = String.raw`drop\s+(?:table|database|schema|view|index|role|user|column)|truncate\s+(?:table\s+)?\S`;

const AWS_BUILD = `(?:create|run|put|update|modify|attach|invoke|publish|send|start|register|import|restore|allocate|associate|enable)-[a-z0-9-]+`;
const AWS_DESTROY = `(?:delete|terminate|remove|destroy|deregister|detach|disable|release|purge|revoke|disassociate)-[a-z0-9-]+`;

/**
 * Built-in rules. They look for what the agent is about to do, wherever it hides in the
 * line. They are guardrails against an agent doing its job carelessly, not a sandbox.
 */
export const DEFAULT_RULES: readonly Rule[] = [
  {
    id: "git-push",
    tool: "Bash",
    match: String.raw`^git push\b`,
    reason: "Publishes commits to a remote repository.",
    risk: "high",
  },
  {
    id: "gh-pr-write",
    tool: "Bash",
    match: String.raw`^gh pr (?:create|merge|close|reopen|review|comment|edit|ready)\b`,
    reason: "Creates or changes a pull request on GitHub.",
    risk: "high",
  },
  {
    id: "gh-repo-create",
    tool: "Bash",
    match: String.raw`^gh repo (?:create|fork|edit|rename|archive)\b`,
    reason: "Creates or changes a GitHub repository.",
    risk: "high",
  },
  {
    id: "gh-release",
    tool: "Bash",
    match: String.raw`^gh release (?:create|upload|edit)\b`,
    reason: "Publishes a GitHub release.",
    risk: "high",
  },
  {
    id: "gh-issue-write",
    tool: "Bash",
    match: String.raw`^gh issue (?:create|comment|close|reopen|edit|delete|lock|transfer)\b`,
    reason: "Posts to or changes an issue on GitHub.",
    risk: "medium",
  },
  {
    id: "gh-api-write",
    tool: "Bash",
    match: String.raw`^gh api\b.*(?:-X|--method)[ =]?(?:POST|PUT|PATCH|DELETE)\b`,
    reason: "Writes to GitHub through its API.",
    risk: "high",
  },
  {
    id: "package-publish",
    tool: "Bash",
    match: String.raw`^(?:npm|pnpm|yarn|bun)\b(?: \S+)*? (?:publish|unpublish|deprecate)(?: |$)|^(?:cargo|poetry|uv|flit|hatch|lerna|changeset) publish\b|^gem push\b|^twine upload\b`,
    reason: "Publishes a package to a public registry.",
    risk: "high",
  },
  {
    id: "docker-push",
    tool: "Bash",
    match: String.raw`^(?:docker|podman)\b(?: \S+)*? (?:push|manifest push)\b|^docker buildx build\b.*--push\b`,
    reason: "Pushes a container image to a registry.",
    risk: "high",
  },
  {
    id: "rm-recursive",
    tool: "Bash",
    match: String.raw`^rm\b(?: \S+)*? (?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)\b`,
    // Rebuilding generated output is routine and recoverable.
    unless: String.raw`^rm(?: -\S+)+(?: (?:\./)?(?:node_modules|dist|build|coverage|\.next|\.turbo|target|__pycache__)/?)+$`,
    reason: "Deletes files and directories recursively.",
    risk: "high",
  },
  {
    id: "find-delete",
    tool: "Bash",
    match: String.raw`^find\b.* -delete\b`,
    reason: "Deletes every file the search finds.",
    risk: "high",
  },
  {
    id: "disk-overwrite",
    tool: "Bash",
    match: String.raw`^(?:dd\b.* of=|mkfs\S*|shred|diskutil (?:erase|partition|reformat)\S*)`,
    reason: "Overwrites a disk or file irrecoverably.",
    risk: "high",
  },
  {
    id: "git-reset-hard",
    tool: "Bash",
    match: String.raw`^git reset\b(?: \S+)*? --hard\b`,
    reason: "Discards uncommitted work.",
    risk: "high",
  },
  {
    id: "git-clean",
    tool: "Bash",
    match: String.raw`^git clean\b(?: \S+)*? (?:-[A-Za-z]*f[A-Za-z]*|--force)\b`,
    reason: "Deletes untracked files.",
    risk: "high",
  },
  {
    id: "git-branch-delete",
    tool: "Bash",
    match: String.raw`^git branch\b(?: \S+)*? (?:-[A-Za-z]*D[A-Za-z]*|--delete --force|--force --delete)\b`,
    reason: "Force-deletes a branch that may hold unmerged work.",
    risk: "medium",
  },
  {
    id: "git-history-loss",
    tool: "Bash",
    match: String.raw`^git (?:stash (?:drop|clear)|reflog expire|filter-branch|update-ref -d)\b`,
    reason: "Discards saved work or history.",
    risk: "high",
  },
  {
    id: "sql-destroy",
    tool: "Bash",
    match: String.raw`\b(?:${SQL_DESTROY})`,
    unless: INERT,
    flags: "i",
    reason: "Drops or truncates data.",
    risk: "high",
  },
  {
    id: "sql-destroy-piped",
    tool: "Bash",
    scope: "command",
    match: String.raw`^(?=[\s\S]*\b(?:${SQL_CLIENTS})\b)[\s\S]*\b(?:${SQL_DESTROY})`,
    flags: "i",
    reason: "Drops or truncates data.",
    risk: "high",
  },
  {
    id: "db-destroy-tools",
    tool: "Bash",
    match: String.raw`^(?:dropdb|dropuser|mysqladmin drop)\b|^redis-cli\b.*\bflush(?:all|db)\b|^prisma (?:migrate reset|db push\b.*--force-reset)\b`,
    flags: "i",
    reason: "Destroys a database or its data.",
    risk: "high",
  },
  {
    id: "infra-destroy",
    tool: "Bash",
    match: String.raw`^(?:terraform|tofu|terragrunt)(?: run-all)? (?:destroy|state (?:rm|mv|push)|workspace delete)\b|^kubectl delete\b|^helm (?:uninstall|delete)\b|^pulumi destroy\b|^cdk destroy\b`,
    reason: "Destroys infrastructure or cluster resources.",
    risk: "high",
  },
  {
    id: "infra-apply",
    tool: "Bash",
    match: String.raw`^(?:terraform|tofu|terragrunt)(?: run-all)? apply\b|^kubectl (?:apply|create|replace|patch|scale|rollout|set|expose|run)\b|^helm (?:install|upgrade|rollback)\b|^pulumi up\b|^cdk deploy\b`,
    reason: "Changes live infrastructure, which can cost money.",
    risk: "high",
  },
  {
    id: "deploy",
    tool: "Bash",
    match: String.raw`^(?:vercel|vc)\b.*(?: --prod(?:uction)?\b| promote\b)|^(?:netlify|wrangler|firebase|serverless|sls|fly|flyctl|heroku|railway|gcloud (?:app|run|functions)) (?:deploy|publish|up)\b`,
    reason: "Deploys to a live environment.",
    risk: "high",
  },
  {
    id: "vercel-remove",
    tool: "Bash",
    match: String.raw`^(?:vercel|vc) (?:rm|remove|domains rm|env rm)\b`,
    reason: "Removes a Vercel deployment or setting.",
    risk: "high",
  },
  {
    id: "aws-create",
    tool: "Bash",
    match: String.raw`^aws\b(?: \S+)*? (?:${AWS_BUILD}|cloudformation deploy|s3 (?:sync|mv))\b`,
    reason: "Creates or changes cloud resources, which can cost money.",
    risk: "high",
  },
  {
    id: "aws-destroy",
    tool: "Bash",
    match: String.raw`^aws\b(?: \S+)*? (?:${AWS_DESTROY}|s3 (?:rm|rb))\b`,
    reason: "Deletes cloud resources.",
    risk: "high",
  },
  {
    id: "gcloud-change",
    tool: "Bash",
    match: String.raw`^(?:gcloud|az)\b(?: \S+)*? (?:create|delete|deploy|submit|purge|remove|destroy|set-iam-policy|add-iam-policy-binding|remove-iam-policy-binding)\b|^gsutil\b(?: \S+)*? (?:rm|rb|mv|rsync)\b`,
    reason: "Creates or deletes cloud resources, which can cost money.",
    risk: "high",
  },
  {
    id: "mail",
    tool: "Bash",
    match: String.raw`^(?:mail|mailx|sendmail|msmtp|ssmtp|mutt|neomutt|s-nail|swaks|mpack|himalaya)\b|^curl\b.*smtps?://`,
    reason: "Sends email.",
    risk: "high",
  },
  {
    id: "http-write",
    tool: "Bash",
    match: String.raw`^(?:curl|wget|http|https|xh)\b.*(?: -d\b| --data\S*| -F\b| --form\b| -T\b| --upload-file\b| --post-\S+| -X ?(?:POST|PUT|PATCH|DELETE)\b| --request[ =](?:POST|PUT|PATCH|DELETE)\b)`,
    unless: String.raw`(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)`,
    reason: "Sends data to a remote service.",
    risk: "medium",
  },
  {
    id: "mcp-send",
    tool: "mcp__*__send*",
    reason: "Sends a message through an integration.",
    risk: "high",
  },
  {
    id: "mcp-publish",
    tool: "mcp__*__publish*",
    reason: "Publishes through an integration.",
    risk: "high",
  },
  {
    id: "mcp-merge",
    tool: "mcp__*__merge*",
    reason: "Merges changes through an integration.",
    risk: "high",
  },
  {
    id: "mcp-pull-request",
    tool: "mcp__*__create_pull_request",
    reason: "Opens a pull request through an integration.",
    risk: "high",
  },
  {
    id: "mcp-deploy",
    tool: "mcp__*__deploy*",
    reason: "Deploys through an integration.",
    risk: "high",
  },
  {
    id: "mcp-delete",
    tool: "mcp__*__delete*",
    reason: "Deletes data through an integration.",
    risk: "high",
  },
  {
    id: "opaque-exec",
    tool: "Bash",
    scope: "command",
    match: String.raw`(?:^| ; )(?:base64|openssl enc|xxd -r)\b[^;]* ; (?:sh|bash|zsh)(?: -s)?(?: ; |$)|(?:^| ; )eval\b[^;]*(?:\$\(|\`)`,
    reason: "Runs code that cannot be read before it runs.",
    risk: "high",
  },
];
