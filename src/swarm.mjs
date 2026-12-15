// cf-box swarm <spec.json>
//
// One task, N members, N Cloudflare Sandboxes. Flow (each step is logged to run.jsonl):
//   1. pack     snapshot the worktree once (tar.gz) — every member starts from the same bytes
//   2. boot     per member, concurrently: upload snapshot → start agent with its slice of the task
//   3. watch    herdr panes tail each member and report its state to herdr's sidebar;
//               the orchestrator polls status until every member is terminal (or times out)
//   4. collect  per member: events.jsonl, stderr.log, status.json, diff.patch
//   5. grade    per member: its own `check` command, inside its own box (pass / fail / error)
//   6. integrate a fresh box gets the same snapshot + every member patch, in order, then
//               the swarm-wide `grade` command runs there. That verdict answers
//               "did the swarm finish the task?"
//   7. report   summary.json + RESULTS.md, herdr notification, boxes torn down (unless --keep)
//
// Verdicts are three-valued, as in the E2B plugin's bench: pass, fail, error. "error"
// (never measured) is never folded into "fail".

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

import { client, TERMINAL } from "./client.mjs";
import { cfBoxCommand } from "./config.mjs";
import { formatEvent, parseLines, summarizeUsage } from "./events.mjs";
import * as herdr from "./herdr.mjs";
import { packWorktree } from "./pack.mjs";
import { recorder } from "./recorder.mjs";

const POLL_MS = 3_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (s, max = 40) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");

// Durable Object names are capped at 63 chars. Plain truncation made distinct members
// collide (`…-claude-glm-5-3` vs `…-claude-glm-5-3-flash`) and share one container. So when
// a name is too long, keep a prefix and end it with a hash of the full name.
export const BOX_NAME_MAX = 63;
export function boxNameFor(runId, suffix) {
  const full = slug(`${runId}-${suffix}`, Infinity);
  if (full.length <= BOX_NAME_MAX) return full;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
  return `${full.slice(0, BOX_NAME_MAX - hash.length - 1).replace(/-+$/, "")}-${hash}`;
}

export function loadSpec(specPath) {
  const spec = JSON.parse(readFileSync(specPath, "utf8"));
  const base = dirname(resolve(specPath));
  if (!spec.name || !spec.task || !Array.isArray(spec.members) || spec.members.length === 0) {
    throw new Error("spec needs name, task and a non-empty members[]");
  }
  for (const m of spec.members) {
    if (!m.id || !m.agent || !m.prompt) throw new Error(`member ${JSON.stringify(m)} needs id, agent, prompt`);
  }
  // Compare slugged ids: "Foo" and "foo" (or "x_y" and "x-y") would land in the same box.
  const ids = spec.members.map((m) => slug(m.id, Infinity));
  const dup = ids.findIndex((id, i) => ids.indexOf(id) !== i);
  if (dup >= 0) throw new Error(`member id "${spec.members[dup].id}" duplicates another id (ids are compared lowercased, with non [a-z0-9-] characters as "-")`);
  const bad = spec.members.find((m) => !slug(m.id, Infinity));
  if (bad) throw new Error(`member id ${JSON.stringify(bad.id)} has no [a-z0-9] characters`);
  for (const [name, def] of Object.entries(spec.providers ?? {})) {
    if (BUILTIN_PROVIDERS.includes(name) || name === "custom") throw new Error(`spec.providers.${name}: "${name}" is a built-in provider name`);
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error(`spec.providers.${name}: names must match [a-z][a-z0-9-]{0,31}`);
    if (!def?.baseUrl) throw new Error(`spec.providers.${name} needs a baseUrl`);
    if (def.keyEnv !== undefined && !/^[A-Z][A-Z0-9_]*_API_KEY$/.test(def.keyEnv)) throw new Error(`spec.providers.${name}.keyEnv must look like MYCO_API_KEY`);
  }
  if (spec.integrate !== false && ids.includes("integrate")) throw new Error(`member id "integrate" is reserved for the integrate box`);
  spec.dir = spec.dir ? (isAbsolute(spec.dir) ? spec.dir : join(base, spec.dir)) : process.cwd();
  return spec;
}

