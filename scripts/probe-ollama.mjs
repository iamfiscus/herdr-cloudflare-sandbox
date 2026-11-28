// Run INSIDE a sandbox (cf-box exec <box> "node scripts/probe-ollama.mjs <base> <model>")
// to check which Ollama API surfaces each agent needs are reachable:
//   /v1/chat/completions (pi, opencode)  /v1/responses (codex)  /v1/messages (claude)
const [base = "http://host.docker.internal:11434", model = "glm-5.3-flash:cloud"] = process.argv.slice(2);
const key = process.env.OLLAMA_API_KEY ?? "ollama";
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
