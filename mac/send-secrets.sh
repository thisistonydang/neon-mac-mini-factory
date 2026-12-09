#!/bin/bash
# Run on your laptop. Gives a Mac its own AI Gateway credential and writes its
# ~/.factory/worker.env over SSH. The secrets go straight from the Neon CLI and your
# laptop's worker.env into the file on the Mac. They're never printed.
#
#   mac/send-secrets.sh factory@mac-mini.local [worker-id]
#   mac/send-secrets.sh --dry-run factory@mac-mini.local   shows what it would do
#
# It copies the database login (factory_worker) and the other settings from the
# laptop's ~/.factory/worker.env, except LOCKFILE_REGISTRY_REWRITE, which is only for
# the laptop's private npm registry.

set -euo pipefail
. "$(dirname "$0")/lib.sh"

dry=0
if [ "${1:-}" = "--dry-run" ]; then
  dry=1
  shift
fi
target="${1:-}"
[ -n "$target" ] || die "usage: mac/send-secrets.sh [--dry-run] <ssh target> [worker-id]"
host="${target#*@}"
worker_id="${2:-${host%%.*}}"
project="$(node -p 'require(process.argv[1]).projectId' "$REPO_DIR/.neon" 2>/dev/null || true)"
project="${NEON_PROJECT_ID:-${project:-rough-smoke-40118189}}"
branch="${NEON_BRANCH:-main}"
name="factory-worker-$worker_id"

[ -f "$WORKER_ENV" ] || die "no $WORKER_ENV on this laptop to copy the settings from"
for key in FACTORY_DATABASE_URL FACTORY_FUNCTION_URL FACTORY_REPO NEON_AI_GATEWAY_BASE_URL; do
  [ -n "$(env_value "$key")" ] || die "$WORKER_ENV has no $key"
done
command -v neon >/dev/null 2>&1 || die "the neon command is missing"

step "Plan"
ok "SSH target: $target"
ok "worker id: $worker_id"
ok "new AI Gateway credential: $name, on project $project, branch $branch"
ok "copied from this laptop: FACTORY_DATABASE_URL FACTORY_FUNCTION_URL FACTORY_REPO NEON_AI_GATEWAY_BASE_URL AGENT_MODEL"
if [ "$dry" -eq 1 ]; then
  echo
  echo "Dry run: nothing was created or sent."
  exit 0
fi

step "SSH"
# shellcheck disable=SC2016
existing="$(ssh "$target" 'test -f ~/.factory/worker.env && sed -n "s/^# AI Gateway credential \([^ ]*\).*/\1/p" ~/.factory/worker.env | head -n 1; true')" ||
  die "can't reach $target over SSH"
ok "reached $target"
if [ -n "$existing" ]; then
  confirm "$target already has a worker.env (credential $existing). Replace it?" || exit 1
fi

step "AI Gateway credential"
created="$(neon credentials create --project-id "$project" --branch "$branch" --name "$name" \
  --scope ai_gateway:invoke -o json)" || die "couldn't create the credential"
# The JSON holds the secret, so it goes through stdin, never a command line.
token_id="$(printf '%s' "$created" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).token_id)')"
# If anything below fails, revoke the new credential so it doesn't linger.
cleanup() {
  warn "revoking $token_id because the secrets weren't sent"
  neon credentials revoke "$token_id" --project-id "$project" --branch "$branch" >/dev/null 2>&1 || true
}
trap cleanup EXIT
ok "created $name ($token_id)"

step "Send"
model="$(env_value AGENT_MODEL)"
printf '%s' "$created" | SRC="$WORKER_ENV" node -e '
  const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const [id, name, workerId, model] = process.argv.slice(1);
  const expires = c.expires_at ? `, expires ${c.expires_at}` : "";
  const env = (k) => {
    const line = require("fs").readFileSync(process.env.SRC, "utf8").split("\n").filter((l) => l.startsWith(k + "=")).pop();
    return line ? line.slice(k.length + 1) : "";
  };
  process.stdout.write([
    "# neon-mac-mini-factory worker settings. Never commit or share this file.",
    `# AI Gateway credential ${id} (${name}), scope ai_gateway:invoke${expires}`,
    `NEON_AI_GATEWAY_BASE_URL=${env("NEON_AI_GATEWAY_BASE_URL")}`,
    `NEON_AI_GATEWAY_TOKEN=${c.api_token}`,
    "",
    "# Database login for role factory_worker (pooled). It can only call the worker functions.",
    `FACTORY_DATABASE_URL=${env("FACTORY_DATABASE_URL")}`,
    "",
    `FACTORY_FUNCTION_URL=${env("FACTORY_FUNCTION_URL")}`,
    `FACTORY_REPO=${env("FACTORY_REPO")}`,
    `WORKER_ID=${workerId}`,
    `AGENT_MODEL=${model || "claude-sonnet-5-5"}`,
    "",
  ].join("\n"));
' "$token_id" "$name" "$worker_id" "$model" |
  ssh "$target" 'umask 077 && mkdir -p ~/.factory && chmod 700 ~/.factory &&
    cat > ~/.factory/worker.env.new && mv ~/.factory/worker.env.new ~/.factory/worker.env'
trap - EXIT
ok "wrote ~/.factory/worker.env on $target (only its owner can read it)"

if [ -n "$existing" ] && [ "$existing" != "$token_id" ]; then
  warn "the old credential $existing still works. Revoke it: neon credentials revoke $existing"
fi
cat <<EOF

Next, on the Mac: run mac/doctor.sh. Within 5 minutes the factory session starts on its own,
or run mac/start.sh to start it now.
EOF