// Provider/model resolution. Env vars win so one spec can be re-run as an eval across
// models without editing it:  CF_SWARM_PROVIDER, CF_SWARM_MODEL, CF_SWARM_MODEL_<AGENT>.
// Provider "auto" (the default) lets the Worker pick: Cloudflare AI Gateway when it has a
// gateway token, else the agent's own login. Any other name not built in must be defined
// under spec.providers (a custom OpenAI/Anthropic-compatible endpoint).
export const BUILTIN_PROVIDERS = ["auto", "native", "cloudflare", "ollama", "openrouter"];
export function resolveModel(spec, m, env = process.env) {
  const d = spec.defaults ?? {};
  const provider = env.CF_SWARM_PROVIDER ?? m.provider ?? d.provider ?? "auto";
  // spec.defaults.models belong to spec.defaults.provider: a member that overrides its
  // provider must not inherit them (found in the rehearsal: codex on a ChatGPT login was
  // handed an Ollama model and refused it).
  const inherited = provider === (d.provider ?? "auto") ? d.models?.[m.agent] : undefined;
  const model = env[`CF_SWARM_MODEL_${m.agent.toUpperCase()}`] ?? env.CF_SWARM_MODEL ?? m.model ?? inherited ?? undefined;
  const def = spec.providers?.[provider];
  if (def) return { provider, model, custom: { name: provider, baseUrl: def.baseUrl, keyEnv: def.keyEnv } };
  if (!BUILTIN_PROVIDERS.includes(provider)) {
    throw new Error(`member ${m.id}: unknown provider "${provider}" (built in: ${BUILTIN_PROVIDERS.join(", ")}; or define it under spec.providers)`);
  }
  return { provider, model };
}

// The run's verdict. With integration it is the merged tree's grade. In comparison mode
// (integrate: false) there is no merged tree, so: pass if every member passed, error if
// any member was never measured, otherwise fail. (It used to stay "error" in that mode.)
export function overallVerdict(spec, members, integration) {
  if (spec.integrate !== false) return integration.verdict;
  if (members.some((m) => m.verdict === "error")) return "error";
  return members.every((m) => m.verdict === "pass") ? "pass" : "fail";
}

export function memberPrompt(spec, m) {
  // The deterministic "shell" agent takes its prompt as a bash script, verbatim.
  if (m.agent === "shell") return m.prompt;
  const others = spec.members.filter((o) => o.id !== m.id).map((o) => `${o.id} (${o.agent})`).join(", ");
  return [
    spec.task.trim(),
    "",
    `You are "${m.id}", one member of a ${spec.members.length}-agent swarm working in separate sandboxes on the same snapshot of this repository. The other members are: ${others || "none"}. Their work will be merged with yours as git patches, so stay inside your part to avoid conflicts.`,
    "",
    "YOUR PART:",
    m.prompt.trim(),
    "",
    ...(spec.rules ?? []).map((r) => `- ${r}`),
    ...(m.check ? [`- Verify your part with: ${m.check}`] : []),
    "- Do not commit. Leave your changes in the working tree.",
    "- When finished, reply with a short summary of what you changed.",
  ].join("\n");
}

// `cf-box swarm <spec> --plan`: print who runs what, where, with which model. Boots nothing.
export function plan(specPath) {
  const spec = loadSpec(specPath);
  const rows = spec.members.map((m) => {
    const r = m.agent === "shell" ? { provider: "native" } : resolveModel(spec, m);
    return { member: m.id, agent: m.agent, provider: r.provider, model: r.model ?? "(agent default)", check: m.check ?? "-" };
  });
  const w = (k) => Math.max(k.length, ...rows.map((r) => String(r[k]).length));
  const cols = ["member", "agent", "provider", "model", "check"];
  const line = (r) => cols.map((c) => String(r[c]).padEnd(w(c))).join("  ");
  console.log(`swarm "${spec.name}" · ${spec.members.length} members · one Cloudflare Sandbox each · repo ${spec.dir}`);
  console.log(line(Object.fromEntries(cols.map((c) => [c, c.toUpperCase()]))));
  for (const r of rows) console.log(line(r));
  if (rows.some((r) => r.provider === "auto")) console.log("auto: Cloudflare AI Gateway if the Worker has a gateway token (see cf-box health), else the agent's own login");
  console.log(spec.integrate === false
    ? "then: grade each member independently (eval mode, no merge)"
    : `then: merge all patches in a clean sandbox and run \`${spec.grade?.cmd ?? "(no grade)"}\``);
  return rows;
}

