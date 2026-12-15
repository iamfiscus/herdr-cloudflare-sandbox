# Architecture

herdr-cf-sandbox runs a **swarm** of coding agents, with one Cloudflare Sandbox per member,
on one task, and drives it from herdr. This document maps the layers, the data flow, the
state, and the invariants worth checking in review. For the build history and every bug
found on the way, see [docs/JOURNAL.md](docs/JOURNAL.md).

## Layers

```
┌─ herdr ──────────────────────────────────────────────────────────────────────┐
│ herdr-plugin.toml: actions start-worker · swarm · health                     │
│ panes: orchestrator + one per member · sidebar fed by `pane report-agent`    │
└──────────────┬───────────────────────────────────────────────────────────────┘
               │ invokes  (src/action.mjs: no TTY, so long work goes to a new tab/pane)
┌──────────────▼───────────────┐
│ cf-box CLI  (src/*.mjs)      │  zero runtime deps, Node ≥ 22
│  swarm.mjs   orchestration   │──── herdr CLI ────► tab create · pane split/run/rename
│  cli.mjs     verbs + `tail`  │                     pane report-agent (remote agent state)
│  pack.mjs    worktree → tgz  │                     notification show
│  events.mjs  per-agent JSON  │
│  recorder    run.jsonl + md  │
└──────────────┬───────────────┘
               │ HTTPS + Bearer BOX_TOKEN
┌──────────────▼──────────────────────────────────────────────────────────────┐
│ Worker (worker/src/index.ts)   routes → Durable Object `SwarmSandbox` by name │
│   upload · task · events?offset · stderr · diff · apply · exec · DELETE       │
│ Outbound WorkerEntrypoint: egress allowlist (EGRESS_MODE=allowlist)           │
└──────────────┬──────────────────────────────────────────────────────────────┘
               │ this.ctx.container  (start · exec · interceptOutboundHttps)
┌──────────────▼──────────────────────────────────────────────────────────────┐
│ Container (worker/Dockerfile): node 26 + git + claude + codex + pi + opencode │
│   /workspace/repo   snapshot + baseline commit                               │
│   /workspace/task   events.jsonl · stderr.log · pid · exit-code              │
└─────────────────────────────────────────────────────────────────────────────┘
```

**Why this split.** `@cloudflare/sandbox` 1.0 is thin: your Durable Object owns the
container, and the package adds `Files` (plus S3 mounts and directory backups). The Worker
is therefore the only place container APIs are called. The CLI speaks plain HTTP, so it
works the same against `wrangler dev` (Docker) and a deployed Worker (`CF_BOX_URL`). herdr is
only ever driven through its CLI, so the swarm also runs outside herdr (`--no-herdr`).

## The swarm flow (`cf-box swarm spec.json`)

| step | where | what | recorded as |
|---|---|---|---|
| 1 pack | local | `git ls-files -co --exclude-standard` → tar.gz, once; every member gets the same bytes | `snapshot.packed` (files, bytes, sha256) |
| 2 layout | herdr | orchestrator pane splits right; members stack down; each pane renamed | `herdr.layout` |
| 3 boot | Worker | per member, concurrently: `POST upload` (extract + `git commit` baseline) then `POST task` | `member.uploaded`, `member.started` (provider, model) |
| 4 watch | herdr pane | `cf-box tail <box>` streams formatted events; reports `working` → `idle` to herdr | pane scrollback, herdr sidebar |
| 4 watch | orchestrator | polls `GET task` every 3s until terminal or `timeoutMs` | `member.finished` / `member.timeout` |
| 5 collect | Worker | events, stderr, status, `git add -A && git diff --cached HEAD` | `members/<id>/*`, `member.collected` (diffstat + usage) |
| 6 grade | member box | the member's own `check` command | `member.graded`, `check.txt` |
| 7 integrate | fresh box | same snapshot + every patch via `git apply --3way`, then spec `grade.cmd` | `integrate.applied/conflict`, `integrate.graded`, `integrated.patch` |
| 8 report | local | `summary.json`, `RESULTS.md`, herdr notification, boxes destroyed (unless `--keep`) | `run.end`, `boxes.destroyed` |

