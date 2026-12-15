// cf-box: drive Cloudflare Sandboxes from a terminal or from herdr.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { client, TERMINAL } from "./client.mjs";
import { formatEvent, parseLines } from "./events.mjs";
import * as herdr from "./herdr.mjs";
import { packWorktree } from "./pack.mjs";
import { plan, swarm } from "./swarm.mjs";

const HELP = `cf-box — coding agents in Cloudflare Sandboxes, driven from herdr

Single box
  cf-box health                         check the control Worker
  cf-box up <box> [--dir D]             upload a snapshot of worktree D (default .)
  cf-box run <box> --agent A --prompt P [--provider auto|cloudflare|native|ollama|openrouter] [--model M] [--dir D] [--follow]
                                        upload (if --dir) and start agent A (claude|codex|pi|opencode|gemini|shell)
  cf-box tail <box> --agent A [--label L]
                                        follow a box's agent events; inside herdr, report its
                                        state (working/idle) to this pane so the sidebar tracks it
  cf-box status <box>                   task state as JSON
  cf-box diff <box>                     the agent's changes vs. the uploaded baseline
  cf-box pull <box> [--dir D]           git apply --check, then apply the box's diff locally
  cf-box exec <box> <cmd...>            run a command in the box's repo
  cf-box kill <box>                     destroy the container

Swarm
  cf-box swarm <spec.json> --plan        print the resolved plan (members, provider, model); boots nothing
  cf-box swarm <spec.json> [--keep] [--apply] [--no-herdr] [--verbose] [--out DIR]
                                        one task, N members, N sandboxes; grade, integrate, report

Model selection (swarm; highest wins): CF_SWARM_MODEL_<AGENT> > CF_SWARM_MODEL > member.model
  > spec.defaults.models.<agent>; provider: CF_SWARM_PROVIDER > member.provider > spec.defaults.provider > auto
  (auto = Cloudflare AI Gateway when the Worker has a gateway token, else each agent's own login;
  spec.providers.<name> = { baseUrl, keyEnv } adds a custom OpenAI/Anthropic-compatible endpoint)
  e.g. CF_SWARM_PROVIDER=ollama CF_SWARM_MODEL=kimi-k3:cloud cf-box swarm examples/swarm.ollama.json

Config: CF_BOX_URL (default http://127.0.0.1:8799), CF_BOX_TOKEN (default: worker/.dev.vars)
`;

function parse(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else flags[key] = argv[++i];
    } else pos.push(a);
  }
  return { pos, flags };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parse(rest);
  const out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return console.log(HELP);
    case "health":
      return out(await client().health());
    case "up": {
      const snap = packWorktree(resolve(flags.dir ?? "."));
      const r = await client().upload(need(pos[0], "box"), snap.archive);
      return out({ box: pos[0], files: snap.files, bytes: snap.bytes, baseline: r.stdout.split("\n")[0] });
    }
    case "run": {
      const api = client();
      const box = need(pos[0], "box");
      if (flags.dir) {
        const snap = packWorktree(resolve(flags.dir));
        await api.upload(box, snap.archive);
        console.error(`uploaded ${snap.files} files (${snap.bytes} bytes)`);
      }
      out(await api.start(box, need(flags.agent, "--agent"), need(flags.prompt, "--prompt"), {
        provider: flags.provider === true ? undefined : flags.provider,
        model: flags.model === true ? undefined : flags.model,
      }));
      if (flags.follow) return tail(box, flags.agent, flags.label ?? box);
      return;
    }
    case "tail":
      return tail(need(pos[0], "box"), flags.agent ?? "shell", flags.label ?? pos[0]);
    case "status":
      return out(await client().status(need(pos[0], "box")));
    case "diff":
      return process.stdout.write(await client().diff(need(pos[0], "box")));
    case "pull": {
      const diff = await client().diff(need(pos[0], "box"));
      if (!diff.trim()) return console.log("nothing to pull: the box has no changes");
      const file = join(tmpdir(), `cf-box-${pos[0]}.patch`);
      writeFileSync(file, diff);
      const dir = resolve(flags.dir ?? ".");
      execFileSync("git", ["-C", dir, "apply", "--check", file], { stdio: "inherit" });
      execFileSync("git", ["-C", dir, "apply", file], { stdio: "inherit" });
      return console.log(`applied ${pos[0]}'s changes to ${dir}`);
    }
    case "exec": {
      const r = await client().exec(need(pos[0], "box"), need(pos.slice(1).join(" "), "cmd"), Number(flags.timeout ?? 120_000));
      process.stdout.write(r.stdout);
      process.stderr.write(r.stderr);
      process.exitCode = r.exitCode;
      return;
    }
    case "kill":
      await client().kill(need(pos[0], "box"));
      return console.log(`destroyed ${pos[0]}`);
    case "swarm": {
      if (flags.plan) return plan(need(pos[0], "spec.json"));
      const s = await swarm(need(pos[0], "spec.json"), {
        keep: !!flags.keep,
        apply: !!flags.apply,
        noHerdr: !!flags["no-herdr"],
        verbose: !!flags.verbose,
        out: flags.out,
      });
      process.exitCode = s.verdict === "pass" ? 0 : 1; // eval mode (integrate: false) has no integration verdict
      return;
    }
    default:
      throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

function need(v, what) {
  if (v === undefined || v === true || v === "") throw new Error(`missing ${what}`);
  return v;
}

// Follow one box's agent. In a herdr pane we declare the pane hosts `agent`, so herdr's
// sidebar shows a remote Cloudflare-hosted agent as working → done like a local one.
async function tail(box, agent, label) {
  const api = client();
  const pane = herdr.inHerdr() ? process.env.HERDR_PANE_ID : null;
  const report = (state, msg) => pane && herdr.safe(() => herdr.reportAgent(pane, agent, state, msg));
  if (pane) herdr.safe(() => herdr.reportTitle(pane, `${label} (${agent} @ cloudflare)`));
  console.log(`\x1b[1m${label}\x1b[0m  ${agent} in Cloudflare Sandbox \x1b[2m${box}\x1b[0m`);
  let offset = 0;
  let reported = null;
  for (;;) {
    const st = await api.status(box).catch((e) => ({ state: "poll-error", error: e.message }));
    const ev = await api.events(box, offset).catch(() => null);
    if (ev) {
      offset = ev.next;
      for (const e of parseLines(ev.text)) {
        const line = formatEvent(agent, e);
        if (line) console.log(line);
      }
    }
    if (st.state === "running" && reported !== "working") {
      report("working", `${label} running in Cloudflare Sandbox`);
      reported = "working";
    }
    if (TERMINAL.has(st.state)) {
      const ok = st.state === "succeeded";
      report("idle", ok ? "done" : `failed: ${String(st.error ?? st.state).slice(0, 80)}`);
      const secs = st.endedAt && st.startedAt ? ` in ${((st.endedAt - st.startedAt) / 1000).toFixed(1)}s` : "";
      console.log(`\n${ok ? "\x1b[32m✓ succeeded" : "\x1b[31m✗ " + st.state}\x1b[0m${secs}`);
      if (!ok && st.error) console.log(String(st.error).slice(0, 400));
      return;
    }
    if (st.state === "none" && reported === null) {
      /* not started yet */
    }
    await sleep(1_500);
  }
}
