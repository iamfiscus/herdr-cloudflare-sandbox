import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as r from "../worker/src/routing.ts";

const env = { CF_ACCOUNT_ID: "acct123", CF_AIG_TOKEN: "REAL-TOKEN-VALUE" };
const gw = "https://gateway.ai.cloudflare.com/v1/acct123/default";
const route = (agent, model, e = env) => r.routeGateway(e, "cloudflare", agent, model);

describe("cloudflare: claude", () => {
  test("bare id -> /anthropic", () => {
    const g = route("claude", "claude-haiku-5-5");
    assert.equal(g.base, `${gw}/anthropic`);
    assert.equal(g.v1, "");
    assert.equal(g.model, "claude-haiku-5-5");
    assert.equal(g.api, undefined);
  });
  test("anthropic/ prefix stripped", () => {
    const g = route("claude", "anthropic/claude-sonnet-4-5");
    assert.equal(g.base, `${gw}/anthropic`);
    assert.equal(g.model, "claude-sonnet-4-5");
  });
  for (const m of ["openai/gpt-5.5", "workers-ai/@cf/zai-org/glm-5.3", "google/gemini-3"]) {
    test(`non-anthropic ${m} throws`, () => {
      assert.throws(() => route("claude", m), /Anthropic model/);
    });
  }
});

describe("cloudflare: codex", () => {
  test("openai/ prefix -> /openai stripped", () => {
    const g = route("codex", "openai/gpt-5.5");
    assert.equal(g.base, `${gw}/openai`);
    assert.equal(g.model, "gpt-5.5");
  });
  test("bare id -> /openai", () => {
    const g = route("codex", "gpt-5.5");
    assert.equal(g.base, `${gw}/openai`);
    assert.equal(g.model, "gpt-5.5");
  });
  test("workers-ai/@cf -> /compat unchanged", () => {
    const g = route("codex", "workers-ai/@cf/zai-org/glm-5.3");
    assert.equal(g.base, `${gw}/compat`);
    assert.equal(g.model, "workers-ai/@cf/zai-org/glm-5.3");
  });
  test("other provider/model -> /compat", () => {
    const g = route("codex", "anthropic/claude-sonnet-4-5");
    assert.equal(g.base, `${gw}/compat`);
    assert.equal(g.model, "anthropic/claude-sonnet-4-5");
  });
});

describe("cloudflare: pi", () => {
  test("anthropic/* -> /anthropic with anthropic-messages", () => {
    const g = route("pi", "anthropic/claude-sonnet-4-5");
    assert.equal(g.base, `${gw}/anthropic`);
    assert.equal(g.api, "anthropic-messages");
    assert.equal(g.model, "claude-sonnet-4-5");
  });
  test("workers-ai ids -> /compat, no api", () => {
    const g = route("pi", "workers-ai/@cf/zai-org/glm-5.3");
    assert.equal(g.base, `${gw}/compat`);
    assert.equal(g.model, "workers-ai/@cf/zai-org/glm-5.3");
    assert.equal(g.api, undefined);
  });
  test("other provider ids -> /compat", () => {
    const g = route("pi", "openai/gpt-5.5");
    assert.equal(g.base, `${gw}/compat`);
    assert.equal(g.model, "openai/gpt-5.5");
    assert.equal(g.api, undefined);
  });
  test("bare @cf/ id gets workers-ai/ prefix", () => {
    const g = route("pi", "@cf/zai-org/glm-5.3");
    assert.equal(g.base, `${gw}/compat`);
    assert.equal(g.model, "workers-ai/@cf/zai-org/glm-5.3");
  });
  test("bare id with no slash throws", () => {
    assert.throws(() => route("pi", "glm"), /provider\/model/);
  });
});

describe("cloudflare: opencode", () => {
  test("uses /compat, even for anthropic/ and openai/ ids", () => {
    for (const m of ["workers-ai/@cf/deepseek-ai/x", "anthropic/claude-sonnet-4-5", "openai/gpt-5.5"]) {
      const g = route("opencode", m);
      assert.equal(g.base, `${gw}/compat`);
      assert.equal(g.model, m);
      assert.equal(g.api, undefined);
    }
  });
  test("bare @cf/ gets prefix; bare id throws", () => {
    assert.equal(route("opencode", "@cf/meta/llama").model, "workers-ai/@cf/meta/llama");
    assert.throws(() => route("opencode", "gpt-5.5"), /provider\/model/);
  });
});

