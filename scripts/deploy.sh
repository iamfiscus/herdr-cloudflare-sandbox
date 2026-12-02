#!/usr/bin/env bash
# Deploy the control Worker to Cloudflare, with its secrets, and save how to reach it.
#
#   scripts/deploy.sh                 # EGRESS_MODE=allowlist (default)
#   EGRESS_MODE=open scripts/deploy.sh
#
# Secrets come from the same places as `npm run secrets` (scripts/build-dev-vars.sh), but go
# to a temp file that is deleted on exit and are uploaded with `wrangler deploy --secrets-file`.
# The deployed Worker gets its OWN BOX_TOKEN (not the local one), kept in
# ~/.config/herdr-cf-sandbox/deployed.env together with the URL. Use it with:
#   set -a; . ~/.config/herdr-cf-sandbox/deployed.env; set +a; cf-box health
# Ollama is reached at https://ollama.com with OLLAMA_API_KEY (no local daemon in the cloud).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cfg="${HERDR_CF_CONFIG_DIR:-$HOME/.config/herdr-cf-sandbox}"
deployed="$cfg/deployed.env"
egress="${EGRESS_MODE:-allowlist}"
umask 077
mkdir -p "$cfg"

token=""
[[ -f "$deployed" ]] && token="$(sed -n 's/^CF_BOX_TOKEN=//p' "$deployed")"
[[ -n "$token" ]] || token="$(openssl rand -hex 24)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
env -u EGRESS_MODE HERDR_CF_VARS_OUT="$tmp/vars.env" HERDR_CF_BOX_TOKEN="$token" bash "$root/scripts/build-dev-vars.sh"
# KEY=value lines -> JSON (no $ expansion, unlike dotenv)
node -e '
  const fs = require("node:fs");
  const out = {};
  for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  // Deployed secrets cap at 5.1 kB; base64 of a ChatGPT auth.json is ~5.8 kB. Send it raw
  // and minified as CODEX_AUTH_JSON instead (the Worker accepts either).
  if (out.CODEX_AUTH_JSON_B64) {
    out.CODEX_AUTH_JSON = JSON.stringify(JSON.parse(Buffer.from(out.CODEX_AUTH_JSON_B64, "base64").toString("utf8")));
    delete out.CODEX_AUTH_JSON_B64;
  }
  for (const [k, v] of Object.entries(out)) if (v.length > 5100) throw new Error(`${k} is ${v.length} bytes, over the 5.1 kB secret limit`);
  fs.writeFileSync(process.argv[2], JSON.stringify(out));
  console.error("secrets: " + Object.keys(out).join(", "));
' "$tmp/vars.env" "$tmp/secrets.json"

cd "$root"
npx wrangler deploy --config worker/wrangler.jsonc --secrets-file "$tmp/secrets.json" \
  --var "OLLAMA_BASE_URL:https://ollama.com" --var "EGRESS_MODE:$egress" 2>&1 | tee "$tmp/deploy.log"
url="$(grep -oE 'https://[A-Za-z0-9.-]+\.workers\.dev' "$tmp/deploy.log" | head -1)"
[[ -n "$url" ]] || { echo "deploy: no workers.dev URL in the output" >&2; exit 1; }
printf 'CF_BOX_URL=%s\nCF_BOX_TOKEN=%s\n' "$url" "$token" > "$deployed"
chmod 600 "$deployed"
echo "deployed: $url (egress $egress); token + url saved to $deployed" >&2
