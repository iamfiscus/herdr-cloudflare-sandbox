// Check which API surfaces each agent needs are reachable on a gateway (Ollama or OpenRouter):
//   /v1/chat/completions (pi, opencode)  /v1/responses (codex)  /v1/messages (claude)
// Run it INSIDE a sandbox to test the container's path, or locally to test a key/model:
//   node scripts/probe-gateway.mjs http://host.docker.internal:11434 kimi-k3:cloud
//   OPENROUTER_API_KEY=... node scripts/probe-gateway.mjs https://openrouter.ai/api anthropic/claude-haiku-4.5
const [base = "http://host.docker.internal:11434", model = "glm-5.3-flash:cloud"] = process.argv.slice(2);
const key = (base.includes("openrouter.ai") ? process.env.OPENROUTER_API_KEY : process.env.OLLAMA_API_KEY) ?? "ollama";
const h = { "content-type": "application/json", authorization: `Bearer ${key}` };
const probe = async (name, path, body, extra = {}) => {
  const t = Date.now();
  try {
    const r = await fetch(base + path, { method: "POST", headers: { ...h, ...extra }, body: JSON.stringify(body) });
    const text = (await r.text()).replace(/\s+/g, " ").slice(0, 120);
    console.log(`${name.padEnd(18)} ${r.status} ${Date.now() - t}ms  ${text}`);
  } catch (e) {
    console.log(`${name.padEnd(18)} ERR ${e.cause?.code ?? e.message}`);
  }
};
console.log(`base=${base} model=${model}`);
await probe("chat/completions", "/v1/chat/completions", { model, messages: [{ role: "user", content: "reply with: ok" }], max_tokens: 16 });
await probe("responses", "/v1/responses", { model, input: "reply with: ok" });
await probe("anthropic messages", "/v1/messages", { model, max_tokens: 16, messages: [{ role: "user", content: "reply with: ok" }] }, { "anthropic-version": "2023-06-01", "x-api-key": key });
