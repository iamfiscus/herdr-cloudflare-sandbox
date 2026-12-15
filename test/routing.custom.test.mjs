import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as r from "../worker/src/routing.ts";

const ok = (over = {}) => ({ name: "acme", baseUrl: "https://api.acme.dev", ...over });

describe("checkCustomProvider name", () => {
  test("accepts valid names", () => {
    for (const name of ["a", "acme", "my-co", "a1-b2", "a".repeat(32)]) {
      assert.equal(r.checkCustomProvider(ok({ name })).name, name);
    }
  });
  test("rejects uppercase, leading digit/hyphen, underscore, too long, empty, non-string", () => {
    for (const name of ["Acme", "aCme", "1acme", "-acme", "ac_me", "a".repeat(33), "", 5, undefined, null]) {
      assert.throws(() => r.checkCustomProvider(ok({ name })), /name matching/, String(name));
    }
  });
  test("rejects undefined / null / non-object input", () => {
    for (const p of [undefined, null]) assert.throws(() => r.checkCustomProvider(p), /name matching/);
  });
});

describe("checkCustomProvider baseUrl", () => {
  test("rejects unparseable or missing baseUrl", () => {
    for (const baseUrl of ["not a url", "", undefined, "api.acme.dev"]) {
      assert.throws(() => r.checkCustomProvider(ok({ baseUrl })), /not a URL/, String(baseUrl));
    }
  });
  test("https is allowed", () => {
    assert.equal(r.checkCustomProvider(ok({ baseUrl: "https://example.com" })).baseUrl, "https://example.com");
  });
  test("http allowed only for host.docker.internal", () => {
    assert.equal(r.checkCustomProvider(ok({ baseUrl: "http://host.docker.internal:11434" })).baseUrl, "http://host.docker.internal:11434");
    for (const baseUrl of ["http://localhost:11434", "http://example.com", "http://127.0.0.1", "http://host.docker.internal.evil.com"]) {
      assert.throws(() => r.checkCustomProvider(ok({ baseUrl })), /must be https/, baseUrl);
    }
  });
  test("other schemes rejected", () => {
    for (const baseUrl of ["ftp://example.com", "file:///etc/passwd", "ws://host.docker.internal"]) {
      assert.throws(() => r.checkCustomProvider(ok({ baseUrl })), /must be https/, baseUrl);
    }
  });
  test("trailing slash trimmed (bare host and path)", () => {
    assert.equal(r.checkCustomProvider(ok({ baseUrl: "https://example.com/" })).baseUrl, "https://example.com");
    assert.equal(r.checkCustomProvider(ok({ baseUrl: "https://example.com/api/" })).baseUrl, "https://example.com/api");
    assert.equal(r.checkCustomProvider(ok({ baseUrl: "https://example.com/api" })).baseUrl, "https://example.com/api");
  });
});

