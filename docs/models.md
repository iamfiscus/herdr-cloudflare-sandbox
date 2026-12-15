# Agents, providers and models

Every swarm member is **agent × provider × model**:

| agent | CLI in the image | native provider (borrowed login or key) | ollama provider |
|---|---|---|---|
| `claude` | `@anthropic-ai/claude-code@2.1.332` | `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) or `ANTHROPIC_API_KEY` | Anthropic-compatible `/v1/messages` |
| `codex` | `@openai/codex@0.172.0` | `~/.codex/auth.json` (ChatGPT login) or `OPENAI_API_KEY` | OpenAI Responses `/v1/responses` |
| `pi` | `@earendil-works/pi-coding-agent@1.6.0` | `ANTHROPIC_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | `/v1/chat/completions` via `models.json` |
| `opencode` | `opencode-ai@1.19.6` | `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | `/v1/chat/completions` via `opencode.json` |
| `shell` | bash | none (the prompt is a script) | none |

A third provider, `openrouter`, works for all four agents with one `OPENROUTER_API_KEY`. See [OpenRouter](#openrouter).

## Ollama: two ways to reach cloud models

| mode | `OLLAMA_BASE_URL` | auth | model names | works when |
|---|---|---|---|---|
| **host daemon** (default for local dev) | `http://host.docker.internal:11434` | none: your daemon is signed in (`ollama signin`) | `:cloud` tags, e.g. `kimi-k3:cloud` | `wrangler dev` on Docker Desktop |
| **Ollama Cloud direct** | `https://ollama.com` | `OLLAMA_API_KEY` secret | bare names, e.g. `glm-5.3-flash` | deployed Worker, or anywhere |

Set them in `worker/.dev.vars` (local) or with `wrangler secret put OLLAMA_API_KEY` and a
`vars.OLLAMA_BASE_URL` change (deployed). In `allowlist` egress mode `ollama.com` is
already allowed. The host-daemon mode needs `EGRESS_MODE=open`, because the container talks
to your machine, not the internet.