export async function swarm(specPath, opts = {}) {
  const spec = loadSpec(specPath);
  const api = client();
  const runId = `${slug(spec.name)}-${new Date().toISOString().replace(/[-:T]/g, "").slice(2, 14)}`;
  const boxName = (m) => boxNameFor(runId, m.id);
  const integrateBox = boxNameFor(runId, "integrate");
  // Two members in one box share a worktree and corrupt each other's runs (git index.lock
  // errors were the symptom). Refuse to start rather than run in a shared box. Checked before
  // the recorder creates the run folder, so a refused run leaves nothing behind.
  const boxes = [...spec.members.map(boxName), ...(spec.integrate === false ? [] : [integrateBox])];
  const clash = boxes.find((b, i) => boxes.indexOf(b) !== i);
  if (clash) throw new Error(`two boxes map to the same sandbox name "${clash}"; rename the member ids so they differ after slugging`);
  const outDir = resolve(opts.out ?? api.config.runsDir, runId);
  const rec = recorder(outDir);
  const useHerdr = !opts.noHerdr && herdr.inHerdr();
  const timeoutMs = spec.timeoutMs ?? 20 * 60_000;

  rec.write("spec.json", spec);
  rec.event("run.start", {
    runId,
    worker: api.config.url,
    members: spec.members.map((m) => `${m.id}:${m.agent}`),
    herdr: useHerdr,
  });

  const health = await api.health().catch((e) => ({ ok: false, error: String(e) }));
  rec.event("worker.health", health);
  if (!health.ok) throw new Error(`control Worker at ${api.config.url} is not healthy`);

  // 1. pack ------------------------------------------------------------------------
  const snap = packWorktree(spec.dir);
  rec.event("snapshot.packed", { dir: relative(process.cwd(), spec.dir) || ".", files: snap.files, bytes: snap.bytes, sha256: snap.sha256.slice(0, 16), head: snap.head, dirty: snap.dirty });

  // herdr layout: orchestrator stays in the calling pane; members stack to its right.
  const panes = {};
  if (useHerdr) {
    let anchor = process.env.HERDR_PANE_ID;
    spec.members.forEach((m, i) => {
      const res = herdr.safe(() =>
        i === 0 ? herdr.split(anchor, "right", process.cwd(), 0.5) : herdr.split(anchor, "down", process.cwd()));
      const pane = res?.result?.pane?.pane_id;
      if (pane) {
        panes[m.id] = pane;
        anchor = pane;
        herdr.safe(() => herdr.rename(pane, `${m.id} · cf`));
      }
    });
    rec.event("herdr.layout", { panes });
  }

  // 2. boot (concurrently) ---------------------------------------------------------
  const members = Object.fromEntries(
    spec.members.map((m) => [m.id, { ...m, ...(m.agent === "shell" ? { provider: "native" } : resolveModel(spec, m)), box: boxName(m), state: "booting", t: {} }]),
  );
  await Promise.all(
    Object.values(members).map(async (m) => {
      try {
        m.t.uploadStart = Date.now();
        const up = await api.upload(m.box, snap.archive, {
          onRetry: (r) => rec.event("member.upload_retry", { member: m.id, ...r, error: r.error.slice(0, 200) }),
        });
        m.t.uploaded = Date.now();
        rec.event("member.uploaded", { member: m.id, box: m.box, ms: m.t.uploaded - m.t.uploadStart, baseline: up.stdout.split("\n")[0].slice(0, 12) });
        const prompt = memberPrompt(spec, m);
        rec.write(`members/${m.id}/prompt.txt`, prompt);
        const started = await api.start(m.box, m.agent, prompt, { provider: m.custom ? "custom" : m.provider, model: m.model, custom: m.custom });
        // The Worker resolves "auto" and fills in its default model; record what actually ran.
        if (!m.custom && started?.provider) m.provider = started.provider;
        if (started?.model) m.model = started.model;
        m.t.started = Date.now();
        m.state = "running";
        rec.event("member.started", { member: m.id, agent: m.agent, provider: m.provider, model: m.model ?? "(agent default)" });
        if (panes[m.id]) {
          herdr.safe(() =>
            herdr.run(panes[m.id], `${cfBoxCommand()} tail ${m.box} --agent ${m.agent} --label ${m.id}`));
        }
      } catch (err) {
        m.state = "error";
        m.error = err.message;
        rec.event("member.boot_failed", { member: m.id, error: err.message });
      }
    }),
  );

  // 3. watch -----------------------------------------------------------------------
  const offsets = Object.fromEntries(Object.keys(members).map((id) => [id, 0]));
  const deadline = Date.now() + timeoutMs;
  while (Object.values(members).some((m) => m.state === "running")) {
    await sleep(POLL_MS);
    await Promise.all(
      Object.values(members)
        .filter((m) => m.state === "running")
        .map(async (m) => {
          // Mirror the member's progress in the orchestrator log when there are no panes.
          if (!useHerdr || opts.verbose) {
            const ev = await api.events(m.box, offsets[m.id]).catch(() => null);
            if (ev) {
              offsets[m.id] = ev.next;
              for (const e of parseLines(ev.text)) {
                const line = formatEvent(m.agent, e);
                if (line) for (const l of line.split("\n")) console.log(`         [${m.id}] ${l}`);
              }
            }
          }
          const st = await api.status(m.box).catch((e) => ({ state: "poll-error", error: e.message }));
          if (TERMINAL.has(st.state)) {
            m.state = st.state;
            m.status = st;
            m.t.ended = Date.now();
            rec.event("member.finished", {
              member: m.id,
              state: st.state,
              exitCode: st.exitCode,
              secs: +((m.t.ended - m.t.started) / 1000).toFixed(1),
              ...(st.state === "failed" ? { error: String(st.error).slice(0, 300) } : {}),
            });
          } else if (Date.now() > deadline) {
            m.state = "timeout";
            m.t.ended = Date.now();
            rec.event("member.timeout", { member: m.id, afterMs: timeoutMs });
          }
        }),
    );
  }

  // 4 + 5. collect and grade each member --------------------------------------------
  for (const m of Object.values(members)) {
    if (m.state === "error") {
      m.verdict = "error";
      continue;
    }
    try {
      const ev = await api.events(m.box, 0);
      rec.write(`members/${m.id}/events.jsonl`, ev.text);
      m.usage = summarizeUsage(m.agent, parseLines(ev.text));
      rec.write(`members/${m.id}/stderr.log`, await api.stderr(m.box));
      rec.write(`members/${m.id}/status.json`, m.status ?? { state: m.state });
      const diff = await api.diff(m.box);
      m.patch = diff;
      rec.write(`members/${m.id}/diff.patch`, diff);
      m.diffstat = diffstat(diff);
      rec.event("member.collected", { member: m.id, ...m.diffstat, ...m.usage });
      if (m.check) {
        const r = await api.exec(m.box, m.check, 300_000);
        m.verdict = r.exitCode === 0 ? "pass" : "fail";
        rec.write(`members/${m.id}/check.txt`, `$ ${m.check}\nexit ${r.exitCode}\n\n${r.stdout}\n${r.stderr}`);
        rec.event("member.graded", { member: m.id, check: m.check, verdict: m.verdict, exitCode: r.exitCode });
      } else {
        m.verdict = m.state === "succeeded" ? "pass" : "fail";
      }
    } catch (err) {
      m.verdict = "error";
      rec.event("member.collect_failed", { member: m.id, error: err.message });
    }
  }

  // 6. integrate ---------------------------------------------------------------------
  let integration = { verdict: spec.integrate === false ? "skipped" : "error", applied: [], conflicts: [] };
  if (spec.integrate !== false) {
    try {
      await api.upload(integrateBox, snap.archive, {
        onRetry: (r) => rec.event("integrate.upload_retry", { ...r, error: r.error.slice(0, 200) }),
      });
      rec.event("integrate.uploaded", { box: integrateBox });
      for (const m of Object.values(members)) {
        if (!m.patch?.trim()) continue;
        const r = await api.apply(integrateBox, m.patch);
        (r.ok ? integration.applied : integration.conflicts).push(m.id);
        rec.event(r.ok ? "integrate.applied" : "integrate.conflict", { member: m.id, ...(r.ok ? {} : { stderr: (r.stderr ?? "").slice(0, 300) }) });
      }
      const merged = await api.diff(integrateBox);
      rec.write("integrated.patch", merged);
      integration.diffstat = diffstat(merged);
      if (spec.grade?.cmd) {
        const r = await api.exec(integrateBox, spec.grade.cmd, spec.grade.timeoutMs ?? 300_000);
        integration.verdict = r.exitCode === 0 ? "pass" : "fail";
        integration.exitCode = r.exitCode;
        rec.write("integrate-grade.txt", `$ ${spec.grade.cmd}\nexit ${r.exitCode}\n\n${r.stdout}\n${r.stderr}`);
        integration.tests = parseNodeTest(r.stdout);
      } else {
        integration.verdict = integration.conflicts.length ? "fail" : "pass";
      }
      rec.event("integrate.graded", { verdict: integration.verdict, applied: integration.applied, conflicts: integration.conflicts, tests: integration.tests });
    } catch (err) {
      rec.event("integrate.failed", { error: err.message });
    }
  }

  // Land the merged patch locally only when asked, and only if it applies cleanly.
  if (opts.apply && integration.verdict === "pass") {
    try {
      execFileSync("git", ["-C", spec.dir, "apply", "--check", join(outDir, "integrated.patch")]);
      execFileSync("git", ["-C", spec.dir, "apply", join(outDir, "integrated.patch")]);
      rec.event("local.applied", { dir: spec.dir });
    } catch (err) {
      rec.event("local.apply_failed", { error: String(err.stderr ?? err.message).slice(0, 300) });
    }
  }

  // 7. report + teardown ---------------------------------------------------------------
  const summary = {
    runId,
    spec: spec.name,
    worker: api.config.url,
    snapshot: { files: snap.files, bytes: snap.bytes, sha256: snap.sha256, head: snap.head, dirty: snap.dirty },
    wallSecs: +((Date.now() - rec.t0) / 1000).toFixed(1),
    members: Object.values(members).map((m) => ({
      id: m.id,
      agent: m.agent,
      provider: m.provider,
      model: m.model ?? null,
      box: m.box,
      state: m.state,
      verdict: m.verdict,
      uploadMs: m.t.uploaded && m.t.uploadStart ? m.t.uploaded - m.t.uploadStart : null,
      agentSecs: m.t.ended && m.t.started ? +((m.t.ended - m.t.started) / 1000).toFixed(1) : null,
      diffstat: m.diffstat ?? null,
      usage: m.usage ?? null,
      result: m.status?.result ? String(m.status.result).slice(0, 600) : undefined,
      error: m.error ?? (m.status?.state === "failed" ? String(m.status.error).slice(0, 600) : undefined),
    })),
    integration,
  };
  summary.verdict = overallVerdict(spec, summary.members, integration);
  rec.write("summary.json", summary);
  rec.write("RESULTS.md", renderResults(summary));
  rec.event("run.end", { verdict: summary.verdict, wallSecs: summary.wallSecs, results: join(outDir, "RESULTS.md") });

  if (useHerdr) {
    herdr.safe(() => herdr.notify(`swarm ${spec.name}: ${summary.verdict}`, spec.integrate === false
      ? `${summary.members.filter((m) => m.verdict === "pass").length}/${spec.members.length} members passed · ${summary.wallSecs}s`
      : `${integration.applied.length}/${spec.members.length} patches merged · ${summary.wallSecs}s`));
  }
  if (!opts.keep) {
    await Promise.all([...Object.values(members).map((m) => m.box), integrateBox].map((b) => api.kill(b).catch(() => {})));
    rec.event("boxes.destroyed", { count: spec.members.length + 1 });
  }
  return summary;
}

