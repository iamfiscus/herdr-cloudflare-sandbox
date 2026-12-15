// Provider routing for herdr-cf-sandbox: which provider an agent task uses and how the
// agent reaches it. Pure logic with no `cloudflare:workers` or `@cloudflare/sandbox`
// imports, so it can be unit-tested under plain `node --test` (Node strips the types).
// index.ts (the Worker) imports everything here.

// Cloudflare AI Gateway. Boxes never hold the gateway token: the Outbound entrypoint adds
// `cf-aig-authorization` to requests for OUR account's gateway and strips any provider key
// headers, so AI Gateway pays with Unified Billing credits or keys stored in the gateway
// (BYOK only applies when the provider auth header is absent). Agents get a placeholder key.
export const GATEWAY_HOST = "gateway.ai.cloudflare.com";
export const GATEWAY_PLACEHOLDER = "cf-aig-injected-by-worker";
export const PROVIDER_KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "api-key"];

export type AgentName = "claude" | "codex" | "pi" | "opencode" | "gemini" | "shell";
export const AGENTS: AgentName[] = ["claude", "codex", "pi", "opencode", "gemini", "shell"];
// "auto" = cloudflare when the Worker has a gateway token, else native.
export type Provider = "auto" | "native" | "cloudflare" | "ollama" | "openrouter" | "custom";
export const PROVIDERS: Provider[] = ["auto", "native", "cloudflare", "ollama", "openrouter", "custom"];

// Models a `cloudflare` member gets when the spec names none. Workers AI models are billed
// to the Workers plan (no gateway credits needed) and reached through the gateway's
// OpenAI-compatible `/compat` endpoint as `workers-ai/@cf/...`. Claude Code, Codex and
// Gemini CLI need their provider's own API (`/anthropic`, `/openai`, `/google-ai-studio`),
// so they need Unified Billing credits or a stored key; Gemini picks its own default model.
export const CF_DEFAULT_MODELS: Partial<Record<AgentName, string>> = {
  claude: "claude-haiku-5-5",
  codex: "openai/gpt-6.1-terra", // Workers AI's Responses API rejects Codex's tools
  pi: "workers-ai/@cf/zai-org/glm-5.3",
  opencode: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017",
};

// Hosts the agents need. Everything else gets a 403 from the Outbound entrypoint.
export const ALLOWED_HOSTS = new Set([
  "api.anthropic.com",
  "platform.claude.com",
  "claude.ai",
  "api.openai.com",
  "chatgpt.com",
  "auth.openai.com",
  "github.com",
  "registry.npmjs.org",
  "ollama.com",
  "openrouter.ai",
  "models.dev",
  "generativelanguage.googleapis.com",
  GATEWAY_HOST,
]);

// The part of the Worker's Env that routing reads. index.ts's Env extends this.
export interface RoutingEnv {
  OLLAMA_BASE_URL?: string;
  OLLAMA_API_KEY?: string;
  OPENROUTER_BASE_URL?: string;
  OPENROUTER_API_KEY?: string;
  CF_AIG_TOKEN?: string; // AI Gateway token (Run permission); stays in the Worker
  CF_ACCOUNT_ID?: string;
  CF_AIG_GATEWAY?: string; // gateway id, default "default"
  [key: `${string}_API_KEY`]: string | undefined; // custom providers name theirs (keyEnv)
}

// A spec-defined OpenAI/Anthropic-compatible endpoint (spec.providers.<name>). Like ollama
// and openrouter, `baseUrl` must serve `/v1/messages` (claude), `/v1/responses` (codex) and
// `/v1/chat/completions` (pi, opencode). The key comes from the Worker secret `keyEnv`.
export interface CustomProvider {
  name: string;
  baseUrl: string;
  keyEnv?: string;
}

// How one agent reaches one routed provider. `base + v1` is the OpenAI-style root;
// `model` is the id the agent should send (normalized per provider).
// `api`: set when the agent should speak something other than Chat Completions (pi only).
export interface Gateway { id: string; name: string; base: string; v1: string; keyEnv: string; key: string; model: string; api?: "anthropic-messages" }

export const gatewayReady = (env: RoutingEnv): boolean => Boolean(env.CF_AIG_TOKEN && env.CF_ACCOUNT_ID);

// "auto" (the default): Cloudflare AI Gateway when this Worker has a gateway token, else
// the agent's own login. `shell` is never routed.
export function resolveProvider(requested: Provider, agent: AgentName, env: RoutingEnv): Provider {
  if (agent === "shell") return "native";
  if (requested === "auto") return gatewayReady(env) ? "cloudflare" : "native";
  if (requested === "cloudflare" && !gatewayReady(env)) {
    throw new Error("provider cloudflare needs the CF_AIG_TOKEN and CF_ACCOUNT_ID Worker secrets (see README: Cloudflare AI Gateway)");
  }
  return requested;
}
export const gatewayBase = (env: RoutingEnv): string =>
  `https://${GATEWAY_HOST}/v1/${env.CF_ACCOUNT_ID}/${env.CF_AIG_GATEWAY ?? "default"}`;

