# herdr-cf-sandbox

**Swarm coding agents across Cloudflare Sandboxes, driven from [herdr](https://herdr.dev).**

One task, N agents, N isolated containers. Each member (Claude Code, Codex, pi, OpenCode or
Gemini CLI; by default through **Cloudflare AI Gateway**, or on its own login, Ollama, OpenRouter
or any endpoint you define) gets a byte-identical snapshot of your worktree
in its own Cloudflare Sandbox. herdr shows every remote agent in its sidebar as
working → done. When they finish, each patch is graded in its own box, all patches are
merged in a clean box, and the merged tree is tested. Everything is recorded:
a timestamped `run.jsonl`, per-member events and diffs, `summary.json` and `RESULTS.md`.

![five agents through Cloudflare AI Gateway, in herdr](docs/assets/swarm-take10.gif)

> Status: **0.3, verified on real Cloudflare Sandboxes.** A deployed Worker with egress `allowlist` ran
> **all five agents through Cloudflare AI Gateway**, with the gateway token added by the Worker and never
> in a box: 5/5 members, 25/25 merged tests, 49s, $0.05 of Unified Billing ([take 10](docs/dry-run.md)).
> Workers AI models alone (no credits): 4/4, 20/20 (take 9). OpenRouter: 4/4, 20/20 (take 8).
> Native logins (Claude token, ChatGPT) are verified locally under `wrangler dev` but not yet on
> Cloudflare. See [docs/dry-run.md](docs/dry-run.md) for exactly what was tested and what failed.

## How it works

```
herdr action "swarm"  ─►  cf-box swarm .herdr-swarm.json
                             │ pack worktree once (tar.gz, sha256 logged)
                             ├─► box A: upload → claude   ┐  each in its own
                             ├─► box B: upload → codex    │  Cloudflare Sandbox
                             ├─► box C: upload → pi       │  (Durable Object +
                             └─► box D: upload → opencode ┘   Container)
                             │ herdr panes tail each box; `pane report-agent` → sidebar
                             │ grade each member in its box  (pass / fail / error)
                             └─► box I: snapshot + all patches (git apply --3way) → full test
                                 → RESULTS.md · summary.json · herdr notification
```

The details are in [ARCHITECTURE.md](ARCHITECTURE.md), the models in [docs/models.md](docs/models.md),
and the build history (bugs included) in [docs/JOURNAL.md](docs/JOURNAL.md).

## Requirements

- herdr ≥ 0.9, Node ≥ 22, Docker (for local `wrangler dev` containers)
- At least one way for agents to reach a model:
  - **Cloudflare AI Gateway** (the default when configured): one gateway token for every agent,
    and it never enters a container. Save an AI Gateway token with `Run` permission as
    `~/.config/herdr-cf-sandbox/cf-aig-token` and your account id as `cf-account-id` next to it.
    Workers AI models (`workers-ai/@cf/...`) need nothing else. Anthropic, OpenAI and Gemini models
    need [Unified Billing](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)
    credits or keys stored in the gateway ([docs/models.md](docs/models.md#cloudflare-ai-gateway-the-default))
  - **Ollama**: a signed-in local daemon (`ollama signin`) proxies `:cloud` models
    into the containers, or set `OLLAMA_API_KEY` to use Ollama Cloud directly
  - **OpenRouter**: one key for every agent, saved as `~/.config/herdr-cf-sandbox/openrouter-api-key`
    or `$OPENROUTER_API_KEY` ([docs/models.md](docs/models.md#openrouter))
  - Claude: `claude setup-token` → `~/.config/herdr-cf-sandbox/claude-oauth-token`, or `ANTHROPIC_API_KEY`
  - Gemini CLI: `GEMINI_API_KEY` (or `~/.config/herdr-cf-sandbox/gemini-api-key`), or the gateway
  - Codex: a **dedicated** login, `mkdir -p ~/.config/herdr-cf-sandbox/codex-home && CODEX_HOME=~/.config/herdr-cf-sandbox/codex-home codex login` (Codex will not create the directory), or `OPENAI_API_KEY`.
    Never copy your own `~/.codex/auth.json`; see [the incident](docs/JOURNAL.md#10-incident-borrowing-a-chatgpt-login-broke-the-users-local-codex).

## Quick start (local)

```bash
git clone https://github.com/iamfiscus/herdr-cloudflare-sandbox && cd herdr-cloudflare-sandbox
./install.sh                                   # npm deps + cf-box on PATH
EGRESS_MODE=open npm run secrets               # worker/.dev.vars from logins on this machine (prints names, never values)
npm run dev                                    # control Worker + containers on http://127.0.0.1:8799
herdr plugin link "$PWD"                       # or: herdr plugin install iamfiscus/herdr-cloudflare-sandbox

cf-box health
scripts/check-ollama-models.sh                 # are the spec's models still live?
cf-box swarm examples/swarm.mixed.json --plan  # who runs what, on which model, boots nothing
```

Then, in herdr, focus a pane inside `examples/textkit` and run the action:

```bash
herdr plugin action invoke swarm --plugin oss.herdr-cf-sandbox
```

Or bind it to a key in your herdr config:

```toml
[[keys.command]]
key = "prefix+shift+s"
command = "herdr plugin action invoke swarm --plugin oss.herdr-cf-sandbox"
```

The action reads `.herdr-swarm.json` from the focused worktree and opens a `swarm: <name>` tab.
The orchestrator runs on the left, and each member gets a pane on the right.

## Swarm specs

```jsonc
{
  "name": "textkit-mixed",
  "dir": "textkit",                          // repo to snapshot (relative to the spec)
  "task": "Implement the textkit library ...",
  "rules": ["Only edit the one source file you are assigned."],
  "defaults": { "provider": "ollama", "models": { "claude": "glm-5.3-flash:cloud", "pi": "kimi-k3:cloud" } },
  // optional: your own OpenAI/Anthropic-compatible endpoint, used as "provider": "my-llm"
  "providers": { "my-llm": { "baseUrl": "https://llm.example.com", "keyEnv": "MY_LLM_API_KEY" } },
  "members": [
    { "id": "claude-slugify", "agent": "claude", "prompt": "Implement slugify ...", "check": "node --test test/slugify.test.js" },
    { "id": "codex-wordcount", "agent": "codex", "provider": "native", "prompt": "...", "check": "..." }
  ],
  "grade": { "cmd": "node --test", "timeoutMs": 120000 },
  "integrate": true,                          // false = eval mode: grade members independently
  "timeoutMs": 900000
}
```

Examples in [`examples/`](examples):

| spec | what it shows |
|---|---|
| `swarm.cloudflare.json` | all **five** agents through Cloudflare AI Gateway (Claude and Gemini need gateway credits) |
| `swarm.workers-ai.json` | four members on Workers AI models through the gateway: no provider keys, no credits |
| `swarm.custom.json` | a custom provider defined in the spec (`providers.my-gateway`) |
| `swarm.shell.json` | plumbing only: scripted bash "agents", no models, one deliberate FAIL |
| `swarm.mixed.json` | four agents, four slices; codex on a native login, the rest on Ollama |
| `swarm.ollama.json` | all four agents on Ollama cloud models |
| `swarm.openrouter.json` | all four agents on OpenRouter models (verified on real Cloudflare) |
| `swarm.native.json` | agents on their own logins / API keys |
| `swarm.model-eval.json` | one agent, whole task, a different model per member: a model shoot-out |

Provider resolution: `CF_SWARM_PROVIDER` > `member.provider` > `defaults.provider` > **`auto`**.
`auto` means Cloudflare AI Gateway when the Worker has a gateway token (`cf-box health` shows
`"gateway": true`), else each agent's own login. A name under `providers` is a custom endpoint:
its `baseUrl` must serve `/v1/messages` (Claude Code), `/v1/responses` (Codex) and
`/v1/chat/completions` (pi, OpenCode), and its key is the Worker secret `keyEnv`
(`npm run secrets` picks up any `~/.config/herdr-cf-sandbox/<name>-api-key` file).

For evals, override models per run without editing specs: `CF_SWARM_PROVIDER`,
`CF_SWARM_MODEL`, `CF_SWARM_MODEL_<AGENT>` ([docs/models.md](docs/models.md#env-vars-for-evals-no-spec-edits)).

## CLI

```text
cf-box health | up <box> | run <box> --agent A --prompt P [--provider auto|cloudflare|native|ollama|openrouter] [--model M] [--follow]
cf-box tail <box> --agent A | status <box> | diff <box> | pull <box> | exec <box> <cmd> | kill <box>
cf-box swarm <spec> [--plan] [--keep] [--apply] [--no-herdr] [--verbose] [--out DIR]
```

## Deploying the Worker

```bash
npx wrangler login
npm run deploy                                   # or: EGRESS_MODE=open npm run deploy (needed for ChatGPT logins)
set -a; . ~/.config/herdr-cf-sandbox/deployed.env; set +a
cf-box health                                    # {"ok":true,"egress":"allowlist"}
cf-box swarm examples/swarm.openrouter.json
```

`scripts/deploy.sh` does the following:
- collects the same credentials as `npm run secrets` and uploads them with `wrangler deploy --secrets-file`,
  using a temp file that is deleted afterwards;
- creates a separate `BOX_TOKEN` for the deployed Worker;
- points Ollama at `https://ollama.com`;
- saves the Worker URL and token to `~/.config/herdr-cf-sandbox/deployed.env` (mode 600).

Containers require the Workers Paid plan. The first container starts right after a deploy can return a
5xx while the image rolls out. `cf-box` retries those automatically.
To record against the deployed Worker, source `deployed.env`, then run `demo/record.sh <spec>`.

## Recording a demo

`demo/record.sh` runs the whole thing unattended. It starts herdr inside a headless
asciinema recording, drives it through the herdr CLI (shows the plan, invokes the `swarm`
action), snapshots herdr's own agent and pane state every 2s, then renders `.cast` → `.gif` →
`.mp4`. herdr runs under a throwaway `HOME` so your machines and sessions stay off screen.

## Security notes

- Every route except `/health` needs `Authorization: Bearer $BOX_TOKEN`.
- The AI Gateway token never enters a container. Boxes get a placeholder; the Worker's egress
  handler adds `cf-aig-authorization` only to requests for **this account's** gateway and strips
  provider key headers, so the gateway bills with credits or its stored keys.
- Agent credentials reach only the tasks that need them, as env vars or one file
  (`/root/.codex/auth.json`). They never appear in `run.jsonl` or the run artifacts.
- `EGRESS_MODE=allowlist` (default) intercepts all container traffic and only lets model
  and auth hosts through. `open` is needed for ChatGPT logins and the host Ollama daemon.
  See [ARCHITECTURE.md](ARCHITECTURE.md#credentials-and-egress).
- Agents run with approvals off (`--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, `--auto`):
  **the container is the sandbox.** Nothing lands in your worktree unless you `cf-box pull` or pass `--apply`.

## Known issues

- **OpenCode's first run in a new box sometimes stalls for 4-8 minutes.** The model has already
  replied; OpenCode keeps the box's single vCPU busy with no network traffic, then finishes
  correctly. A later run in the same box takes about 30s. The Worker runs a model-free
  `opencode models` before every OpenCode task, which avoided the stall in 7 of 8 trials (it
  happened in roughly 8 of 10 before), but it can still happen. Every member still passes. A stalled
  OpenCode member sets the swarm's wall time, so leave OpenCode out of a spec when speed matters.
  Details: [JOURNAL.md](docs/JOURNAL.md#opencode-first-run-stall).

## Credits

The Worker's runner is adapted from [cloudflare/sandbox-sdk `examples/coding-agents`](https://github.com/cloudflare/sandbox-sdk/tree/main/examples/coding-agents) (Apache-2.0).
The plugin shape follows [e2b-dev/herdr-e2b-sandbox](https://github.com/e2b-dev/herdr-e2b-sandbox) and
[vercel-labs/herdr-vercel-sandbox-plugin](https://github.com/vercel-labs/herdr-vercel-sandbox-plugin).

## License

Apache-2.0