export function diffstat(patch) {
  const files = new Set();
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ b/")) files.add(line.slice(6));
    else if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { files: [...files], added, removed };
}

export function parseNodeTest(out) {
  // tap reporter prints "# pass N"; the spec reporter (default) prints "ℹ pass N".
  const pass = /^(?:#|ℹ) pass (\d+)/m.exec(out);
  const fail = /^(?:#|ℹ) fail (\d+)/m.exec(out);
  return pass ? { pass: Number(pass[1]), fail: Number(fail?.[1] ?? 0) } : undefined;
}

export function renderResults(s) {
  const rows = s.members
    .map((m) =>
      `| ${m.id} | ${m.agent} | ${m.provider}${m.model ? ` · ${m.model}` : ""} | ${m.state} | **${m.verdict}** | ${m.agentSecs ?? "-"}s | ${m.diffstat ? `${m.diffstat.files.length} files +${m.diffstat.added}/-${m.diffstat.removed}` : "-"} | ${m.usage ? `${m.usage.turns} turns, ${m.usage.toolCalls} tools` : "-"} | ${m.usage?.inputTokens ? `${m.usage.inputTokens}/${m.usage.outputTokens}` : "-"} | ${m.usage?.costUsd != null ? `$${m.usage.costUsd.toFixed(4)}` : "-"} |`)
    .join("\n");
  const i = s.integration;
  return `# Swarm run ${s.runId}

- Spec: \`${s.spec}\`
- Worker: \`${s.worker}\`
- Snapshot: ${s.snapshot.files} files, ${s.snapshot.bytes} bytes, sha256 \`${s.snapshot.sha256.slice(0, 16)}\`, HEAD \`${s.snapshot.head}\`${s.snapshot.dirty ? " (dirty)" : ""}
- Wall clock: **${s.wallSecs}s**

${i.verdict === "skipped"
  ? `## Comparison result: **${(s.verdict ?? "error").toUpperCase()}**

- No merge (\`integrate: false\`): each member was graded on its own. ${s.members.filter((m) => m.verdict === "pass").length}/${s.members.length} passed.
`
  : `## Integrated result: **${i.verdict.toUpperCase()}**

- Patches merged: ${i.applied.length ? i.applied.join(", ") : "none"}
- Conflicts: ${i.conflicts.length ? i.conflicts.join(", ") : "none"}
${i.tests ? `- Tests: ${i.tests.pass} pass, ${i.tests.fail} fail\n` : ""}${i.diffstat ? `- Combined diff: ${i.diffstat.files.length} files, +${i.diffstat.added}/-${i.diffstat.removed}\n` : ""}`}
## Members

| member | agent | provider/model | state | verdict | agent time | diff | activity | tokens in/out | cost |
|---|---|---|---|---|---|---|---|---|---|
${rows}

${s.members.map((m) => `### ${m.id} (${m.agent})\n\n${m.error ? `Error: \`${m.error.replace(/`/g, "'").slice(0, 400)}\`` : `> ${String(m.result ?? "").replace(/\n+/g, " ").slice(0, 500)}`}\n`).join("\n")}
Artifacts per member: \`members/<id>/{prompt.txt,events.jsonl,stderr.log,status.json,diff.patch,check.txt}\`. Timeline: \`run.jsonl\`.
`;
}
