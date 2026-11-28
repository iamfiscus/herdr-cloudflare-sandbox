#!/usr/bin/env bash
# Build worker/.dev.vars (gitignored, mode 600) from logins already on this machine.
# Never prints a secret: only which credentials were found.
#   BOX_TOKEN                kept if present, else generated
#   CODEX_AUTH_JSON_B64      base64 of $cfg/codex-home/auth.json, a DEDICATED ChatGPT login
#                            (never ~/.codex: refresh tokens are single-use, see JOURNAL §10)
#   CLAUDE_CODE_OAUTH_TOKEN  $CLAUDE_CODE_OAUTH_TOKEN, else ~/.config/herdr-cf-sandbox/claude-oauth-token
#                            (create it with: claude setup-token > that file, or paste into it)
#   ANTHROPIC_API_KEY / OPENAI_API_KEY  passed through from the environment if set
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/worker/.dev.vars"
cfg="${HERDR_CF_CONFIG_DIR:-$HOME/.config/herdr-cf-sandbox}"
umask 077

box_token=""
[[ -f "$out" ]] && box_token="$(sed -n 's/^BOX_TOKEN=//p' "$out")"
[[ -n "$box_token" ]] || box_token="$(openssl rand -hex 16)"

{
  echo "BOX_TOKEN=$box_token"
  # Codex (ChatGPT login) uses a DEDICATED login owned by this plugin, never ~/.codex:
  # ChatGPT refresh tokens are single-use, so a box that refreshes a borrowed session
  # silently logs your own machine out (this happened during the dry run; JOURNAL §10).
  #   mkdir -p "$cfg/codex-home" && CODEX_HOME="$cfg/codex-home" codex login
  if [[ -f "$cfg/codex-home/auth.json" ]]; then
    echo "CODEX_AUTH_JSON_B64=$(base64 < "$cfg/codex-home/auth.json" | tr -d '\n')"
    echo "codex: using the plugin's dedicated login ($cfg/codex-home)" >&2
  else
    echo "codex: no dedicated login; run: mkdir -p $cfg/codex-home && CODEX_HOME=$cfg/codex-home codex login  (or use OPENAI_API_KEY / provider ollama)" >&2
  fi
  claude_token="${CLAUDE_CODE_OAUTH_TOKEN:-}"
  if [[ -z "$claude_token" && -f "$cfg/claude-oauth-token" ]]; then
    # Accept either the bare token or setup-token's full output; keep the sk-ant-oat token.
    claude_token="$(grep -oE 'sk-ant-oat[0-9A-Za-z_-]+' "$cfg/claude-oauth-token" | tail -1 || true)"
  fi
  if [[ -n "$claude_token" ]]; then
    echo "CLAUDE_CODE_OAUTH_TOKEN=$claude_token"
    echo "claude + pi: using a Claude subscription OAuth token" >&2
  else
    echo "claude + pi: no token (run: claude setup-token, save it to $cfg/claude-oauth-token)" >&2
  fi
  # EGRESS_MODE=open lets containers reach the internet directly. Needed for Codex on a
  # ChatGPT login: chatgpt.com rejects requests re-originated by the Worker's fetch().
  [[ -n "${EGRESS_MODE:-}" ]] && echo "EGRESS_MODE=$EGRESS_MODE" && echo "egress: $EGRESS_MODE" >&2
  [[ -n "${ANTHROPIC_API_KEY:-}" ]] && echo "ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY" && echo "anthropic api key: from env" >&2
  [[ -n "${OPENAI_API_KEY:-}" ]] && echo "OPENAI_API_KEY=$OPENAI_API_KEY" && echo "openai api key: from env" >&2
  true
} > "$out"
chmod 600 "$out"
echo "wrote $out (restart wrangler dev to pick it up)" >&2