What the Worker configures in the box for each agent (from
[docs.ollama.com/integrations](https://docs.ollama.com/integrations/claude-code)):

```text
claude    ANTHROPIC_BASE_URL=$OLLAMA_BASE_URL  ANTHROPIC_AUTH_TOKEN=$OLLAMA_API_KEY  ANTHROPIC_API_KEY=""
          claude --print --output-format stream-json --model <model>
codex     codex exec --json -c model_provider="ollama-cf"   (`ollama` is a reserved built-in id)
            -c 'model_providers.ollama-cf={ name="Ollama", base_url="$OLLAMA_BASE_URL/v1", wire_api="responses", env_key="OLLAMA_API_KEY" }'
            --model <model>
pi        ~/.pi/agent/models.json → providers.ollama { baseUrl: "$OLLAMA_BASE_URL/v1", api: "openai-completions",
                                                   apiKey: "$OLLAMA_API_KEY", models: [{ id: <model> }] }
          pi --mode json --model ollama/<model>
opencode  ~/.config/opencode/opencode.json → provider.ollama { npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "$OLLAMA_BASE_URL/v1", apiKey: "{env:OLLAMA_API_KEY}" }, models: { <model>: {} } }
          opencode run --format json --auto -m ollama/<model>
```

Check that every surface is reachable **from inside a sandbox** before a run:

```bash
cf-box exec probe "$(printf 'cat > /tmp/p.mjs <<"EOF"\n%s\nEOF\nnode /tmp/p.mjs http://host.docker.internal:11434 kimi-k3:cloud' "$(cat scripts/probe-gateway.mjs)")"
# chat/completions   200 1320ms ...   responses 200 ...   anthropic messages 200 ...
```

Check that the **models are still live**. `ollama list` keeps showing retired cloud tags,
which broke two takes of the dry run:

```bash
scripts/check-ollama-models.sh            # every model referenced in examples/*.json
scripts/check-ollama-models.sh kimi-k3:cloud glm-5.3:cloud
# LIVE  kimi-k3:cloud
# DEAD  deepseek-v4-flash:cloud  deepseek-v4-flash:0731 was retired on September 25, 2026. ...
```

Live on 2026-11-25 (via the host daemon): `glm-5.3-flash:cloud`, `glm-5.3:cloud`, `kimi-k3:cloud`,
`kimi-k2.7-code:cloud`, `deepseek-v4.1-flash:cloud`, `minimax-m3.1-flash:cloud`,
`mistral-large-4:cloud`, `inkling-2-small:cloud` (2026-11-27). Retired: `deepseek-v4-flash`. The full list is at
[ollama.com/search?c=cloud](https://ollama.com/search?c=cloud). Pick tool-capable models;
the agents need tool calls.

## OpenRouter

`provider: "openrouter"` routes every agent through [OpenRouter](https://openrouter.ai) with one
key. OpenRouter serves the same three APIs the agents need, so it uses the same gateway
recipe as Ollama (`#gateway` in `worker/src/index.ts`):

```text
claude    ANTHROPIC_BASE_URL=https://openrouter.ai/api  ANTHROPIC_AUTH_TOKEN=$OPENROUTER_API_KEY  ANTHROPIC_API_KEY=""
          claude --print ... --model anthropic/claude-haiku-5.5
codex     -c model_provider="openrouter-cf"
          -c 'model_providers.openrouter-cf={ base_url="https://openrouter.ai/api/v1", wire_api="responses", env_key="OPENROUTER_API_KEY" }'
pi        ~/.pi/agent/models.json → providers.openrouter-cf { baseUrl: ".../api/v1", api: "openai-completions",
                                                          models: [{ id: <slug>, maxTokens: 65536 }] }
opencode  ~/.config/opencode/opencode.json → provider.openrouter-cf { npm: "@ai-sdk/openai-compatible", ... }
```

Sources: OpenRouter's guides for [Claude Code](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration),
[Codex](https://openrouter.ai/docs/cookbook/coding-agents/codex-cli) and
[OpenCode](https://openrouter.ai/docs/cookbook/coding-agents/opencode-integration).

- **Model ids** are OpenRouter slugs: `anthropic/claude-haiku-5.5`, `openai/gpt-6.1-terra`, `z-ai/glm-5.4`,
  `deepseek/deepseek-v4.1-flash-1017`. Only pick models listed with tool support:
  `curl -s -H "Authorization: Bearer $OPENROUTER_API_KEY" "https://openrouter.ai/api/v1/models?supported_parameters=tools"`.
- **pi** registers OpenRouter as a custom provider, not pi's built-in `openrouter` (the
  [auth.json setup](https://gist.github.com/ERICJ3ffrey/1067c38028fa1c9e2914b30c63a2448a) works on a laptop).
  The sandbox runs pi with `PI_OFFLINE=1`, so the built-in provider can't fetch its model list. The
  custom entry also sets `maxTokens: 65536`. pi's default for custom models is 16,384, and GLM 5.4
  used all of it reasoning on the first Cloudflare run (JOURNAL §14).
- **Key**: `~/.config/herdr-cf-sandbox/openrouter-api-key` (one line, mode 600) or `$OPENROUTER_API_KEY`.
  `npm run secrets` and `npm run deploy` both pick it up. Check it with
  `curl -s -H "Authorization: Bearer $OPENROUTER_API_KEY" https://openrouter.ai/api/v1/key`.
- **Egress**: `openrouter.ai` is on the allowlist. OpenRouter worked with `EGRESS_MODE=allowlist` on real Cloudflare.
- **Check a model before a run**: `OPENROUTER_API_KEY=... node scripts/probe-gateway.mjs https://openrouter.ai/api <slug>`
  calls all three endpoints.
- **Cost**: all OpenRouter testing for this release (probes, 3 full swarms, 3 OpenCode comparisons) cost **$0.65**.

`examples/swarm.openrouter.json` runs the four-agent textkit task on OpenRouter.

## Choosing models in a spec

```jsonc
{
  "defaults": {
    "provider": "ollama",                         // provider for members that don't say
    "models": {                                   // per-agent model FOR THAT PROVIDER
      "claude": "glm-5.3-flash:cloud",
      "pi": "kimi-k3:cloud",
      "opencode": "inkling-2-small:cloud",
      "codex": "deepseek-v4.1-flash:cloud"
    }
  },
  "members": [
    { "id": "claude-slugify", "agent": "claude", "prompt": "..." },                    // ollama · glm-5.3-flash:cloud
    { "id": "codex-wordcount", "agent": "codex", "provider": "native", "prompt": "..." }, // ChatGPT login, codex's default model
    { "id": "pi-titlecase", "agent": "pi", "model": "kimi-k2.7-code:cloud", "prompt": "..." } // explicit model wins
  ]
}
```

`defaults.models` apply **only** to members on `defaults.provider`. A member that switches
provider does not inherit them. The rehearsal caught this: Codex on a ChatGPT login was
given an Ollama model, and ChatGPT refused it.

## Env vars for evals (no spec edits)

Resolution, highest first:

```text
provider:  CF_SWARM_PROVIDER  >  member.provider  >  spec.defaults.provider  >  "native"     (native | ollama | openrouter)
model:     CF_SWARM_MODEL_<AGENT>  >  CF_SWARM_MODEL  >  member.model  >  spec.defaults.models.<agent>  >  agent default
```

Always preview with `--plan`. It resolves everything and boots nothing:

```bash
cf-box swarm examples/swarm.mixed.json --plan
CF_SWARM_MODEL_PI=glm-5.3:cloud cf-box swarm examples/swarm.mixed.json --plan
```

Examples:

```bash
# Same swarm, every agent on one model: which model carries a 4-agent team?
for m in kimi-k3:cloud glm-5.3-flash:cloud kimi-k2.7-code:cloud; do
  CF_SWARM_PROVIDER=ollama CF_SWARM_MODEL=$m cf-box swarm examples/swarm.ollama.json --no-herdr --out runs/eval-$m
done

# Only swap pi's model; everyone else keeps the spec's choices
CF_SWARM_MODEL_PI=deepseek-v4.1-flash:cloud cf-box swarm examples/swarm.mixed.json

# Model shoot-out: every member gets the WHOLE task (no integration), one model each
cf-box swarm examples/swarm.model-eval.json --no-herdr
```

Each run's `summary.json` holds `provider`, `model`, `verdict`, `agentSecs`, token counts and
diffstat per member, so evals compare with `jq`:

```bash
jq -r '.members[] | [.id, .model, .verdict, .agentSecs, .usage.inputTokens, .usage.outputTokens] | @tsv' runs/*/summary.json
```

Cost columns are **agent-reported**. Claude Code prices tokens at Anthropic list prices
even when the backend is Ollama, and pi reports $0 for unknown models. Ollama Cloud bills
by plan, not by these numbers.
