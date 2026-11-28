#!/usr/bin/env bash
# Check that Ollama models are actually live before a swarm/eval uses them.
# A daemon's `ollama list` can still show retired cloud tags; this asks the endpoint.
#   scripts/check-ollama-models.sh                         # every model in examples/*.json
#   scripts/check-ollama-models.sh kimi-k3:cloud glm-5.3:cloud
#   OLLAMA_BASE_URL=https://ollama.com OLLAMA_API_KEY=... scripts/check-ollama-models.sh glm-5.3-flash
set -uo pipefail
base="${OLLAMA_BASE_URL:-http://127.0.0.1:11434}"
key="${OLLAMA_API_KEY:-ollama}"
cd "$(dirname "$0")/.."
models=("$@")
if [[ ${#models[@]} -eq 0 ]]; then
  while IFS= read -r m; do models+=("$m"); done < <(node -e '
    const fs=require("fs"),seen=new Set();
    for (const f of fs.readdirSync("examples").filter(f=>/^swarm\..*\.json$/.test(f))) {
      const s=JSON.parse(fs.readFileSync("examples/"+f));
      Object.values(s.defaults?.models??{}).forEach(m=>seen.add(m));
      (s.members??[]).forEach(m=>m.model&&seen.add(m.model));
    }
    console.log([...seen].join("\n"))')
fi
fail=0
for m in "${models[@]}"; do
  r="$(curl -s -m 90 "$base/v1/chat/completions" -H 'content-type: application/json' -H "authorization: Bearer $key" \
    -d "{\"model\":\"$m\",\"messages\":[{\"role\":\"user\",\"content\":\"reply with: ok\"}],\"max_tokens\":8}")"
  if grep -q '"choices"' <<<"$r"; then printf 'LIVE  %s\n' "$m"
  else printf 'DEAD  %s  %s\n' "$m" "$(sed -E 's/.*"message":"([^"]{0,100}).*/\1/' <<<"$r")"; fail=1; fi
done
exit $fail