Verdicts have three values, as in the E2B plugin's bench: `pass`, `fail`, and `error`
(never measured). `error` is never folded into `fail`.

## Agent task lifecycle (inside the Durable Object)

```
POST task ─► wrapper: echo $$ > pid; "$@" </dev/null > events.jsonl 2> stderr.log; echo $? > exit-code
             (output to files, so the agent outlives the request that started it)
GET task  ─► exit-code exists?  → outcome(agent, code)     succeeded | failed
             pid alive (kill -0)? → running   (opencode: settled-then-reaped, see below)
             otherwise            → lost
alarm()   ─► every 60s while running: a request to the container keeps it awake
```

`outcome()` is per agent, because each one reports failure differently:

| agent | success signal | failure signal |
|---|---|---|
| claude | final `result` event, `is_error: false` | `is_error: true` (a model failure can still report `subtype: success`) |
| codex | exit 0, `--output-last-message` file | `turn.failed` / `error` events |
| pi | last assistant `message_end` with a normal stop | `stopReason` `error`/`aborted`; **pi exits 0 even on model failure** |
| opencode | no `error` event, exit 0 | `error` event (`APIError` with message) |

**Settled-then-reaped (opencode only).** `opencode run` 1.19.x emits its final
`step_finish{reason:"stop"}` and then never exits in this container (observed under
Rosetta on Apple Silicon). If that is the last event and the process has been quiet for 8s,
the DO kills the wrapper first (otherwise it would record 137), then the agent, then
writes exit 0. It also appends a line to `stderr.log` so every reap is visible in the run's artifacts.

## State

There is no database. Each piece of state lives where it is used:

- **Durable Object KV**: `task` = `{agent, provider, model, startedAt}`, plus `endedAt`. Used to tell
  `lost` (container gone mid-task) from `none`.
