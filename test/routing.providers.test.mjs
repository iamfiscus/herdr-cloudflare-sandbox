import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as r from "../worker/src/routing.ts";

const gw = { CF_AIG_TOKEN: "t", CF_ACCOUNT_ID: "acct" };

describe("resolveProvider", () => {
  test("shell is always native, whatever is requested", () => {
    for (const p of r.PROVIDERS) {
      assert.equal(r.resolveProvider(p, "shell", gw), "native");
      assert.equal(r.resolveProvider(p, "shell", {}), "native");
    }
  });

  test("shell never throws even for cloudflare without a gateway", () => {
    assert.doesNotThrow(() => r.resolveProvider("cloudflare", "shell", {}));
  });

  test("auto -> cloudflare when token and account are both set", () => {
    assert.equal(r.resolveProvider("auto", "claude", gw), "cloudflare");
    assert.equal(r.resolveProvider("auto", "pi", gw), "cloudflare");
  });

  test("auto -> native when CF_AIG_TOKEN is missing", () => {
    assert.equal(r.resolveProvider("auto", "claude", { CF_ACCOUNT_ID: "acct" }), "native");
  });

  test("auto -> native when CF_ACCOUNT_ID is missing", () => {
    assert.equal(r.resolveProvider("auto", "claude", { CF_AIG_TOKEN: "t" }), "native");
  });

  test("auto -> native when neither is set", () => {
    assert.equal(r.resolveProvider("auto", "codex", {}), "native");
  });

  test("auto -> native when values are empty strings", () => {
    assert.equal(r.resolveProvider("auto", "codex", { CF_AIG_TOKEN: "", CF_ACCOUNT_ID: "" }), "native");
  });

  test("explicit cloudflare with a gateway resolves to cloudflare", () => {
    assert.equal(r.resolveProvider("cloudflare", "claude", gw), "cloudflare");
  });

  test("explicit cloudflare without a gateway throws", () => {
    assert.throws(() => r.resolveProvider("cloudflare", "claude", {}), /CF_AIG_TOKEN and CF_ACCOUNT_ID/);
    assert.throws(() => r.resolveProvider("cloudflare", "pi", { CF_AIG_TOKEN: "t" }), /CF_AIG_TOKEN/);
    assert.throws(() => r.resolveProvider("cloudflare", "pi", { CF_ACCOUNT_ID: "a" }), /CF_ACCOUNT_ID/);
  });

  test("native, ollama, openrouter, custom pass through (with or without gateway)", () => {
    for (const p of ["native", "ollama", "openrouter", "custom"]) {
      assert.equal(r.resolveProvider(p, "claude", {}), p);
      assert.equal(r.resolveProvider(p, "opencode", gw), p);
    }
  });
});

describe("routeGateway openrouter", () => {
  test("throws without OPENROUTER_API_KEY", () => {
    assert.throws(() => r.routeGateway({}, "openrouter", "claude", "m"), /OPENROUTER_API_KEY/);
    assert.throws(() => r.routeGateway({ OPENROUTER_API_KEY: "" }, "openrouter", "claude", "m"), /OPENROUTER_API_KEY/);
  });

  test("default base, v1, id, key and model", () => {
    const g = r.routeGateway({ OPENROUTER_API_KEY: "sk-or" }, "openrouter", "claude", "anthropic/claude-sonnet-4.5");
    assert.equal(g.id, "openrouter-cf");
    assert.equal(g.name, "OpenRouter");
    assert.equal(g.base, "https://openrouter.ai/api");
    assert.equal(g.v1, "/v1");
    assert.equal(g.keyEnv, "OPENROUTER_API_KEY");
    assert.equal(g.key, "sk-or");
    assert.equal(g.model, "anthropic/claude-sonnet-4.5");
    assert.equal(g.api, undefined);
  });

  test("OPENROUTER_BASE_URL override, trailing slash trimmed", () => {
    const g = r.routeGateway({ OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: "https://or.example.com/api/" }, "openrouter", "pi", "m");
    assert.equal(g.base, "https://or.example.com/api");
  });

  test("OPENROUTER_BASE_URL override without trailing slash is unchanged", () => {
    const g = r.routeGateway({ OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: "https://or.example.com/api" }, "openrouter", "pi", "m");
    assert.equal(g.base, "https://or.example.com/api");
  });

  test("same result for every agent", () => {
    const env = { OPENROUTER_API_KEY: "k" };
    for (const a of ["claude", "codex", "pi", "opencode"]) {
      const g = r.routeGateway(env, "openrouter", a, "z-ai/glm-4.6");
      assert.equal(g.id, "openrouter-cf");
      assert.equal(g.base + g.v1, "https://openrouter.ai/api/v1");
    }
  });

  test("empty OPENROUTER_BASE_URL should fall back to the default", () => {
    const g = r.routeGateway({ OPENROUTER_API_KEY: "k", OPENROUTER_BASE_URL: "" }, "openrouter", "pi", "m");
    assert.equal(g.base, "https://openrouter.ai/api");
  });
});

describe("routeGateway ollama", () => {
  test("defaults: host.docker.internal base, key falls back to 'ollama'", () => {
    const g = r.routeGateway({}, "ollama", "claude", "glm-4.6:cloud");
    assert.equal(g.id, "ollama-cf");
    assert.equal(g.name, "Ollama");
    assert.equal(g.base, "http://host.docker.internal:11434");
    assert.equal(g.v1, "/v1");
    assert.equal(g.keyEnv, "OLLAMA_API_KEY");
    assert.equal(g.key, "ollama");
    assert.equal(g.model, "glm-4.6:cloud");
  });

  test("OLLAMA_BASE_URL override with trailing slash trimmed", () => {
    const g = r.routeGateway({ OLLAMA_BASE_URL: "https://ollama.com/" }, "ollama", "codex", "m");
    assert.equal(g.base, "https://ollama.com");
  });

  test("OLLAMA_API_KEY is used when set", () => {
    const g = r.routeGateway({ OLLAMA_API_KEY: "olk", OLLAMA_BASE_URL: "https://ollama.com" }, "ollama", "pi", "m");
    assert.equal(g.key, "olk");
  });

  test("does not require any key", () => {
    assert.doesNotThrow(() => r.routeGateway({}, "ollama", "opencode", "m"));
  });

  test("model is passed through unchanged for every agent", () => {
    for (const a of ["claude", "codex", "pi", "opencode"]) {
      assert.equal(r.routeGateway({}, "ollama", a, "qwen3-coder:480b-cloud").model, "qwen3-coder:480b-cloud");
    }
  });
});
