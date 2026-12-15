import test from "node:test";
import assert from "node:assert/strict";
import * as r from "../worker/src/routing.ts";

const ACCOUNT = "abc";
const TOKEN = "test-token";
const env = { CF_AIG_TOKEN: TOKEN, CF_ACCOUNT_ID: ACCOUNT };

function mk(path, init = {}) {
  const href = `https://${r.GATEWAY_HOST}${path}`;
  return { req: new Request(href, init), url: new URL(href) };
}

// Silence the egress.denied log line.
function quiet(fn) {
  const orig = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = orig;
  }
}

test("403 when the gateway token is missing", () => {
  const { req, url } = mk("/v1/abc/default/anthropic/v1/messages");
  const res = r.gatewayRequest(req, url, { CF_ACCOUNT_ID: ACCOUNT });
  assert.ok(res instanceof Response);
  assert.equal(res.status, 403);
});

test("403 when the account id is missing", () => {
  const { req, url } = mk("/v1/abc/default/anthropic/v1/messages");
  const res = r.gatewayRequest(req, url, { CF_AIG_TOKEN: TOKEN });
  assert.ok(res instanceof Response);
  assert.equal(res.status, 403);
});

test("403 when env is empty or values are empty strings", () => {
  const { req, url } = mk("/v1/abc/default/x");
  for (const e of [{}, { CF_AIG_TOKEN: "", CF_ACCOUNT_ID: "" }, { CF_AIG_TOKEN: TOKEN, CF_ACCOUNT_ID: "" }]) {
    const res = r.gatewayRequest(req, url, e);
    assert.ok(res instanceof Response);
    assert.equal(res.status, 403);
  }
});

test("not-ready response never leaks the token", async () => {
  const { req, url } = mk("/v1/abc/default/x");
  const res = r.gatewayRequest(req, url, { CF_ACCOUNT_ID: ACCOUNT });
  assert.ok(!(await res.text()).includes(TOKEN));
});

test("403 for a different account id", () => {
  const { req, url } = mk("/v1/other/default/anthropic/v1/messages");
  const res = quiet(() => r.gatewayRequest(req, url, env));
  assert.ok(res instanceof Response);
  assert.equal(res.status, 403);
});

test("403 for tricky prefixes: account abc vs /v1/abcd/...", () => {
  for (const p of [
    "/v1/abcd/default/x",
    "/v1/abc-evil/default/x",
    "/v1/abc.evil/default/x",
    "/v1/abc", // no trailing segment
    "/v1/ABC/default/x", // account ids are case-sensitive
    "/v1//abc/default/x",
    "/v2/abc/default/x",
    "/abc/default/x",
    "/x/v1/abc/default/x",
    "/",
  ]) {
    const { req, url } = mk(p);
    const res = quiet(() => r.gatewayRequest(req, url, env));
    assert.ok(res instanceof Response, `expected 403 for ${p}`);
    assert.equal(res.status, 403, p);
  }
});

test("403 for dot-segment traversal into another account", () => {
  for (const p of ["/v1/abc/../other/default/x", "/v1/abc/%2e%2e/other/default/x", "/v1/abc/..%2fother/default/x"]) {
    const { req, url } = mk(p);
    const res = quiet(() => r.gatewayRequest(req, url, env));
    // Either the URL parser normalized it away from our account (403), or it is still
    // literally under /v1/abc/ and is not a different account's path.
    if (res instanceof Response) assert.equal(res.status, 403, p);
    else assert.ok(url.pathname.startsWith("/v1/abc/"), p);
  }
});

test("denied foreign request does not forward a Request", () => {
  const { req, url } = mk("/v1/abcd/default/x", { headers: { authorization: "Bearer k" } });
  const res = quiet(() => r.gatewayRequest(req, url, env));
  assert.ok(res instanceof Response);
  assert.ok(!(res instanceof Request));
});

test("our account: returns a Request with cf-aig-authorization set", () => {
  const { req, url } = mk("/v1/abc/default/compat/chat/completions", { method: "POST", body: "{}" });
  const out = r.gatewayRequest(req, url, env);
  assert.ok(out instanceof Request);
  assert.equal(out.headers.get("cf-aig-authorization"), `Bearer ${TOKEN}`);
});

