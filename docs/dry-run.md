# Dry run: can herdr swarm a task across Cloudflare Sandboxes?

**Answer: yes, verified locally.** In the final take, four different coding agents (Claude Code,
Codex, pi and OpenCode), each in its own Cloudflare Sandbox container, each built
one slice of a small library in parallel. herdr tracked all four as live agents. Their
patches merged with zero conflicts, and the merged tree passed **20/20 tests in 64.1s wall clock**.

![final take](assets/swarm-dry-run.gif)

| | |
|---|---|
| Date | 2026-11-25 |
| Machine | Apple Silicon Mac, Docker Desktop; containers run linux/amd64 under Rosetta |
| Control plane | `wrangler dev` 4.168.0, `@cloudflare/sandbox` 1.0.3, port 8799, `EGRESS_MODE=open` |
| herdr | 0.9.5, isolated session `cfswarm` under `HOME=/tmp/cfsw`, plugin `oss.herdr-cf-sandbox` linked |
| Agents in image | claude-code 2.1.332 · codex 0.172.0 · pi 1.6.0 · opencode 1.19.6 |
| Models | Ollama cloud through the host's signed-in daemon (`http://host.docker.internal:11434`) |
| Task | `examples/textkit`: 4 stub functions, 20 failing tests; one function per agent |
| Real Cloudflare (2026-12-02) | deployed Worker, egress `allowlist`, OpenRouter: **PASS 4/4, 20/20** (take 8); see JOURNAL §14 |
| Cloudflare AI Gateway (2026-12-08) | deployed Worker, Workers AI models through the gateway, token added by the Worker: **PASS 4/4, 20/20** (take 9); see JOURNAL §15 |
| Take 11 (2026-12-10) | same five agents with the OpenCode warm-up: **PASS 5/5, 25/25 in 40.9s**, 23 gateway requests, $0.05 |
| All five agents via AI Gateway (2026-12-09) | Claude Code, Codex, pi, OpenCode, Gemini CLI on Unified Billing: **PASS 5/5, 25/25 in 49.3s**, 23 gateway requests, $0.05 (take 10) |
| Follow-up (2026-11-27) | native logins for all agents: PASS 20/20 in 59.9s (`runs/native`); see JOURNAL §12 |

## Final take (take 5): PASS

`docs/dry-run/6-take5-final/` · video `docs/dry-run/video/take5-final.mp4`

| member | agent | model | agent time | diff | turns / tools | tokens in / out | verdict |
|---|---|---|---|---|---|---|---|
| claude-slugify | Claude Code | glm-5.3-flash:cloud | 9.8s | +7/-1 | 8 / 7 | 75,031 / 515 | **pass** |
| codex-wordcount | Codex | deepseek-v4.1-flash:cloud | 9.7s | +8/-1 | 1 / 5 | 30,857 / 2,180 | **pass** |
| pi-titlecase | pi | kimi-k3:cloud | 54.2s | +33/-1 | 15 / 16 | 9,430 / 6,096 | **pass** |
| opencode-truncate | OpenCode | kimi-k2.7-code:cloud | 38.6s | +30/-1 | 4 / 5 | 3,483 / 2,669 | **pass** ¹ |
| **integration** (fresh box, 4 patches, `node --test`) | | | | 4 files +78/-4 | | | **PASS 20/20, 0 conflicts** |

¹ OpenCode was ended by the settled-then-reaped rule after its final `stop` step. Its `stderr.log` records that.

Timeline (`run.jsonl`): snapshot packed at 0.1s → 4 boxes uploaded by 1.2s (about 1s each, warm) →
all agents started by 1.6s → claude and codex done at 11.3s → opencode at 40.1s → pi at 55.7s →
per-member grading and the integration box → `run.end` at 64.1s → 5 boxes destroyed.

**What herdr saw** (`herdr-observer.jsonl`: `herdr agent list` every 2s, independent of our logs):

```text
11:53:41Z  w1:p3 claude   working     w1:p4 codex working     w1:p5 pi working     w1:p6 opencode working
11:53:49Z  w1:p3 claude   idle        w1:p4 codex idle
11:54:18Z  w1:p6 opencode idle
11:54:32Z  w1:p5 pi       idle
```

These are remote processes in Cloudflare containers. herdr only knew about them through
`pane report-agent` from each member pane's `cf-box tail`. The sidebar dots in the video are
this data.

## Every run, in order

Each failure below became a fix. Details are in [JOURNAL.md](JOURNAL.md).

