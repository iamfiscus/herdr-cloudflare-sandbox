import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUILTIN_PROVIDERS, loadSpec, resolveModel } from "../src/swarm.mjs";

const mem = (o = {}) => ({ id: "a", agent: "pi", prompt: "p", ...o });
const mk = (extra = {}, members = [mem()]) => ({ name: "t", task: "x", members, ...extra });
const dir = mkdtempSync(join(tmpdir(), "cfsw-routing-"));
let n = 0;
const write = (spec) => {
  const p = join(dir, `s${n++}.json`);
  writeFileSync(p, JSON.stringify(spec));
  return p;
};

test("BUILTIN_PROVIDERS lists exactly the five built-ins", () => {
  assert.deepEqual([...BUILTIN_PROVIDERS].sort(), ["auto", "cloudflare", "native", "ollama", "openrouter"]);
});

test("resolveModel: every built-in provider resolves without a custom object", () => {
  for (const p of BUILTIN_PROVIDERS) {
    const r = resolveModel(mk(), mem({ provider: p }), {});
    assert.deepEqual(r, { provider: p, model: undefined });
    assert.ok(!("custom" in r));
  }
});

test("resolveModel: member provider overrides defaults.provider", () => {
  const s = mk({ defaults: { provider: "ollama" } });
  assert.equal(resolveModel(s, mem({ provider: "openrouter" }), {}).provider, "openrouter");
  assert.equal(resolveModel(s, mem(), {}).provider, "ollama");
});

test("resolveModel: CF_SWARM_PROVIDER beats member and defaults", () => {
  const s = mk({ defaults: { provider: "ollama" } });
  assert.equal(resolveModel(s, mem({ provider: "native" }), { CF_SWARM_PROVIDER: "cloudflare" }).provider, "cloudflare");
});

test("resolveModel: defaults.models inherited only when provider equals defaults.provider", () => {
  const s = mk({ defaults: { provider: "ollama", models: { pi: "m1" } } });
  assert.equal(resolveModel(s, mem(), {}).model, "m1");
  assert.equal(resolveModel(s, mem({ provider: "ollama" }), {}).model, "m1");
  assert.equal(resolveModel(s, mem({ provider: "cloudflare" }), {}).model, undefined);
  assert.equal(resolveModel(s, mem({ provider: "auto" }), {}).model, undefined);
});

test("resolveModel: defaults.models without defaults.provider belong to auto only", () => {
  const s = mk({ defaults: { models: { pi: "m1" } } });
  assert.equal(resolveModel(s, mem(), {}).model, "m1");
  assert.equal(resolveModel(s, mem({ provider: "auto" }), {}).model, "m1");
  assert.equal(resolveModel(s, mem({ provider: "native" }), {}).model, undefined);
});

test("resolveModel: env provider override also gates inheritance", () => {
  const s = mk({ defaults: { provider: "ollama", models: { pi: "m1" } } });
  assert.equal(resolveModel(s, mem(), { CF_SWARM_PROVIDER: "native" }).model, undefined);
  assert.equal(resolveModel(s, mem(), { CF_SWARM_PROVIDER: "ollama" }).model, "m1");
});

test("resolveModel: member.model is kept even when the member switches provider", () => {
  const s = mk({ defaults: { provider: "ollama", models: { pi: "m1" } } });
  assert.equal(resolveModel(s, mem({ provider: "native", model: "own" }), {}).model, "own");
});

test("resolveModel: defaults.models only supplies the member's own agent", () => {
  const s = mk({ defaults: { provider: "ollama", models: { codex: "cx" } } });
  assert.equal(resolveModel(s, mem({ agent: "pi" }), {}).model, undefined);
  assert.equal(resolveModel(s, mem({ agent: "codex" }), {}).model, "cx");
});

test("resolveModel: spec.providers entry yields a custom object (keyEnv optional)", () => {
  const s = mk({ providers: { myco: { baseUrl: "https://u", keyEnv: "MYCO_API_KEY" }, bare: { baseUrl: "https://b" } } });
  assert.deepEqual(resolveModel(s, mem({ provider: "myco", model: "m" }), {}), {
    provider: "myco", model: "m", custom: { name: "myco", baseUrl: "https://u", keyEnv: "MYCO_API_KEY" },
  });
  const r = resolveModel(s, mem({ provider: "bare" }), {});
  assert.deepEqual(r.custom, { name: "bare", baseUrl: "https://b", keyEnv: undefined });
});

test("resolveModel: custom provider as defaults.provider inherits defaults.models", () => {
  const s = mk({ providers: { myco: { baseUrl: "https://u" } }, defaults: { provider: "myco", models: { pi: "m1" } } });
  const r = resolveModel(s, mem(), {});
  assert.equal(r.provider, "myco");
  assert.equal(r.model, "m1");
  assert.equal(r.custom.name, "myco");
});

test("resolveModel: CF_SWARM_PROVIDER may select a custom provider from the spec", () => {
  const s = mk({ providers: { myco: { baseUrl: "https://u" } } });
  assert.equal(resolveModel(s, mem(), { CF_SWARM_PROVIDER: "myco" }).custom.baseUrl, "https://u");
});