// The model a task runs with: a `cloudflare` task that names none gets CF_DEFAULT_MODELS.
export function defaultModel(provider: Provider, agent: AgentName, model?: string): string | undefined {
  if (provider === "cloudflare" && !model) return CF_DEFAULT_MODELS[agent];
  return model;
}

// The host a `custom` provider's box must be allowed to reach (allowlist mode).
export function customHost(custom?: CustomProvider): string {
  if (!custom) throw new Error("provider custom needs a provider definition");
  return new URL(custom.baseUrl).hostname;
}

// Custom providers may only read their own *_API_KEY secret, never the Worker's other ones.
export const RESERVED_KEYS = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"]);
export function checkCustomProvider(p: unknown): CustomProvider {
  const c = p as Partial<CustomProvider> | undefined;
  if (!c || typeof c.name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(c.name)) {
    throw new Error("custom provider needs a name matching [a-z][a-z0-9-]{0,31}");
  }
  let url: URL;
  try {
    url = new URL(String(c.baseUrl));
  } catch {
    throw new Error(`custom provider ${c.name}: baseUrl is not a URL`);
  }
  const local = url.protocol === "http:" && url.hostname === "host.docker.internal";
  if (url.protocol !== "https:" && !local) throw new Error(`custom provider ${c.name}: baseUrl must be https (or http://host.docker.internal)`);
  if (c.keyEnv !== undefined && (!/^[A-Z][A-Z0-9_]*_API_KEY$/.test(c.keyEnv) || RESERVED_KEYS.has(c.keyEnv))) {
    throw new Error(`custom provider ${c.name}: keyEnv must look like MYCO_API_KEY (not ${[...RESERVED_KEYS].join(", ")})`);
  }
  return { name: c.name, baseUrl: url.toString().replace(/\/$/, ""), keyEnv: c.keyEnv };
}

// Only OUR account's gateway gets the token: a box cannot point it at someone else's
// gateway (whose logs would then hold it).
export function gatewayRequest(request: Request, url: URL, env: RoutingEnv): Request | Response {
  if (!gatewayReady(env)) {
    return new Response("this Worker has no AI Gateway token (CF_AIG_TOKEN + CF_ACCOUNT_ID)\n", { status: 403 });
  }
  if (!url.pathname.startsWith(`/v1/${env.CF_ACCOUNT_ID}/`)) {
    console.log({ event: "egress.denied", host: url.hostname, reason: "foreign gateway account" });
    return new Response("only this account's AI Gateway is reachable from this sandbox\n", { status: 403 });
  }
  const headers = new Headers(request.headers);
  for (const h of PROVIDER_KEY_HEADERS) headers.delete(h);
  headers.set("cf-aig-authorization", `Bearer ${env.CF_AIG_TOKEN}`);
  return new Request(request, { headers });
}