describe("cloudflare: gemini", () => {
  test("bare id -> /google-ai-studio", () => {
    const g = route("gemini", "gemini-3-pro");
    assert.equal(g.base, `${gw}/google-ai-studio`);
    assert.equal(g.model, "gemini-3-pro");
  });
  test("strips google-ai-studio/ and google/ prefixes", () => {
    assert.equal(route("gemini", "google-ai-studio/gemini-3-pro").model, "gemini-3-pro");
    assert.equal(route("gemini", "google/gemini-3-pro").model, "gemini-3-pro");
  });
});

describe("cloudflare: base URL and key", () => {
  test("default gateway id is 'default'", () => {
    assert.equal(r.gatewayBase(env), gw);
  });
  test("CF_AIG_GATEWAY and CF_ACCOUNT_ID are used", () => {
    const e = { ...env, CF_ACCOUNT_ID: "other9", CF_AIG_GATEWAY: "my-gw" };
    for (const [agent, model, suffix] of [
      ["claude", "claude-haiku-5-5", "anthropic"],
      ["codex", "gpt-5.5", "openai"],
      ["pi", "workers-ai/@cf/a/b", "compat"],
      ["opencode", "workers-ai/@cf/a/b", "compat"],
      ["gemini", "gemini-3", "google-ai-studio"],
    ]) {
      assert.equal(route(agent, model, e).base, `https://gateway.ai.cloudflare.com/v1/other9/my-gw/${suffix}`);
    }
  });
  test("placeholder key, keyEnv CF_AIG_KEY, never the real token", () => {
    const cases = [["claude", "claude-haiku-5-5"], ["codex", "gpt-5.5"], ["pi", "anthropic/c"], ["pi", "workers-ai/@cf/a/b"], ["opencode", "workers-ai/@cf/a/b"], ["gemini", "gemini-3"]];
    for (const [a, m] of cases) {
      const g = route(a, m);
      assert.equal(g.key, r.GATEWAY_PLACEHOLDER);
      assert.equal(g.keyEnv, "CF_AIG_KEY");
      assert.equal(g.id, "cloudflare-aig");
      assert.equal(g.v1, "");
      assert.ok(!JSON.stringify(g).includes(env.CF_AIG_TOKEN));
    }
  });
});

describe("cloudflare: CF_DEFAULT_MODELS", () => {
  test("every routed agent except gemini has one", () => {
    for (const a of r.AGENTS) {
      if (a === "shell" || a === "gemini") assert.equal(r.CF_DEFAULT_MODELS[a], undefined, a);
      else assert.ok(r.CF_DEFAULT_MODELS[a], a);
    }
  });
  test("each default routes without throwing", () => {
    for (const [a, m] of Object.entries(r.CF_DEFAULT_MODELS)) {
      assert.doesNotThrow(() => route(a, m), a);
      assert.equal(r.defaultModel("cloudflare", a), m);
    }
  });
});

describe("cloudflare: prefix checks are anchored, not substring matches", () => {
  test("claude rejects provider/model ids that only contain 'anthropic' later on", () => {
    for (const m of ["openrouter/anthropic/claude-sonnet-4-5", "workers-ai/@cf/anthropic-like/x"]) {
      assert.throws(() => route("claude", m), /Anthropic model/, m);
    }
  });
  test("pi sends non-anthropic/ ids that contain 'anthropic' to /compat unchanged", () => {
    const g = route("pi", "openrouter/anthropic/claude-sonnet-4-5");
    assert.equal(g.base, `${gw}/compat`);
    assert.equal(g.model, "openrouter/anthropic/claude-sonnet-4-5");
    assert.equal(g.api, undefined);
  });
});

describe("defaultModel", () => {
  test("cloudflare: an empty model string counts as none and gets the default", () => {
    for (const [a, m] of Object.entries(r.CF_DEFAULT_MODELS)) {
      assert.equal(r.defaultModel("cloudflare", a, ""), m, a);
    }
  });
  test("cloudflare: an explicit model is kept", () => {
    assert.equal(r.defaultModel("cloudflare", "pi", "workers-ai/@cf/a/b"), "workers-ai/@cf/a/b");
  });
  test("other providers never get a cloudflare default", () => {
    for (const p of ["auto", "native", "ollama", "openrouter", "custom"]) {
      for (const a of ["claude", "codex", "pi", "opencode"]) {
        assert.equal(r.defaultModel(p, a), undefined, `${p}/${a}`);
        assert.equal(r.defaultModel(p, a, "m"), "m", `${p}/${a}`);
      }
    }
  });
});