| # | run | wall | merged tests | outcome | what it taught us |
|---|---|---|---|---|---|
| 0 | plumbing (`shell` agents) | 8.7s | 10/15 | expected FAIL | the pipeline works; fixed the empty integrated patch (index vs. worktree diff) and the `ℹ pass` test-summary parsing |
| 1 | rehearsal, no herdr | 27.6s | 10/20 | 2/4 | a member that overrides its provider inherited another provider's model; `glm-5.1` was retired |
| 2 | take 1 (herdr) | 33.7s | 15/20 | 3/4 | full herdr flow works, sidebar tracks remote agents; `deepseek-v4-flash` was also retired; welcome popup on screen |
| 3 | take 2 (herdr) | aborted | - | - | `opencode run` finishes but never exits → stdin `</dev/null` + settled-then-reaped rule |
| 4 | take 3 (herdr) | 70.8s | 15/20 | 3/4 | **borrowed ChatGPT login: refresh token already used.** The user's own Codex login was broken by this (JOURNAL §10) |
| 5 | take 4 (herdr, all Ollama) | 77.2s | 15/20 | 3/4 | `ollama` is a reserved Codex provider id → renamed `ollama-cf` |
| 6 | **take 5 (herdr, all Ollama)** | **64.1s** | **20/20** | **4/4 PASS** | - |
| 7 | **take 6 (herdr, Codex on ChatGPT login + Inkling 2 Small)** | **45.7s** | **20/20** | **4/4 PASS** | the plugin's own Codex login works under herdr; video `video/take6-codex-native.mp4` |
| 8 | **take 7 (herdr, all OpenRouter, local)** | **95.9s** | **20/20** | **4/4 PASS** | OpenRouter works for all four agents; video `video/take7-openrouter-local.mp4` |
| 9 | **take 8 (herdr, all OpenRouter, real Cloudflare, egress allowlist)** | **457.9s** | **20/20** | **4/4 PASS** | first run on real Cloudflare Sandboxes; OpenCode's 430s is model reasoning (JOURNAL §14); video `video/take8-cloudflare-openrouter.mp4` |
| 10 | **take 9 (herdr, Cloudflare AI Gateway → Workers AI, real Cloudflare, egress allowlist)** | **417.4s** | **20/20** | **4/4 PASS** | the default provider; the gateway token never entered a box; no provider keys or credits; OpenCode again slowest (389s); video `video/take9-cloudflare-workers-ai.mp4`, run `10-take9-cloudflare-aig/` |
| 11 | **take 10 (herdr, all five agents through Cloudflare AI Gateway, real Cloudflare, egress allowlist)** | **49.3s** | **25/25** | **5/5 PASS** | Anthropic, OpenAI and Google models on Unified Billing; gateway log: 23 requests, all ok, $0.0519; video `video/take10-cloudflare-aig-5-agents.mp4`, run `11-take10-cloudflare-aig-5-agents/` |
| 12 | **take 11 (herdr, same five agents, OpenCode warm-up)** | **40.9s** | **25/25** | **5/5 PASS** | OpenCode 19.2s after the warm-up (JOURNAL, "OpenCode first-run stall"); gateway log: 23 requests, all ok, $0.0536; video `video/take11-cloudflare-aig-warmup.mp4`, run `12-take11-cloudflare-aig-warmup/` |

Codex on a native ChatGPT login passed in take 1 (22.5s). Claude Code, pi and OpenCode each
passed on Ollama cloud models in every take where their model was live.

## What's recorded for every run

```text
<run>/
  spec.json                 the spec as resolved
  run.jsonl                 timestamped event log (t = seconds since start)
  members/<id>/prompt.txt   exact prompt the agent got
  members/<id>/events.jsonl the agent's raw JSON event stream
  members/<id>/stderr.log   agent stderr (+ reap notes)
  members/<id>/status.json  final state, exit code, result or error, start/end ms
  members/<id>/diff.patch   the agent's changes vs. the uploaded snapshot
  members/<id>/check.txt    the member's own check, run in its own box
  integrated.patch          all patches merged in the integration box
  integrate-grade.txt       full test output on the merged tree
  summary.json              machine-readable everything (for evals / jq)
  RESULTS.md                human summary
  herdr-observer.jsonl      herdr's own agent/pane state every 2s     (recorded runs)
  screen.cast               the asciinema recording of herdr          (recorded runs)
```

Videos are in `docs/dry-run/video/` as `.mp4`, `.gif` and `.cast`; play a cast with
`asciinema play take5-final.cast`. The driver's own logs (`record-*.log`) are there too.

## Reproduce

```bash
npm run dev                                         # control Worker on :8799 (Docker)
scripts/check-ollama-models.sh                      # models still live?
CF_SWARM_PROVIDER=ollama demo/record.sh             # take 5, unattended, with video
# or without herdr or video:
CF_SWARM_PROVIDER=ollama cf-box swarm examples/swarm.mixed.json --no-herdr
```

## Honest limits of this dry run

- **Takes 0-7 ran locally** under `wrangler dev` with Docker. Take 8 (2026-12-02) ran on real
  Cloudflare Sandboxes with egress `allowlist`, all agents on OpenRouter. Native logins (Claude
  token, ChatGPT login) have not yet run on real Cloudflare. ChatGPT is expected to need `EGRESS_MODE=open`.
- **x86 under Rosetta.** Agent timings include emulation overhead. The OpenCode exit hang may be
  emulation-specific.
- **A tiny, perfectly separable task.** Four functions in four files with no shared code: the
  happy path for patch merging. Overlapping edits would go through `git apply --3way`. Conflicts
  are detected and reported, but there is no automatic resolution.
- **Costs are agent-reported** and meaningless for Ollama Cloud: Claude Code prices tokens at
  Anthropic list prices, and pi reports $0.
- **The swarm is static.** The spec assigns the slices. There is no lead agent decomposing the
  task or re-assigning failed slices yet. That's the obvious next step: herdr-core can spawn agents,
  and `cf-box` could be a tool a lead agent calls.
