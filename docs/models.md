# Agents, providers and models

Every swarm member is **agent × provider × model**:

| agent | CLI in the image | native provider (borrowed login or key) | ollama provider |
|---|---|---|---|
| `claude` | `@anthropic-ai/claude-code@2.1.332` | `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) or `ANTHROPIC_API_KEY` | Anthropic-compatible `/v1/messages` |
| `codex` | `@openai/codex@0.172.0` | `~/.codex/auth.json` (ChatGPT login) or `OPENAI_API_KEY` | OpenAI Responses `/v1/responses` |
| `pi` | `@earendil-works/pi-coding-agent@1.6.0` | `ANTHROPIC_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | `/v1/chat/completions` via `models.json` |
| `opencode` | `opencode-ai@1.19.6` | `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | `/v1/chat/completions` via `opencode.json` |
| `gemini` | `@google/gemini-cli@0.73.0` | `GEMINI_API_KEY` | not supported (Gemini API only; use `cloudflare`) |
| `shell` | bash | none (the prompt is a script) | none |

Providers: `auto` (the default), `cloudflare`, `native`, `ollama`, `openrouter`, or a custom one
defined in the spec. `auto` is `cloudflare` when the Worker has an AI Gateway token, else `native`.

## Cloudflare AI Gateway (the default)

One gateway token reaches every agent, and **it never enters a container**. The Worker's egress
handler (`Outbound`) sees every request a box makes. For requests to
`gateway.ai.cloudflare.com/v1/<your account>/…`, it removes provider key headers
(`authorization`, `x-api-key`, `x-goog-api-key`) and adds `cf-aig-authorization: Bearer <token>`.
Agents are configured with a placeholder key. Removing the key headers is required: AI
Gateway uses a stored provider key only when no key header is present, and a placeholder
value would fail. Requests for any other account's gateway get a 403, so a box can't send
the token to someone else's gateway logs. With `EGRESS_MODE=open` the Worker still intercepts
the gateway host, and only that host.

| agent | gateway route | API | model ids |
|---|---|---|---|
| claude | `/anthropic` | Anthropic Messages | Anthropic only: `claude-haiku-5-5` (or `anthropic/claude-haiku-5-5`) |
| codex | `/openai` for OpenAI models (Cloudflare's recipe) | OpenAI Responses | `gpt-6.1-terra` / `openai/gpt-6.1-terra`. Workers AI models fail: Workers AI's Responses API rejects function tools |
| pi | `/anthropic` for `anthropic/…`, else `/compat` | Anthropic Messages, else Chat Completions | `anthropic/claude-haiku-5-5`, `workers-ai/@cf/zai-org/glm-5.3` |
| opencode | `/compat` | Chat Completions | `provider/model` |
| gemini | `/google-ai-studio` | Gemini API | Gemini only |

What it costs, as probed on 2026-12-08 (gateway `default`, authenticated):

| route | without credits | note |
|---|---|---|
| `/compat`, `workers-ai/@cf/…` (chat completions and responses) | **works** | billed to the Workers plan, no provider key |
| `/anthropic`, `/openai`, `/compat` with `anthropic/…` or `openai/…` | 402 *Insufficient unified billing credits* | add credits, or store a provider key in the gateway (BYOK) |
| `/google-ai-studio` | 403 for models Unified Billing does not cover | pick a covered model, or BYOK |
| `/compat/messages` | 400 *Compatibility endpoint: messages is not supported* | so Claude Code cannot use Workers AI models |
| `/compat` + Gemini 3 models with tools | 400 *missing a thought_signature* | use Gemini models from Gemini CLI (`/google-ai-studio`), not pi or OpenCode via `/compat` |

Verified with credits (2026-12-09, take 10): Claude Code, Codex, pi, OpenCode and Gemini CLI all through
the gateway, 5/5 and 25/25. See `examples/swarm.cloudflare.json` for the exact models.

Setup:

```bash
# an AI Gateway token with Run permission (dashboard → AI → AI Gateway), and your account id
pbpaste > ~/.config/herdr-cf-sandbox/cf-aig-token && chmod 600 ~/.config/herdr-cf-sandbox/cf-aig-token
npx wrangler whoami                                  # copy the Account ID
echo <account-id> > ~/.config/herdr-cf-sandbox/cf-account-id
npm run secrets                                      # cf aig token: found, cf account id: found
CF_AIG_GATEWAY=my-gateway npm run secrets            # a gateway other than "default"
```

Workers AI models with tool calling (`/accounts/<id>/ai/models/search`, December 2026) include
`@cf/openai/gpt-oss-120b`, `@cf/zai-org/glm-5.3`, `@cf/deepseek-ai/deepseek-v4.1-flash-1017`,
`@cf/thinkingmachines/inkling-2-small`, `@cf/qwen/qwen3.8-27b` and `@cf/meta/llama-4-scout-17b-16e-instruct`.
If a `cloudflare` member names no model, the Worker picks one (`CF_DEFAULT_MODELS` in
`worker/src/index.ts`). Gemini CLI then uses its own default.

Recipes: [developers.cloudflare.com/ai-gateway/integrations/coding-agents](https://developers.cloudflare.com/ai-gateway/integrations/coding-agents/claude-code/).
The plugin follows them, except that the token is added by the Worker instead of sitting in
each agent's config, and Gemini CLI needs no custom domain or Access app (Cloudflare's guide
needs both because Gemini CLI cannot send custom headers).

## Custom providers

Any endpoint that speaks the same three APIs as Ollama and OpenRouter (`<baseUrl>/v1/messages`,
`/v1/responses`, `/v1/chat/completions`) can be defined in the spec and used by name:

```json
"providers": { "my-llm": { "baseUrl": "https://llm.example.com", "keyEnv": "MY_LLM_API_KEY" } },
"members": [{ "id": "pi-a", "agent": "pi", "provider": "my-llm", "model": "some-model", "prompt": "…" }]
```

- The key is the Worker secret named by `keyEnv`. It must end in `_API_KEY` and can't be
  `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`. `npm run secrets` and `npm run deploy`
  pick up any `~/.config/herdr-cf-sandbox/<name>-api-key` file (`my-llm-api-key` → `MY_LLM_API_KEY`).
- In `allowlist` mode the Worker lets that box, and only that box, reach the `baseUrl` host.
- `baseUrl` must be https, or `http://host.docker.internal` for a server on your machine.
- `examples/swarm.custom.json` defines OpenRouter this way, as a working example.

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