test("resolveModel: unknown provider throws naming member, provider and built-ins", () => {
  assert.throws(() => resolveModel(mk(), mem({ id: "zed", provider: "nope" }), {}),
    /member zed: unknown provider "nope" \(built in: auto, native, cloudflare, ollama, openrouter/);
  assert.throws(() => resolveModel(mk(), mem(), { CF_SWARM_PROVIDER: "bogus" }), /unknown provider "bogus"/);
  assert.throws(() => resolveModel(mk({ defaults: { provider: "bogus" } }), mem(), {}), /unknown provider "bogus"/);
});

test('resolveModel: "custom" is not a usable provider name on the CLI side', () => {
  assert.throws(() => resolveModel(mk(), mem({ provider: "custom" }), {}), /unknown provider "custom"/);
});

test("resolveModel: provider names are case-sensitive", () => {
  assert.throws(() => resolveModel(mk(), mem({ provider: "Ollama" }), {}), /unknown provider "Ollama"/);
});

test("resolveModel: a spec.providers entry shadowing a built-in wins when loadSpec is bypassed", () => {
  // loadSpec rejects this (see below); this pins what resolveModel itself does.
  const s = mk({ providers: { ollama: { baseUrl: "https://shadow" } } });
  const r = resolveModel(s, mem({ provider: "ollama" }), {});
  assert.equal(r.custom?.baseUrl, "https://shadow");
});

test("loadSpec: every built-in name and 'custom' are rejected as spec.providers names", () => {
  for (const name of [...BUILTIN_PROVIDERS, "custom"]) {
    assert.throws(() => loadSpec(write(mk({ providers: { [name]: { baseUrl: "https://x" } } }))), /built-in provider name/, name);
  }
});

test("loadSpec: custom provider names must match [a-z][a-z0-9-]{0,31}", () => {
  const bad = ["My-Co", "1co", "-co", "my_co", "a".repeat(33), ""];
  for (const name of bad) {
    assert.throws(() => loadSpec(write(mk({ providers: { [name]: { baseUrl: "https://x" } } }))), /names must match|needs a baseUrl|built-in/, JSON.stringify(name));
  }
  for (const name of ["a", "my-co", "a".repeat(32), "co2"]) {
    assert.ok(loadSpec(write(mk({ providers: { [name]: { baseUrl: "https://x" } } }))), name);
  }
});

test("loadSpec: provider def needs baseUrl; null def and empty baseUrl rejected", () => {
  assert.throws(() => loadSpec(write(mk({ providers: { myco: null } }))), /needs a baseUrl/);
  assert.throws(() => loadSpec(write(mk({ providers: { myco: { baseUrl: "" } } }))), /needs a baseUrl/);
});

test("loadSpec: keyEnv must be UPPER_SNAKE ending in _API_KEY", () => {
  for (const k of ["myco_api_key", "MYCO_KEY", "_API_KEY", "1_API_KEY", "MYCO_API_KEY_X", ""]) {
    assert.throws(() => loadSpec(write(mk({ providers: { myco: { baseUrl: "https://x", keyEnv: k } } }))), /keyEnv must look like/, k);
  }
  for (const k of ["MYCO_API_KEY", "A_API_KEY", "MY_CO_2_API_KEY"]) {
    assert.ok(loadSpec(write(mk({ providers: { myco: { baseUrl: "https://x", keyEnv: k } } }))), k);
  }
});

test("loadSpec: member provider names are NOT validated at load time (resolveModel does that)", () => {
  const s = loadSpec(write(mk({}, [mem({ provider: "nope" })])));
  assert.throws(() => resolveModel(s, s.members[0], {}), /unknown provider "nope"/);
});

test("loadSpec: missing name/task/members is rejected", () => {
  assert.throws(() => loadSpec(write({ task: "x", members: [mem()] })), /needs name, task/);
  assert.throws(() => loadSpec(write({ name: "t", members: [mem()] })), /needs name, task/);
  assert.throws(() => loadSpec(write({ name: "t", task: "x", members: [] })), /non-empty members/);
  assert.throws(() => loadSpec(write(mk({}, [{ id: "a", agent: "pi" }]))), /needs id, agent, prompt/);
});

test("every example spec loads and resolves every member without throwing", () => {
  const root = resolve(import.meta.dirname, "..", "examples");
  const files = [
    ...readdirSync(root).filter((f) => f.endsWith(".json")).map((f) => join(root, f)),
    ...readdirSync(join(root, "textkit")).filter((f) => /^\.herdr-swarm.*\.json$/.test(f)).map((f) => join(root, "textkit", f)),
  ];
  assert.ok(files.length >= 9, `found ${files.length} example specs`);
  for (const f of files) {
    const s = loadSpec(f);
    for (const m of s.members) {
      const r = m.agent === "shell" ? { provider: "native" } : resolveModel(s, m, {});
      assert.ok(r.provider, `${f} ${m.id}`);
      assert.ok(BUILTIN_PROVIDERS.includes(r.provider) || r.custom, `${f} ${m.id}: ${r.provider}`);
      if (r.custom) assert.ok(r.custom.baseUrl && r.custom.name === r.provider);
    }
  }
});