describe("checkCustomProvider keyEnv", () => {
  test("keyEnv is optional", () => {
    const c = r.checkCustomProvider(ok());
    assert.equal(c.keyEnv, undefined);
    assert.deepEqual(c, { name: "acme", baseUrl: "https://api.acme.dev", keyEnv: undefined });
  });
  test("valid keyEnv accepted and returned", () => {
    for (const keyEnv of ["MYCO_API_KEY", "A_API_KEY", "A1_B2_API_KEY", "FOO__API_KEY"]) {
      assert.equal(r.checkCustomProvider(ok({ keyEnv })).keyEnv, keyEnv);
    }
  });
  test("malformed keyEnv rejected", () => {
    for (const keyEnv of ["myco_api_key", "API_KEY", "_API_KEY", "1MYCO_API_KEY", "MYCO_API_KEY_X", "MYCO-API_KEY", "MYCO_API_KEY\n", "", null, 5]) {
      assert.throws(() => r.checkCustomProvider(ok({ keyEnv })), /keyEnv must look like/, JSON.stringify(keyEnv));
    }
  });
  test("reserved native keys rejected", () => {
    for (const keyEnv of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"]) {
      assert.throws(() => r.checkCustomProvider(ok({ keyEnv })), /keyEnv must look like/, keyEnv);
    }
  });
  test("non-*_API_KEY secrets (CF_AIG_TOKEN etc.) rejected", () => {
    for (const keyEnv of ["CF_AIG_TOKEN", "CF_ACCOUNT_ID", "CF_AIG_GATEWAY", "HERDR_TOKEN", "OLLAMA_BASE_URL"]) {
      assert.throws(() => r.checkCustomProvider(ok({ keyEnv })), /keyEnv must look like/, keyEnv);
    }
  });
  test("RESERVED_KEYS contents", () => {
    assert.deepEqual([...r.RESERVED_KEYS].sort(), ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"]);
  });
});

describe("routeGateway provider custom", () => {
  test("reads env[keyEnv]; id is <name>-cf", () => {
    const g = r.routeGateway({ ACME_API_KEY: "sk-abc" }, "custom", "pi", "m1", ok({ keyEnv: "ACME_API_KEY" }));
    assert.equal(g.id, "acme-cf");
    assert.equal(g.name, "acme");
    assert.equal(g.key, "sk-abc");
    assert.equal(g.keyEnv, "ACME_API_KEY");
    assert.equal(g.model, "m1");
    assert.equal(g.v1, "/v1");
    assert.equal(g.base, "https://api.acme.dev");
  });
  test("normalizes the baseUrl (trailing slash)", () => {
    const g = r.routeGateway({}, "custom", "claude", "m", ok({ baseUrl: "https://api.acme.dev/x/" }));
    assert.equal(g.base, "https://api.acme.dev/x");
  });
  test("throws when the keyEnv secret is missing or empty", () => {
    const c = ok({ keyEnv: "ACME_API_KEY" });
    assert.throws(() => r.routeGateway({}, "custom", "pi", "m", c), /needs the ACME_API_KEY Worker secret/);
    assert.throws(() => r.routeGateway({ ACME_API_KEY: "" }, "custom", "pi", "m", c), /ACME_API_KEY/);
  });
  test("no keyEnv: key is 'none', keyEnv placeholder CUSTOM_API_KEY", () => {
    const g = r.routeGateway({}, "custom", "opencode", "m", ok());
    assert.equal(g.key, "none");
    assert.equal(g.keyEnv, "CUSTOM_API_KEY");
    assert.equal(g.id, "acme-cf");
  });
  test("no keyEnv ignores a CUSTOM_API_KEY in env", () => {
    const g = r.routeGateway({ CUSTOM_API_KEY: "leak" }, "custom", "pi", "m", ok());
    assert.equal(g.key, "none");
  });
  test("missing or invalid custom definition throws", () => {
    assert.throws(() => r.routeGateway({}, "custom", "pi", "m"), /name matching/);
    assert.throws(() => r.routeGateway({}, "custom", "pi", "m", ok({ baseUrl: "http://example.com" })), /must be https/);
  });
  test("cannot read CF_AIG_TOKEN or reserved keys via keyEnv", () => {
    const env = { CF_AIG_TOKEN: "secret-token", CF_ACCOUNT_ID: "acct", ANTHROPIC_API_KEY: "sk-ant", OPENAI_API_KEY: "sk-oa" };
    for (const keyEnv of ["CF_AIG_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
      assert.throws(() => r.routeGateway(env, "custom", "pi", "m", ok({ keyEnv })), /keyEnv must look like/, keyEnv);
    }
  });
  test("customHost returns the hostname; throws without definition", () => {
    assert.equal(r.customHost(ok({ baseUrl: "https://api.acme.dev:8443/v1" })), "api.acme.dev");
    assert.throws(() => r.customHost(undefined), /needs a provider definition/);
  });
});