- **Container files**: `/workspace/task/*`. Destroyed with the box.
- **Run directory** (`runs/<runId>/` or `$HERDR_CF_RUNS_DIR`): `spec.json`, `run.jsonl`,
  `members/<id>/{prompt.txt,events.jsonl,stderr.log,status.json,diff.patch,check.txt}`,
  `integrated.patch`, `integrate-grade.txt`, `summary.json`, `RESULTS.md`. The recorder also
  adds `herdr-observer.jsonl` (herdr's own agent and pane state every 2s) and `screen.cast`.

A swarm is a batch, not a tracked object. Box names are `<runId>-<member>`. A name over the
63-char Durable Object limit keeps its prefix and ends in an 8-char hash of the full name
(`boxNameFor`). A swarm refuses to start if two members would still share a box.
Re-running a spec never touches an earlier run's boxes.

## Credentials and egress

| credential | lives in | reaches the container as | scope |
|---|---|---|---|
| `BOX_TOKEN` | `.dev.vars` / Worker secret | never | guards every route except `/health` |
| `CLAUDE_CODE_OAUTH_TOKEN` | Worker secret | env of `claude` (and `pi` as `ANTHROPIC_OAUTH_TOKEN`) tasks only | native provider |
| `CODEX_AUTH_JSON` / `_B64` | Worker secret (raw form when deployed: secrets cap at 5.1 kB) | `/root/.codex/auth.json`, written only before a native codex task | native provider |
| `OLLAMA_API_KEY` | Worker secret | env `OLLAMA_API_KEY` for ollama tasks | ollama provider |
| `OPENROUTER_API_KEY` | Worker secret | env `OPENROUTER_API_KEY` for openrouter tasks (as `ANTHROPIC_AUTH_TOKEN` for claude) | openrouter provider |
| `CF_AIG_TOKEN` (+ `CF_ACCOUNT_ID`) | Worker secret | **never**: the Outbound entrypoint adds `cf-aig-authorization` to requests for this account's gateway; boxes get a placeholder key | cloudflare provider (the `auto` default) |
| `GEMINI_API_KEY` | Worker secret | env of native `gemini` tasks | native provider |
| `<NAME>_API_KEY` | Worker secret | env of tasks on the custom provider whose `keyEnv` names it | custom providers |

`scripts/build-dev-vars.sh` builds `.dev.vars` from logins already on the machine. It prints
**which** credentials it found and never their values.

Egress:

- `EGRESS_MODE=allowlist` (default): the container has no internet. HTTP and HTTPS are intercepted,
  and only model and auth hosts (`api.anthropic.com`, `api.openai.com`, `chatgpt.com`, `ollama.com`, `openrouter.ai`,
  `gateway.ai.cloudflare.com`, …) pass. A custom provider's host is added for that box only
  (`Outbound` props, re-registered when its task starts).
  Verified on real Cloudflare with OpenRouter (2026-12-02).
- `EGRESS_MODE=open`: direct internet. It is required for two things found in this build:
  - **ChatGPT-login Codex.** chatgpt.com answers requests re-originated by a Worker `fetch()` with a
    bot-block page.
  - **The host Ollama daemon** (`host.docker.internal`).

  API-key providers work in allowlist mode.

**Header injection (cloudflare provider):** the AI Gateway token never enters a container.
`Outbound` strips provider key headers (`authorization`, `x-api-key`, `x-goog-api-key`,
`api-key`) from requests to `gateway.ai.cloudflare.com/v1/<CF_ACCOUNT_ID>/…` and adds
`cf-aig-authorization`. Requests for any other account's gateway get a 403. In `open` mode the
Worker intercepts only the gateway host (`interceptOutboundHttps(GATEWAY_HOST, …)`), and boxes
get `NODE_EXTRA_CA_CERTS` but not `SSL_CERT_FILE`, which would replace the system CA bundle.
Other providers still pass their key as env to the agent process. Moving them to injection is
the same change per host.

## Invariants worth checking in review

1. A box's diff is always "agent's work vs. the uploaded snapshot": `upload` commits a baseline, and
   `diff` is `git diff --cached HEAD` after `git add -A`.
2. Every member starts from byte-identical input. The snapshot is packed once, and its sha256 is logged.
3. A member that switches provider never inherits another provider's default model (`resolveModel`, tested).
   `auto` is resolved by the Worker, and the swarm records the provider and model that actually ran (`member.started`).
4. A reaped agent always leaves a note in `stderr.log`. A clean exit code is never manufactured silently.
5. Nothing in `run.jsonl` contains a credential: only names, sizes, states, timings and model ids.
   The gateway token is never in a box, so it cannot leak into agent events or diffs either.
6. Every member gets its own box: names are unique or the swarm refuses to start (`boxNameFor`, tested).
7. Without `--keep`, every box a swarm created, including the integration box, is destroyed at the end.
8. Local application of a merged patch only happens with `--apply`, and only after `git apply --check`.

## Where to look

| question | file |
|---|---|
| How is an agent launched / configured for a provider? | `worker/src/index.ts` `#command`, `#gateway` (cloudflare, ollama, openrouter, custom) |
| How does the AI Gateway token reach the gateway? | `worker/src/index.ts` `Outbound`, `gatewayRequest` |
| How is success decided per agent? | `worker/src/index.ts` `#outcome`, `#settledButAlive` |
| What does the swarm do, in order? | `src/swarm.mjs` `swarm()` |
| How do remote agents appear in herdr? | `src/cli.mjs` `tail()`, `src/herdr.mjs` `reportAgent` |
| Which model does a member get? | `src/swarm.mjs` `resolveModel`, [docs/models.md](docs/models.md) |
| How was the video made? | `demo/record.sh`, [docs/dry-run.md](docs/dry-run.md) |