// ---------------------------------------------------------------- agent routing
//
// provider "native": the agent's own login (Claude OAuth token, ChatGPT session, ...).
// provider "cloudflare": Cloudflare AI Gateway (gatewayBase). The Outbound entrypoint adds
//   the gateway token, so agents only get GATEWAY_PLACEHOLDER. Per agent:
//     claude    `<gw>/anthropic`          Anthropic Messages, Anthropic models only
//     codex     `<gw>/compat`             OpenAI Responses, `provider/model` ids
//     pi        `<gw>/compat`             Chat Completions, `provider/model` ids
//     opencode  `<gw>/compat`             Chat Completions, `provider/model` ids
//     gemini    `<gw>/google-ai-studio`   Gemini API, Gemini models only
//   `provider/model`: `workers-ai/@cf/zai-org/glm-5.3` (Workers AI), `anthropic/...`,
//   `openai/...` (Unified Billing credits or a key stored in the gateway).
//   Recipes: developers.cloudflare.com/ai-gateway/integrations/coding-agents/
// Every other provider is a GATEWAY with one base URL that speaks Anthropic Messages
// (`<base>/v1/messages`, for Claude Code), OpenAI Responses (`<base>/v1/responses`, for
// Codex) and Chat Completions (`<base>/v1/chat/completions`, for pi and OpenCode).
//   ollama      OLLAMA_BASE_URL. Local dev: http://host.docker.internal:11434 (your signed-in
//               daemon proxies `:cloud` models). Deployed: https://ollama.com + OLLAMA_API_KEY.
//               Recipes: docs.ollama.com/integrations/{claude-code,codex,pi,opencode}
//   openrouter  https://openrouter.ai/api + OPENROUTER_API_KEY. Model ids are OpenRouter slugs
//               (`anthropic/claude-sonnet-4.5`, `z-ai/glm-4.6`, ...).
//               Recipes: openrouter.ai/docs/cookbook/coding-agents/{claude-code-integration,codex-cli,opencode-integration}
//   custom      spec.providers.<name>: { baseUrl, keyEnv } (see CustomProvider).
// The per-agent provider ids end in `-cf` where the agent reserves the plain name
// (Codex reserves `ollama`; built-in `openrouter` providers would want their own auth files).
export function routeGateway(env: RoutingEnv, provider: Provider, agent: AgentName, model: string, custom?: CustomProvider): Gateway {
  if (provider === "cloudflare") {
    const gw = gatewayBase(env);
    const key = { keyEnv: "CF_AIG_KEY", key: GATEWAY_PLACEHOLDER };
    if (agent === "claude") {
      if (model.includes("/") && !model.startsWith("anthropic/")) {
        throw new Error(`Claude Code on provider cloudflare needs an Anthropic model (got ${model}): the gateway has no Anthropic Messages endpoint for other providers`);
      }
      return { id: "cloudflare-aig", name: "Cloudflare AI Gateway", base: `${gw}/anthropic`, v1: "", model: model.replace(/^anthropic\//, ""), ...key };
    }
    // pi + Anthropic models: the native `/anthropic` route. Through `/compat`, Gemini 3
    // thinking models fail tool calls ("Function call is missing a thought_signature",
    // seen 2026-12-09), so native routes are preferred where pi has the API.
    if (agent === "pi" && model.startsWith("anthropic/")) {
      return { id: "cloudflare-aig", name: "Cloudflare AI Gateway", base: `${gw}/anthropic`, v1: "", model: model.slice("anthropic/".length), api: "anthropic-messages", ...key };
    }
    if (agent === "gemini") {
      return { id: "cloudflare-aig", name: "Cloudflare AI Gateway", base: `${gw}/google-ai-studio`, v1: "", model: model.replace(/^(google-ai-studio|google)\//, ""), ...key };
    }
    // Codex + OpenAI models: the native `/openai` route (Cloudflare's Codex recipe).
    // Workers AI's Responses API rejects every function tool (it validates the
    // Chat-Completions form of the tool against the Responses schema; seen 2026-12-08)
    // and `custom` tools, so Codex on `workers-ai/...` fails on its first request.
    if (agent === "codex" && (model.startsWith("openai/") || !model.includes("/"))) {
      return { id: "cloudflare-aig", name: "Cloudflare AI Gateway", base: `${gw}/openai`, v1: "", model: model.replace(/^openai\//, ""), ...key };
    }
    // `/compat` routes by `provider/model`; a bare Workers AI id gets its provider prefix.
    const id = model.startsWith("@cf/") ? `workers-ai/${model}` : model;
    if (!id.includes("/")) throw new Error(`provider cloudflare needs a provider/model id for ${agent} (e.g. workers-ai/@cf/zai-org/glm-5.3, openai/gpt-5.5), got ${model}`);
    return { id: "cloudflare-aig", name: "Cloudflare AI Gateway", base: `${gw}/compat`, v1: "", model: id, ...key };
  }
  if (provider === "openrouter") {
    const key = env.OPENROUTER_API_KEY;
    if (!key) throw new Error("provider openrouter needs the OPENROUTER_API_KEY secret");
    return {
      id: "openrouter-cf", name: "OpenRouter", keyEnv: "OPENROUTER_API_KEY", key, model, v1: "/v1",
      base: (env.OPENROUTER_BASE_URL || "https://openrouter.ai/api").replace(/\/$/, ""),
    };
  }
  if (provider === "custom") {
    const c = checkCustomProvider(custom);
    const key = c.keyEnv ? env[c.keyEnv as `${string}_API_KEY`] : "none";
    if (!key) throw new Error(`custom provider ${c.name} needs the ${c.keyEnv} Worker secret`);
    return { id: `${c.name}-cf`, name: c.name, keyEnv: c.keyEnv ?? "CUSTOM_API_KEY", key, model, v1: "/v1", base: c.baseUrl };
  }
  return {
    id: "ollama-cf", name: "Ollama", keyEnv: "OLLAMA_API_KEY", key: env.OLLAMA_API_KEY ?? "ollama", model, v1: "/v1",
    base: (env.OLLAMA_BASE_URL || "http://host.docker.internal:11434").replace(/\/$/, ""),
  };
}
