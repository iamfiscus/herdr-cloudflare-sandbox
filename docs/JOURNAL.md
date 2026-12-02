# Build journal

A running log of how herdr-cf-sandbox was built, written as the work happened.
Times are local (2026-11-25). Newest entries at the bottom.

## 1. Goal

Answer one question with a working artifact: **can herdr drive a swarm of coding
agents (Claude Code, Codex, pi) that each run inside their own Cloudflare Sandbox,
on one shared task?** Build it as an open-source herdr plugin, then do a recorded
dry run (logs + data + video).

Constraints chosen up front (asked of the user):

| Decision | Choice | Why |
|---|---|---|
| Where sandboxes run for the dry run | Local `wrangler dev` (Docker) | Real Sandbox SDK and real container image, no cloud bill, no deploy to a shared account. The same Worker deploys unchanged with `npm run deploy`. |
| Agent credentials | Borrow local logins | Same approach as the E2B plugin: a `claude setup-token` token for Claude (and pi, which reads it as `ANTHROPIC_OAUTH_TOKEN`), the ChatGPT session in `~/.codex/auth.json` for Codex. |

## 2. Prior art read before writing code

- **e2b-dev/herdr-e2b-sandbox** (the user's reference). Three layers: herdr manifest →
  bash control plane → Node data plane (only place the vendor SDK is called). Its
  `fleet` flow = one worktree + one box per roster template, task delivered per
  member, never barriered; `bench` grades each member with one held-out command;
  three-valued verdicts (pass / fail / error). We keep that shape.
- **vercel-labs/herdr-vercel-sandbox-plugin**: changes come back as a Git patch,
  checked with `git apply --check` before landing locally.
- **cloudflare/sandbox-sdk `examples/coding-agents`**: a Durable Object per sandbox,
  agent runs in the background with output redirected to files (so it survives the
  request that started it), an `Outbound` WorkerEntrypoint as egress policy, and a
  per-agent `outcome()` parser. Our Worker is adapted from this runner.

Key SDK fact discovered: `@cloudflare/sandbox` **1.0** is thin. Your own Durable
Object starts the container via `this.ctx.container` (`start`, `exec`, `exec({pty})`,
`interceptOutboundHttps`), and the package only adds `Files`/`S3Mount`/`DirectoryBackup`.
The 0.x `getSandbox()` API is gone.

Key herdr fact discovered: `herdr pane report-agent <pane> --source ID --agent LABEL
--state idle|working|blocked|unknown` lets *any* process declare that a pane hosts an
agent. That is how a **remote** agent in a Cloudflare container shows up in herdr's
sidebar with a live working/done state, even though the pane only runs our tail client.

## 3. Architecture decision

```
herdr  ── manifest actions/events ──►  bin/cf-box (Node CLI, zero deps)
                                         │  HTTP + bearer token
                                         ▼
                              Worker (wrangler dev / deployed)
                                         │  Durable Object per sandbox name
                                         ▼
                              Container: claude + codex + pi + git
```

One image carries all three agents so any sandbox can host any member of a swarm.
See [ARCHITECTURE.md](../ARCHITECTURE.md) for the full flow.

## 4. Log

- Scaffolded repo, installed `@cloudflare/sandbox@1.0.3`, `wrangler@4.168.0`.
- Wrote `worker/src/index.ts` (routes: upload, task, events, stderr, diff, apply, exec, delete)
  and `worker/Dockerfile` (node:26 + claude-code 2.1.332 + codex 0.172.0 + pi 1.6.0).
  Typecheck clean on first pass.
- Started `wrangler dev` in the background to build the image while writing the CLI.
- `max_instances` is rejected for Durable Object-managed containers (`scheduling_policy: durable_object`); removed it. Concurrency is bounded by the CLI instead (`--max-parallel`).
- Wrote the `cf-box` CLI (zero runtime deps): `src/{cli,client,config,pack,events,herdr,recorder,swarm}.mjs`.
- Built `examples/textkit`, a demo repo with four independent stub functions (slugify,
  wordCount, titleCase, truncate) and 20 failing tests, so a swarm can split the work
  one function per agent and the patches merge without conflicts.

## 5. Plumbing check (scripted `shell` agent, no models)

`examples/swarm.shell.json`: three "agents" are bash scripts, and one is deliberately
left unimplemented, to prove that FAIL gets recorded.

| step | result |
|---|---|
| 4 local Cloudflare containers boot + snapshot upload | ~8s cold, ~1s warm |
| 3 members run in parallel | 3.1s each |
| per-member grading | pass, pass, **fail** (the expected one) |
| integration box: 2 patches applied | 0 conflicts |
| merged `node --test` | 10 pass, 5 fail (the unimplemented function) |

Bugs found and fixed here:
1. **Empty integrated patch.** `git apply --3way` stages its result, so `git diff` after
   `git add --intent-to-add` showed nothing. Diff is now `git add -A && git diff --cached HEAD`.
2. **Test summary not parsed.** Node 26's default reporter prints `ℹ pass N`, not tap's `# pass N`.

## 6. First real agent (Codex) and what broke

| attempt | symptom | root cause | fix |
|---|---|---|---|
| 1 | task `lost` instantly; 401 "Missing bearer" | (a) `exec().pid` is a **host-side** pid (8647); the real process was pid 58, so `kill -0` said dead. (b) `secrets.required` in wrangler.jsonc makes wrangler load **only** declared names from `.dev.vars`, so `CODEX_AUTH_JSON_B64` was silently dropped | wrapper writes its own `$$`; removed the `secrets` block (the Worker enforces `BOX_TOKEN` itself) |
| 2 | "workspace routing discovery failed"; chatgpt.com returns its HTML "Unable to load site" 403 | the allowlist egress proxy re-sends requests from the Worker's `fetch()`. ChatGPT's edge blocks that origin. Not our allowlist. | `EGRESS_MODE=open` for runs that use a ChatGPT login (documented trade-off) |
| 3 | ✓ read → edit → `node --test` → succeeded in **16.3s** | | |

Also: an unrelated local app polls `localhost:8787/api/session/...`, so the dev Worker
moved to **port 8799**. And `wrangler dev` launched with `( … &)` from a short-lived shell
died with that shell, so it now always runs as a managed background task.

## 7. Scope added mid-build (user request)

- **OpenCode** as a fourth agent (`opencode run --format json --auto -m provider/model`).
- **Ollama cloud models** for all four agents, following docs.ollama.com/integrations:
  - claude: `ANTHROPIC_BASE_URL=<ollama>`, `ANTHROPIC_AUTH_TOKEN=<key>`, `ANTHROPIC_API_KEY=""`, `--model`
  - codex: custom `model_providers.ollama` (`base_url=<ollama>/v1`, `wire_api="responses"`)
  - pi: `~/.pi/agent/models.json` provider `ollama` (`api: openai-completions`, `apiKey: "$OLLAMA_API_KEY"`)
  - opencode: `opencode.json` provider via `@ai-sdk/openai-compatible`, `apiKey: "{env:OLLAMA_API_KEY}"`
- Model selection by spec and **env vars for evals**: `CF_SWARM_PROVIDER`, `CF_SWARM_MODEL`,
  `CF_SWARM_MODEL_<AGENT>` (see [models.md](models.md)).

The clipboard (`pbpaste`) held an OpenAI-style `sk-…` key, not a `claude setup-token`
token. It was not used as a Claude credential and the file was deleted. Claude Code
and pi therefore run on **Ollama cloud** in the dry run. The native Claude path is
wired but untested.

Probe from inside a sandbox to the host's signed-in Ollama daemon
(`scripts/probe-ollama.mjs`, via `http://host.docker.internal:11434`):

| surface | used by | status |
|---|---|---|
| `/v1/chat/completions` | pi, opencode | 200, ~1.3s |
| `/v1/responses` | codex | 200, ~1.4s |
| `/v1/messages` (Anthropic) | claude | 200, ~0.5s |

npm 11 in `node:26` warns that it skipped `opencode-ai`'s postinstall, but all four CLIs
still report versions in the container (`claude 2.1.332`, `codex 0.172.0`, `pi 1.6.0`,
`opencode 1.19.6`).

## 8. Rehearsal: mixed providers, no herdr (`runs/rehearsal/`)

27.6s wall clock. claude/glm-5.3-flash **pass** (16.7s), pi/kimi-k3 **pass** (16.6s);
integration merged both patches, 10/20 tests passing. Two members failed for reasons
the run recorded precisely:

- codex: `The 'deepseek-v4-flash:cloud' model is not supported when using Codex with a
  ChatGPT account.` **Bug:** a member that overrides its provider (`native`) still
  inherited the spec's Ollama default model. Fixed: `defaults.models` now apply only to
  `defaults.provider`.
- opencode: `glm-5.1 was retired on September 25, 2026. Try glm-5.3-flash:cloud.` The
  model was swapped to `deepseek-v4-flash:cloud`.
- Box names were cut at 40 chars (`…-claude-slugif`); the limit is now 63, the DO name limit.

Note: Claude Code reports `total_cost_usd` at Anthropic list prices even when the
backend is Ollama. That number is the agent's estimate, not what Ollama bills.

## 9. Recording the dry run

**VHS produced nothing.** `vhs` exited 0 and wrote no GIF and no screenshots, both inside
and outside the tool sandbox (its headless Chrome never rendered frames). Unquoted paths
in a tape also fail the parser. Switched to:

- `asciinema rec --headless --window-size 200x52 -c "herdr --session cfswarm"`: records the
  real terminal, needs no browser.
- **Drive herdr from outside** through its CLI on the same session socket:
  `herdr --session cfswarm pane run …` and `herdr --session cfswarm plugin action invoke swarm …`.
  The plugin action runs exactly as a keybinding would invoke it.
- `agg` renders .cast to .gif, then `ffmpeg` produces .mp4.

**Privacy.** herdr's sidebar lists herdr-core's saved machines, which are global and belong
to the user. The demo runs herdr under a throwaway `HOME=/tmp/cfsw`. It is short because herdr's
session socket lives under `$HOME` and macOS caps socket paths at **103 bytes**; a longer
HOME fails with "socket path … too long". `HERDR_HOME` does **not** relocate the config.
The first-run welcome popup is suppressed with a top-level `onboarding = false` in that
home's `config.toml`.

**Take 1** (`runs/dryrun/textkit-mixed-261125111810`, video `demo/out/swarm-20261125-061802.*`).
The full flow worked in herdr. The orchestrator ran on the left with one pane per remote agent
on the right, and herdr's **agents sidebar listed all four Cloudflare-hosted agents with
live state dots**, fed by `pane report-agent`. 3/4 members passed, the merged tree
had 15/20 tests passing, and there were 0 conflicts. opencode failed: `deepseek-v4-flash` had **also** been retired, although the
local daemon still listed the tag. Added `scripts/check-ollama-models.sh`, which asks the
endpoint instead of `ollama list`. The welcome popup covered the screen in this take.

**Take 2 (aborted).** opencode on `kimi-k2.7-code:cloud` finished its work in ~37s, with a
`step_finish{reason:"stop"}` event and the file edited, but `opencode run` **never exited**:
one thread asleep, and its log ends at the last stream. Two fixes:
1. Agent stdin is now `</dev/null` for every agent. That was not sufficient on its own.
2. A **settled-then-reaped** rule for opencode only. If the final event is a `stop` step and the
   process has stayed quiet for 8s, the Durable Object kills the wrapper first, then the agent, and records
   exit 0, with a note appended to `stderr.log`. The first version killed the agent first, so the
   wrapper recorded 137 over the 0. Fixed by killing the wrapper before the agent.
   After the fix: `succeeded 0 35.9s`.

The container is **x86_64 under Rosetta** on this Apple Silicon Mac (`/run/rosetta/rosetta`
appears in the agent's open fds), because Cloudflare container images are linux/amd64. The opencode
hang may be specific to emulation; it is worth re-testing on a deployed Worker.

**Take 3** (`runs/dryrun/textkit-mixed-261125114834`, video `demo/out/swarm-20261125-064826.*`).
Clean screen (no welcome popup), short on-screen commands (`cf-box …`), and opencode's reap
was logged in its `stderr.log`. claude, pi and opencode passed (opencode took 60.7s, including the 8s
settle grace). Patches merged with no conflicts; 15/20 tests. **codex failed in 6.4s:**
`Your access token could not be refreshed because your refresh token was already used.`

## 10. Incident: borrowing a ChatGPT login broke the user's local Codex

**What happened.** `build-dev-vars.sh` copied `~/.codex/auth.json` into every codex box.
ChatGPT logins rotate **single-use** refresh tokens. The first box whose access token needed
a refresh (the smoke test, the rehearsal, or take 1) consumed the refresh token **inside the
container**, and the rotated token died with the box. Every later copy, and the user's
own `~/.codex/auth.json`, now held a spent token. Confirmed locally:

```text
codex exec "reply with the single word ok"
ERROR codex_login::auth::manager: Failed to refresh token: 401 Unauthorized:
  "Your refresh token has already been used to generate a new access token. Please try signing in again."
```

`codex login status` still says "Logged in using ChatGPT" because it does not test the
token. **The user has to run `codex login` again.**

**Fix (implemented):**
1. The plugin never borrows `~/.codex`. Native codex uses a **dedicated plugin-owned
   login**, the same idea as the E2B plugin's `auth connect codex --oauth` (its ADR 0015):
   `CODEX_HOME=~/.config/herdr-cf-sandbox/codex-home codex login`. `build-dev-vars.sh` reads
   only that file.
2. **Write-back.** When a native codex task finishes, the Durable Object reads the box's
   `/root/.codex/auth.json`. If it differs from the known one (a refresh happened), it stores
   the rotated copy in a `__credentials` Durable Object instance (unreachable over HTTP).
   The next codex box starts from the newest token, so the chain survives across boxes.
3. Docs say plainly: run **one** native codex member at a time per login. Two boxes
   refreshing the same token concurrently can still race, and one will lose. Use
   `OPENAI_API_KEY` or `provider: ollama` for parallel codex members.

The E2B plugin's design already said this. "Borrowing a session" and "owning a login"
are different things, and only the second is safe for software that refreshes tokens.

**Take 4** uses `CF_SWARM_PROVIDER=ollama`, so all four agents run on Ollama cloud models
(codex on `deepseek-v4.1-flash:cloud`). It is the same spec, switched by env var, which also
exercises the eval override.

**Take 4** (`runs/dryrun/textkit-mixed-261125115121`): claude, pi and opencode passed again.
codex on Ollama failed in 3.6s: `model_providers contains reserved built-in provider IDs:
'ollama'. Built-in providers cannot be overridden.` Codex 0.172 ships its own `ollama`
provider (for `--oss`). The custom provider was renamed to `ollama-cf`. Single-box check after
the fix: codex/deepseek-v4.1-flash **succeeded in 12.9s, 5/5 tests**.

**Take 5 (final)** (`docs/dry-run/6-take5-final`): **PASS.** 4/4 members, 20/20 tests on the
merged tree, 0 conflicts, 64.1s wall clock. herdr's own `agent list` shows all four remote
agents going `working` → `idle` in the same order as the run log. See [dry-run.md](dry-run.md).

## 11. Where this leaves the question

> Can I use Cloudflare Sandboxes and herdr to swarm on a task?

Yes. The parts compose cleanly:

- **Cloudflare Sandbox** is a good per-agent box. One Durable Object + container per member
  boots in about 1s warm, survives the request that starts it, and hands back a git diff. The 1.0 SDK
  means you own the DO, which makes per-agent lifecycle rules (stdin, reaping, credential
  write-back) easy to add.
- **herdr** is a good swarm cockpit, even for agents that aren't local processes:
  `pane report-agent` puts a remote agent in the sidebar with real state, and the plugin
  action / tab / pane CLI is enough to build the whole layout from outside.
- **The hard parts were all at the edges**, and each was found by running it:
  rotating OAuth tokens, an agent that never exits, retired models still listed locally,
  a reserved provider id, wrangler's secrets filter, a host-side pid.

Next steps, in order of value:
1. Run against a **deployed** Worker with `EGRESS_MODE=allowlist` + `OLLAMA_API_KEY`. That tests
   the allowlist for real, and whether the opencode hang is Rosetta-only.
2. **Credential injection at the Outbound entrypoint**, so tokens never enter containers.
3. A **lead agent** that writes the spec (decomposition) and re-assigns failed slices. It could
   use `cf-box` as its tool, or herdr-core's agent-spawning.
4. A native-Claude take (needs a `claude setup-token` token) and a dedicated-login Codex take.

## 12. Swapping in Inkling (2026-11-27)

Same four-agent mixed spec, all on Ollama, with only OpenCode's model changed via
`CF_SWARM_MODEL_OPENCODE` (no spec edits). First, a check from inside a sandbox showed
`inkling-2-mini:latest` answers on all three API surfaces (chat/completions, responses,
anthropic messages):

| run | OpenCode model | OpenCode time | merged tests | wall |
|---|---|---|---|---|
| take 5 (baseline) | `kimi-k2.7-code:cloud` | 38.6s | 20/20 | 64.1s |
| `runs/inkling-slot` | `inkling-2-mini:latest` (local 26B, no cloud tag; runs on the host Mac via the daemon) | 396.8s | 20/20 | 406.2s |
| `runs/inkling-small-slot` | `inkling-2-small:cloud` | 29.8s | 20/20 | 39.3s |

Both runs passed with 0 conflicts. The local Mini model is about 10x slower, so the specs now use
`inkling-2-small:cloud` for OpenCode, and `swarm.model-eval.json` gains a `pi-inkling-2-small`
member. Codex logs a harmless "model metadata not found" `error` item for Ollama models it doesn't
know, and the run still succeeds.

**Codex on the plugin's own ChatGPT login** (`runs/codex-native`). The user created the
separate login; run `mkdir -p` first, because Codex won't create its home folder. The full
mixed spec then passed: Codex took 19.2s, all 4 members passed, 20/20 merged tests, 29.2s total.
The user's own `codex exec` still works afterwards. Note that `codex exec` without a TTY waits on
stdin, so scripted checks need `</dev/null`.

**Every agent on its own login** (`runs/native`, `examples/swarm.native.json`). This used a
`claude setup-token` token and the plugin's Codex login:

| member | agent | model (from its events) | time | verdict |
|---|---|---|---|---|
| claude-slugify | Claude Code | claude-sonnet-5-5 | 9.6s | pass |
| codex-wordcount | Codex | ChatGPT-account default | 15.9s | pass |
| codex-truncate | Codex | ChatGPT-account default | 22.1s | pass |
| pi-titlecase | pi | claude-sonnet-4-5 (pi's default; set `PI_MODEL` to change it) | 50.8s | pass |

All four passed, with 20/20 merged tests and 0 conflicts in 59.9s. Two Codex boxes shared one
login at the same time without a refresh conflict. The token appears nowhere in `runs/` or `docs/`.
This was the last untested credential path.

**Take 6, recorded** (`docs/dry-run/7-take6-codex-native`, `video/take6-codex-native.mp4`, 35s).
This used the current mixed spec through herdr: Codex on the plugin's ChatGPT login, plus claude/glm-5.3-flash,
pi/kimi-k3 and opencode/inkling-2-small on Ollama. The times were claude 13.2s, codex 19.6s,
opencode 29.3s and pi 35.5s. All 4 passed, with 20/20 merged tests, 0 conflicts and 45.7s total.

## 13. Bug: long box names collided (2026-11-28)

Box names were `slug(runId-memberId)` cut to 63 characters, the Durable Object name limit. On a
long case name (`blog-the-checker-is-the-product-r3-…`), members `claude-glm-5-3` and
`claude-glm-5-3-flash` both became `…-claude-glm-5-3`. They shared one container and worktree,
and the runs failed with git `index.lock` errors. The rehearsal fix in §8, which raised the
limit from 40 to 63, made this less likely without preventing it.

Fix (`src/swarm.mjs` `boxNameFor`): a name that fits is unchanged. A longer name keeps a prefix
and ends in `-<8 hex chars of sha256(full name)>`, so it is deterministic and unique in practice. As a
backstop, `swarm()` refuses to start if any two boxes (members + integrate) still match, and
`loadSpec` rejects member ids that are equal after slugging (`Foo`/`foo`, `x_y`/`x-y`), ids with no
[a-z0-9] characters, and the reserved id `integrate` (unless `integrate:false`). The clash check runs before the
run folder is created, and skips the integrate box in eval mode. There are 4 new regression tests (13 total).

## 14. OpenRouter, and the first runs on real Cloudflare (2026-12-02)

### OpenRouter as a third provider

Ollama and OpenRouter both serve Anthropic Messages, OpenAI Responses and Chat Completions on one
base URL. So the Ollama recipe became a generic **gateway** (`#gateway()` in the Worker), and
OpenRouter is a second entry: `https://openrouter.ai/api` plus `OPENROUTER_API_KEY`. Each agent's
per-provider id ends in `-cf` (`openrouter-cf`, `ollama-cf`): Codex reserves `ollama`, and the
built-in `openrouter` providers in pi and OpenCode want their own auth files. `openrouter.ai`
joined the egress allowlist. `scripts/probe-ollama.mjs` became `scripts/probe-gateway.mjs`.

Before any run, all four chosen models (`anthropic/claude-haiku-5.5`, `openai/gpt-6.1-terra`,
`z-ai/glm-5.4`, `deepseek/deepseek-v4.1-flash-1017`) answered 200 on all three endpoints.

### Deploying (`scripts/deploy.sh`, `npm run deploy`)

The deploy script uploads secrets with `wrangler deploy --secrets-file` from a temp file that
is deleted on exit. The deployed Worker gets its own `BOX_TOKEN`, separate from the local one,
saved with its URL in `~/.config/herdr-cf-sandbox/deployed.env`. Ollama points at `https://ollama.com`.
Found while deploying:

- **`instance_type` is rejected for DO-managed containers.** Wrangler reloaded on the config change
  and the reload crashed `wrangler dev` mid-recording. The size is set in code instead:
  `ctx.container.start({ instance: "standard-1" })`, which was already there.
- **Secrets cap at 5.1 kB.** Base64 of the ChatGPT `auth.json` is 5.8 kB. The deploy now sends it raw and
  minified as `CODEX_AUTH_JSON` (4.4 kB). The Worker accepts either form, and the script refuses any value over the limit.
- **The first container starts after a fresh deploy failed** with a 5xx `internal error` (3 of 4
  boxes). A retry a minute later worked. Box uploads now retry 5xx with backoff (2s, 4s, 8s), never
  4xx, and log `member.upload_retry`. Upload rebuilds the repo from scratch, so it is safe to repeat.

### Results

| run | where | egress | merged tests | wall | notes |
|---|---|---|---|---|---|
| `runs/openrouter-local` | `wrangler dev` (Docker) | open | 20/20 | 99.7s | first OpenRouter run |
| take 7 (`8-take7-openrouter-local`, video) | `wrangler dev` (Docker) | open | 20/20 | 95.9s | recorded in herdr |
| plumbing (`shell` agents) | **Cloudflare** | allowlist | 10/20 (expected) | 29.9s | first try hit the deploy-time 5xx; cold starts 13-22s |
| OpenRouter, unrecorded | **Cloudflare** | allowlist | 15/20 | 266.3s | pi stopped at its token limit (below) |
| **take 8 (`9-take8-cloudflare-openrouter`, video)** | **Cloudflare** | **allowlist** | **20/20** | 457.9s | **4/4 pass on real Cloudflare Sandboxes** |

Take 8 per member: claude/haiku-5.5 22.3s, codex/gpt-6.1-terra 19.2s (after a 19.8s cold start),
pi/glm-5.4 38.3s, opencode/deepseek-v4.1-flash 429.5s. OpenRouter cost for all of §14: $0.65.

### Bugs found by these runs

- **pi hit its output limit but was reported as succeeded.** On Cloudflare, GLM 5.4 reasoned past pi's default
  `maxTokens` (16,384 for custom models) and stopped with `stopReason: "length"` without writing a
  line. The run showed `succeeded` and only the member's check caught it. Two fixes:
  - the generated `models.json` sets `maxTokens: 65536`;
  - `#outcome` treats `length` as `failed` ("output token limit reached before the task finished").
- **Comparison specs always reported `verdict: error`.** With `integrate: false` the overall verdict
  came only from the skipped merge step. `overallVerdict()` now decides it from the members: pass if all
  pass, error if any was never measured, otherwise fail. RESULTS.md shows a "Comparison result" in this
  mode. The 2026-11-28 model-eval run in `runs/dryrun` was affected.
- **`demo/record.sh <spec>` recorded the default spec.** The script printed the plan for the spec it
  was given, but the herdr `swarm` action always loaded `.herdr-swarm.json`. The action now honors
  `HERDR_CF_SWARM_SPEC`, which the recording script sets.

### OpenCode's long pauses are model reasoning, not a hang

OpenCode was the slowest member in every OpenRouter run: 80s and 89s locally, 260s and 430s on Cloudflare.
Its event stream had one long gap per run, 48-384s. Three findings:

- Short calls to the same model return in about 1s, so the gaps aren't network or allowlist latency.
  The gaps showed up locally with egress `open` too.
- In a 3-model OpenCode comparison on Cloudflare (`unrecorded-cloud-runs/oc-or-*`), the slow model changed:
  deepseek took 38s, minimax 226s and glm 297s. The slow steps carried 3,600-5,600 **reasoning** tokens.
  OpenCode's JSON events don't stream reasoning, so a model thinking for minutes looks like a stall.
- One gap doesn't fit: 384s before a 57-token reply with no reasoning. That's probably queueing at OpenRouter.

No plugin change was made for this. Options to look at later: a lower reasoning effort for OpenCode, or
OpenRouter provider sorting.

### Keeping the public repo clean

The deployed Worker's address names the account's workers.dev subdomain. It was replaced with
`subdomain` in all text artifacts, and take 8's gif and mp4 were re-rendered from the cleaned
`.cast` with the same `agg` and `ffmpeg` settings `demo/record.sh` uses.
