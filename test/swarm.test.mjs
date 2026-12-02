import { test } from "node:test";
import assert from "node:assert/strict";
import { BOX_NAME_MAX, boxNameFor, diffstat, loadSpec, memberPrompt, overallVerdict, parseNodeTest, renderResults, resolveModel } from "../src/swarm.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatEvent, parseLines, summarizeUsage } from "../src/events.mjs";

const spec = {
  name: "t",
  task: "Do the thing.",
  rules: ["Only edit your file."],
  defaults: { provider: "ollama", models: { pi: "kimi-k3:cloud", codex: "deepseek-v4.1-flash:cloud" } },
  members: [
    { id: "pi-a", agent: "pi", prompt: "part A", check: "node --test a" },
    { id: "codex-b", agent: "codex", provider: "native", prompt: "part B" },
  ],
};

test("resolveModel: spec defaults apply to members on the default provider", () => {
  assert.deepEqual(resolveModel(spec, spec.members[0], {}), { provider: "ollama", model: "kimi-k3:cloud" });
});

test("resolveModel: a member that switches provider does NOT inherit default models (rehearsal bug)", () => {
  assert.deepEqual(resolveModel(spec, spec.members[1], {}), { provider: "native", model: undefined });
});

test("resolveModel: env precedence CF_SWARM_MODEL_<AGENT> > CF_SWARM_MODEL > member > defaults", () => {
  const m = { ...spec.members[0], model: "member-model" };
  assert.equal(resolveModel(spec, m, {}).model, "member-model");
  assert.equal(resolveModel(spec, m, { CF_SWARM_MODEL: "all" }).model, "all");
  assert.equal(resolveModel(spec, m, { CF_SWARM_MODEL: "all", CF_SWARM_MODEL_PI: "pi-only" }).model, "pi-only");
  assert.equal(resolveModel(spec, m, { CF_SWARM_PROVIDER: "native" }).provider, "native");
});

test("memberPrompt names the member, its peers, its part, the rules and its check", () => {
  const p = memberPrompt(spec, spec.members[0]);
  for (const s of ["Do the thing.", '"pi-a"', "codex-b (codex)", "part A", "Only edit your file.", "node --test a", "Do not commit"]) {
    assert.ok(p.includes(s), `prompt missing ${s}`);
  }
});

test("memberPrompt passes shell prompts through verbatim", () => {
  assert.equal(memberPrompt(spec, { id: "s", agent: "shell", prompt: "echo hi" }), "echo hi");
});

test("diffstat counts files and lines, ignoring headers", () => {
  const patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-old\n+new\n+more\n";
  assert.deepEqual(diffstat(patch), { files: ["x"], added: 2, removed: 1 });
});

test("parseNodeTest reads both the spec reporter (ℹ) and tap (#) summaries", () => {
  assert.deepEqual(parseNodeTest("ℹ tests 20\nℹ pass 15\nℹ fail 5\n"), { pass: 15, fail: 5 });
  assert.deepEqual(parseNodeTest("# pass 3\n# fail 0\n"), { pass: 3, fail: 0 });
  assert.equal(parseNodeTest("no summary"), undefined);
});

test("renderResults says PASS/FAIL and lists every member", () => {
  const md = renderResults({
    runId: "r", spec: "t", worker: "w", wallSecs: 1,
    snapshot: { files: 1, bytes: 1, sha256: "0".repeat(64), head: "", dirty: false },
    members: [{ id: "pi-a", agent: "pi", provider: "ollama", model: "kimi-k3:cloud", state: "succeeded", verdict: "pass", agentSecs: 2, diffstat: { files: ["a"], added: 1, removed: 0 }, usage: { turns: 1, toolCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0 }, result: "ok" }],
    integration: { verdict: "pass", applied: ["pi-a"], conflicts: [], tests: { pass: 5, fail: 0 } },
  });
  assert.match(md, /Integrated result: \*\*PASS\*\*/);
  assert.match(md, /\| pi-a \| pi \| ollama · kimi-k3:cloud \|/);
});

