// HTTP client for the control Worker. Every call returns parsed data or throws
// an Error carrying the HTTP status, so callers can tell "box said no" from "box gone".
import { loadConfig } from "./config.mjs";

export class BoxError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function client(config = loadConfig()) {
  const call = async (method, path, { body, headers = {}, raw = false } = {}) => {
    const res = await fetch(`${config.url}${path}`, {
      method,
      body,
      headers: { authorization: `Bearer ${config.token}`, ...headers },
    });
    if (raw) return res;
    const text = await res.text();
    if (!res.ok) throw new BoxError(`${method} ${path} -> ${res.status}: ${text.slice(0, 500).trim()}`, res.status, text);
    const type = res.headers.get("content-type") ?? "";
    return type.includes("json") && !type.includes("ndjson") ? JSON.parse(text) : text;
  };
  const box = (name) => `/sandboxes/${encodeURIComponent(name)}`;
  return {
    config,
    health: async () => (await fetch(`${config.url}/health`)).json(),
    upload: (name, archive) =>
      call("POST", `${box(name)}/upload`, { body: archive, headers: { "content-type": "application/gzip" } }),
    start: (name, agent, prompt, { provider, model } = {}) =>
      call("POST", `${box(name)}/task`, { body: JSON.stringify({ agent, prompt, provider, model }), headers: { "content-type": "application/json" } }),
    status: (name) => call("GET", `${box(name)}/task`),
    events: async (name, offset = 0) => {
      const res = await call("GET", `${box(name)}/events?offset=${offset}`, { raw: true });
      if (!res.ok) throw new BoxError(`events -> ${res.status}`, res.status, await res.text());
      return { text: await res.text(), next: Number(res.headers.get("x-next-offset") ?? offset) };
    },
    stderr: (name) => call("GET", `${box(name)}/stderr`),
    diff: (name) => call("GET", `${box(name)}/diff`),
    apply: async (name, patch) => {
      const res = await call("POST", `${box(name)}/apply`, { body: patch, raw: true });
      return { ok: res.ok, ...(await res.json().catch(() => ({}))) };
    },
    exec: (name, cmd, timeoutMs) =>
      call("POST", `${box(name)}/exec`, { body: JSON.stringify({ cmd, timeoutMs }), headers: { "content-type": "application/json" } }),
    kill: (name) => call("DELETE", box(name)),
  };
}

export const TERMINAL = new Set(["succeeded", "failed", "lost"]);