test("our account: strips every provider key header, case-insensitively", () => {
  const { req, url } = mk("/v1/abc/default/anthropic/v1/messages", {
    method: "POST",
    body: "{}",
    headers: {
      Authorization: "Bearer sk-fake",
      "X-API-KEY": "fake1",
      "X-Goog-Api-Key": "fake2",
      "API-KEY": "fake3",
    },
  });
  const out = r.gatewayRequest(req, url, env);
  assert.ok(out instanceof Request);
  for (const h of ["authorization", "x-api-key", "x-goog-api-key", "api-key", "Authorization", "X-API-KEY"]) {
    assert.equal(out.headers.has(h), false, h);
  }
  assert.equal(out.headers.get("cf-aig-authorization"), `Bearer ${TOKEN}`);
});

test("PROVIDER_KEY_HEADERS covers the four key headers", () => {
  assert.deepEqual([...r.PROVIDER_KEY_HEADERS].sort(), ["api-key", "authorization", "x-api-key", "x-goog-api-key"]);
});

test("a client-supplied cf-aig-authorization is overwritten with the Worker token", () => {
  const { req, url } = mk("/v1/abc/default/x", { headers: { "cf-aig-authorization": "Bearer attacker" } });
  const out = r.gatewayRequest(req, url, env);
  assert.equal(out.headers.get("cf-aig-authorization"), `Bearer ${TOKEN}`);
});

test("keeps other headers, method, url and body", async () => {
  const { req, url } = mk("/v1/abc/default/compat/chat/completions", {
    method: "POST",
    body: JSON.stringify({ hello: "world" }),
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-custom": "keep-me",
      authorization: "Bearer sk-fake",
    },
  });
  const out = r.gatewayRequest(req, url, env);
  assert.ok(out instanceof Request);
  assert.equal(out.method, "POST");
  assert.equal(out.url, req.url);
  assert.equal(out.headers.get("content-type"), "application/json");
  assert.equal(out.headers.get("anthropic-version"), "2023-06-01");
  assert.equal(out.headers.get("x-custom"), "keep-me");
  assert.deepEqual(JSON.parse(await out.text()), { hello: "world" });
});

test("does not mutate the original request headers", () => {
  const { req, url } = mk("/v1/abc/default/x", { headers: { authorization: "Bearer sk-fake" } });
  r.gatewayRequest(req, url, env);
  assert.equal(req.headers.get("authorization"), "Bearer sk-fake");
  assert.equal(req.headers.has("cf-aig-authorization"), false);
});

test("GET without body works", () => {
  const { req, url } = mk("/v1/abc/default/x");
  const out = r.gatewayRequest(req, url, env);
  assert.ok(out instanceof Request);
  assert.equal(out.method, "GET");
});

test("gatewayBase paths pass the account check (default and custom gateway id)", () => {
  for (const e of [env, { ...env, CF_AIG_GATEWAY: "mygw" }]) {
    const u = new URL(`${r.gatewayBase(e)}/compat/chat/completions`);
    const out = r.gatewayRequest(new Request(u), u, e);
    assert.ok(out instanceof Request);
  }
});

test("ALLOWED_HOSTS contains the gateway host and is exact-match only", () => {
  assert.ok(r.ALLOWED_HOSTS.has(r.GATEWAY_HOST));
  assert.equal(r.GATEWAY_HOST, "gateway.ai.cloudflare.com");
  for (const h of r.ALLOWED_HOSTS) {
    assert.match(h, /^[a-z0-9.-]+$/, `bad host ${h}`);
    assert.ok(!h.includes("*"), `wildcard ${h}`);
    assert.ok(!h.startsWith("."), `leading dot ${h}`);
    assert.ok(!h.includes("/") && !h.includes(":"), `not a bare hostname ${h}`);
    assert.ok(h.includes("."), `TLD-only host ${h}`);
  }
});

test("ALLOWED_HOSTS excludes obviously wrong things", () => {
  for (const h of ["*", "", "localhost", "127.0.0.1", "169.254.169.254", "cloudflare.com", "evil.com", "ai.cloudflare.com", "api.cloudflare.com", "host.docker.internal"]) {
    assert.equal(r.ALLOWED_HOSTS.has(h), false, h);
  }
});