test("formatEvent + summarizeUsage understand each agent's event stream", () => {
  const claude = parseLines([
    JSON.stringify({ type: "system", subtype: "init", model: "glm-5.3-flash:cloud" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "node --test" } }] } }),
    JSON.stringify({ type: "result", is_error: false, num_turns: 3, duration_ms: 1200, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 4 } }),
  ].join("\n"));
  assert.equal(formatEvent("claude", claude[1]), "🔧 Bash node --test");
  assert.deepEqual(summarizeUsage("claude", claude), { turns: 3, toolCalls: 1, inputTokens: 10, outputTokens: 4, costUsd: 0.01, model: "glm-5.3-flash:cloud" });

  const codex = [{ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0 } }, { type: "turn.completed", usage: { input_tokens: 7, output_tokens: 2 } }];
  assert.equal(formatEvent("codex", codex[0]), "🔧 $ ls → 0");
  assert.equal(summarizeUsage("codex", codex).inputTokens, 7);

  const oc = [{ type: "error", error: { name: "APIError", data: { message: "model retired" } } }, { type: "step_finish", part: { reason: "stop", tokens: { input: 3, output: 1 }, cost: 0 } }];
  assert.equal(formatEvent("opencode", oc[0]), "✗ model retired");
  assert.equal(summarizeUsage("opencode", oc).turns, 1);

  assert.equal(formatEvent("pi", { type: "tool_execution_start", toolName: "bash", args: { command: "node --test" } }), "🔧 bash node --test");
  assert.equal(parseLines("not json")[0].type, "_raw");
});

// Regression: on a long run id, plain truncation at 63 chars gave
// `…-claude-glm-5-3` and `…-claude-glm-5-3-flash` the same box, so two members shared a
// container and failed with git index.lock errors.
test("boxNameFor: long names stay distinct and within the DO name limit", () => {
  const runId = "blog-the-checker-is-the-product-r3-261128033955";
  const a = boxNameFor(runId, "claude-glm-5-3");
  const b = boxNameFor(runId, "claude-glm-5-3-flash");
  assert.notEqual(a, b);
  for (const n of [a, b, boxNameFor(runId, "integrate")]) {
    assert.ok(n.length <= BOX_NAME_MAX, `${n} is ${n.length} chars`);
    assert.match(n, /^[a-z0-9-]+$/);
    assert.doesNotMatch(n, /--|-$/);
  }
  assert.equal(a, boxNameFor(runId, "claude-glm-5-3"), "deterministic");
});

test("boxNameFor: short names are unchanged", () => {
  assert.equal(boxNameFor("textkit-mixed-261127195429", "claude-slugify"), "textkit-mixed-261127195429-claude-slugify");
});

test("loadSpec rejects duplicate member ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfsw-spec-"));
  const p = join(dir, "s.json");
  const m = { id: "x", agent: "shell", prompt: "true" };
  writeFileSync(p, JSON.stringify({ name: "n", task: "t", members: [m, m] }));
  assert.throws(() => loadSpec(p), /member id "x" duplicates/);
});

test("loadSpec rejects ids that only differ after slugging, and reserved/empty ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfsw-spec-"));
  const p = join(dir, "s.json");
  const write = (members, extra = {}) => writeFileSync(p, JSON.stringify({ name: "n", task: "t", members, ...extra }));
  const m = (id) => ({ id, agent: "shell", prompt: "true" });
  write([m("Foo"), m("foo")]);
  assert.throws(() => loadSpec(p), /duplicates/);
  write([m("x_y"), m("x-y")]);
  assert.throws(() => loadSpec(p), /duplicates/);
  write([m("é")]);
  assert.throws(() => loadSpec(p), /no \[a-z0-9\] characters/);
  write([m("integrate")]);
  assert.throws(() => loadSpec(p), /reserved/);
  write([m("integrate")], { integrate: false });
  assert.doesNotThrow(() => loadSpec(p));
});

test("withRetry retries 5xx with backoff, never 4xx", async () => {
  const { withRetry, BoxError } = await import("../src/client.mjs");
  const noSleep = { sleep: async () => {} };
  let n = 0;
  const seen = [];
  const ok = await withRetry(async () => { if (++n < 3) throw new BoxError("boom", 500); return "up"; }, (r) => seen.push(r.delayMs), noSleep);
  assert.equal(ok, "up");
  assert.deepEqual(seen, [2000, 4000]);
  let m = 0;
  await assert.rejects(withRetry(async () => { m++; throw new BoxError("nope", 401); }, undefined, noSleep), /nope/);
  assert.equal(m, 1);
  let k = 0;
  await assert.rejects(withRetry(async () => { k++; throw new BoxError("down", 503); }, undefined, noSleep), /down/);
  assert.equal(k, 4);
});

// Regression: comparison specs (integrate: false) always reported verdict "error", even
// when every member passed, because the verdict came only from the skipped merge step.
test("overallVerdict: comparison mode is decided by the members", () => {
  const cmp = { integrate: false };
  const skipped = { verdict: "skipped" };
  assert.equal(overallVerdict(cmp, [{ verdict: "pass" }, { verdict: "pass" }], skipped), "pass");
  assert.equal(overallVerdict(cmp, [{ verdict: "pass" }, { verdict: "fail" }], skipped), "fail");
  assert.equal(overallVerdict(cmp, [{ verdict: "fail" }, { verdict: "error" }], skipped), "error");
  assert.equal(overallVerdict({}, [{ verdict: "pass" }], { verdict: "fail" }), "fail", "integrated runs use the merge verdict");
});
