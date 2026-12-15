// herdr-cf-sandbox control Worker.
//
// One Durable Object + Container per sandbox name. A sandbox receives a snapshot of a
// local worktree (tar.gz), runs ONE coding agent task at a time in the background
// (claude | codex | pi | opencode | gemini), streams the agent's JSON events, and hands its changes back
// as a git diff against the uploaded baseline. The `cf-box` CLI (../../src) drives it;
// herdr drives the CLI.
//
// Adapted from cloudflare/sandbox-sdk examples/coding-agents/runner (Apache-2.0).

import { Files, SandboxFileError, SandboxProtocolError } from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  AGENTS, ALLOWED_HOSTS, GATEWAY_HOST, PROVIDERS,
  checkCustomProvider, customHost, defaultModel, gatewayReady, gatewayRequest, resolveProvider, routeGateway,
} from "./routing.ts";
import type { AgentName, CustomProvider, Provider, RoutingEnv } from "./routing.ts";

// Provider routing lives in ./routing.ts (no Workers imports, so node --test can load it).
// Re-exported so this module's public surface is unchanged.
export { checkCustomProvider, gatewayRequest, resolveProvider } from "./routing.ts";
export type { CustomProvider } from "./routing.ts";

// ---------------------------------------------------------------------------- paths
const REPO = "/workspace/repo";
const TASK_DIR = "/workspace/task";
const UPLOAD = "/workspace/upload.tgz";
const EVENTS = `${TASK_DIR}/events.jsonl`;
const STDERR = `${TASK_DIR}/stderr.log`;
const EXIT_CODE = `${TASK_DIR}/exit-code`;
const PID = `${TASK_DIR}/pid`;
const LAST_MESSAGE = `${TASK_DIR}/last-message.txt`;
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const INACTIVITY_TIMEOUT_MS = 30 * 60_000;
const TASK_CHECK_INTERVAL_MS = 60_000;
const SETTLE_GRACE_MS = 8_000;

// exec() does not inherit start() env; pass on every command that makes HTTPS requests
// when outbound traffic is intercepted (the interceptor terminates TLS with this CA).
const TRUST_ENV = {
  NODE_EXTRA_CA_CERTS: CA_PATH,
  GIT_SSL_CAINFO: CA_PATH,
  CURL_CA_BUNDLE: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
};

// Output goes to files so the agent keeps running after the request that started it ends.
// stdin is /dev/null: `opencode run` finished its work but never exited while stdin stayed
// open (found in the second recorded take); codex also probes stdin for extra input.
// The wrapper records its OWN pid: the pid exec() returns is a host-side id that
// `kill -0` inside the container cannot see (found during the first Codex smoke test).
const TASK_SCRIPT = `echo $$ >${PID}
"$@" </dev/null >${EVENTS} 2>${STDERR}
printf '%s\\n' "$?" >${EXIT_CODE}.tmp && mv ${EXIT_CODE}.tmp ${EXIT_CODE}`;

export interface Env extends RoutingEnv {
  SANDBOX: DurableObjectNamespace<SwarmSandbox>;
  BOX_TOKEN: string;
  EGRESS_MODE?: "allowlist" | "open";
  PI_MODEL?: string;
  CLAUDE_CODE_OAUTH_TOKEN?: string;
  ANTHROPIC_API_KEY?: string;
  CODEX_AUTH_JSON_B64?: string;
  CODEX_AUTH_JSON?: string; // raw form: deployed secrets cap at 5.1 kB and base64 of auth.json exceeds it
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
}

export type TaskOutcome = { state: "succeeded"; result: string } | { state: "failed"; error: string };
export type TaskStatus =
  | { state: "none" }
  | { state: "running"; agent: string; startedAt: number }
  | { state: "lost"; agent?: string }
  | (TaskOutcome & { agent: string; exitCode: number; startedAt?: number; endedAt?: number });

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

// ------------------------------------------------------------------- egress policy
// props.hosts: extra hosts for this box's custom provider (set per task).
export class Outbound extends WorkerEntrypoint<Env, { hosts?: string[] }> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") {
      return new Response(`${url.hostname} is reachable only over HTTPS\n`, { status: 403 });
    }
    const extra = this.ctx.props?.hosts ?? [];
    if (!ALLOWED_HOSTS.has(url.hostname) && !extra.includes(url.hostname)) {
      console.log({ event: "egress.denied", host: url.hostname });
      return new Response(`${url.hostname} is not reachable from this sandbox\n`, { status: 403 });
    }
    if (url.hostname === GATEWAY_HOST) return gatewayFetch(request, url, this.env);
    return fetch(request);
  }
}

async function gatewayFetch(request: Request, url: URL, env: Env): Promise<Response> {
  const out = gatewayRequest(request, url, env);
  return out instanceof Response ? out : fetch(out);
}

// --------------------------------------------------------------- the sandbox (DO)
export class SwarmSandbox extends DurableObject<Env> {
  readonly #container: Container;
  readonly #files: Files;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container === undefined) throw new Error("Container attachment is unavailable");
    this.#container = container;
    this.#files = new Files(container);
    if (container.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
  }

  get #open(): boolean {
    return this.env.EGRESS_MODE === "open";
  }

  // In open mode only the gateway host is intercepted, so only Node's extra CA is needed
  // (SSL_CERT_FILE would replace the system bundle and break every other host).
  get #trust(): Record<string, string> {
    if (!this.#open) return TRUST_ENV;
    return gatewayReady(this.env) ? { NODE_EXTRA_CA_CERTS: CA_PATH } : {};
  }

  #outbound(hosts: string[] = []): Fetcher {
    return (this.ctx as unknown as { exports: { Outbound: (o: { props: object }) => Fetcher } })
      .exports.Outbound({ props: { hosts } });
  }

  async #ensure(name: string): Promise<void> {
    if (this.#container.running) return;
    this.ctx.storage.kv.delete("task");
    this.#container.start({
      image: this.#container.images.sandbox,
      instance: "standard-1",
      enableInternet: this.#open,
      labels: { app: "herdr-cf-sandbox", sandbox: name },
    });
    if (!this.#open) {
      const outbound = this.#outbound();
      await this.#container.interceptAllOutboundHttp(outbound);
      await this.#container.interceptOutboundHttps("*", outbound);
    } else if (gatewayReady(this.env)) {
      // Open egress still keeps the gateway token out of the box.
      await this.#container.interceptOutboundHttps(GATEWAY_HOST, this.#outbound());
    }
    await this.#container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
  }

  // Replace /workspace/repo with the uploaded snapshot and commit it as the baseline.
  // The diff we hand back later is always "agent's work vs. what you uploaded".
  async upload(name: string, archive: ArrayBuffer): Promise<CommandResult> {
    await this.#ensure(name);
    await this.#files.writeFile(UPLOAD, archive);
    return this.#run(
      [
        "/bin/sh",
        "-c",
        `rm -rf ${REPO} && mkdir -p ${REPO} && tar -xzf ${UPLOAD} -C ${REPO} && rm -f ${UPLOAD} \
&& cd ${REPO} && git init -q && git add -A && git commit -qm "herdr-cf-sandbox baseline" --allow-empty \
&& git rev-parse HEAD && find . -path ./.git -prune -o -type f -print | wc -l`,
      ],
      "/workspace",
      {},
    );
  }

  startTask(
    name: string, agent: AgentName, prompt: string, requested: Provider = "auto", model?: string, custom?: CustomProvider,
  ): Promise<{ state: "busy" } | { state: "started"; provider: Provider; model: string | null }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.#ensure(name);
      if ((await this.#status()).state === "running") return { state: "busy" };
      const provider = resolveProvider(requested, agent, this.env);
      model = defaultModel(provider, agent, model);
      if (provider === "custom") {
        // Let this box reach the custom endpoint (allowlist mode).
        const host = customHost(custom);
        if (!this.#open && !ALLOWED_HOSTS.has(host)) await this.#container.interceptOutboundHttps("*", this.#outbound([host]));
      }
      await this.#files.remove(TASK_DIR, { recursive: true, force: true });
      await this.#files.mkdir(TASK_DIR);
      const { argv, env } = await this.#command(agent, prompt, provider, model, custom);
      await this.#container.exec(["/bin/sh", "-c", TASK_SCRIPT, "agent", ...argv], {
        cwd: REPO,
        env: { ...this.#trust, HOME: "/root", ...env },
        stdout: "ignore",
        stderr: "ignore",
      });
      // Wait (briefly) for the wrapper to record its pid so the first status read is accurate.
      for (let i = 0; i < 20 && (await this.#optional(PID)) === undefined; i++) await scheduler.wait(50);
      this.ctx.storage.kv.put("task", JSON.stringify({ agent, provider, model: model ?? null, startedAt: Date.now() }));
      await this.ctx.storage.setAlarm(Date.now() + TASK_CHECK_INTERVAL_MS);
      return { state: "started", provider, model: model ?? null };
    });
  }

  // Each check is a request to the Container, so it stays awake while the agent runs.
  async alarm(): Promise<void> {
    if (!this.#container.running) return;
    if ((await this.#status()).state === "running") {
      await this.ctx.storage.setAlarm(Date.now() + TASK_CHECK_INTERVAL_MS);
    }
  }

  async readTask(): Promise<TaskStatus> {
    if (!this.#container.running) {
      const rec = this.#taskRecord();
      return rec === undefined ? { state: "none" } : { state: "lost", agent: rec.agent };
    }
    return this.#status();
  }

  async readEvents(offset: number): Promise<{ text: string; next: number }> {
    const raw = await this.#optional(EVENTS);
    if (raw === undefined) return { text: "", next: offset };
    const bytes = new TextEncoder().encode(raw);
    const slice = bytes.slice(Math.min(offset, bytes.length));
    return { text: new TextDecoder().decode(slice), next: bytes.length };
  }

  async readStderr(): Promise<string> {
    return (await this.#optional(STDERR)) ?? "";
  }

  async readDiff(name: string): Promise<CommandResult> {
    await this.#ensure(name);
    // Stage everything and diff the index against the baseline commit, so new files,
    // deletions and `git apply --3way` results (which land in the index) all show up.
    return this.#run(["/bin/sh", "-c", "git add -A && git diff --cached --binary HEAD"], REPO, {});
  }

  async applyPatch(name: string, patch: string): Promise<CommandResult> {
    await this.#ensure(name);
    await this.#files.writeFile("/workspace/incoming.patch", patch);
    return this.#run(
      ["/bin/sh", "-c", "git apply --3way --whitespace=nowarn /workspace/incoming.patch"],
      REPO,
      {},
    );
  }

  async exec(name: string, cmd: string, timeoutMs: number): Promise<CommandResult> {
    await this.#ensure(name);
    // cwd is the repo when one was uploaded, /workspace otherwise (exec into an empty box).
    return this.#run(["/bin/bash", "-lc", `cd ${REPO} 2>/dev/null || true\n${cmd}`], "/workspace", this.#trust, timeoutMs);
  }

  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    this.ctx.storage.kv.delete("task");
    if (this.#container.running) await this.#container.destroy();
  }

  // ---------------------------------------------------------------- agent adapters
  // How each routed provider is reached (and why): routeGateway in ./routing.ts.
  async #command(
    agent: AgentName, prompt: string, provider: Provider, model?: string, custom?: CustomProvider,
  ): Promise<{ argv: string[]; env: Record<string, string> }> {
    const routed = provider !== "native" && agent !== "shell";
    if (routed && !model && !(provider === "cloudflare" && agent === "gemini")) {
      throw new Error(`provider ${provider} needs a model for ${agent}`);
    }
    const gw = routed ? routeGateway(this.env, provider, agent, model ?? "", custom) : undefined;
    if (gw) model = gw.model || undefined;
    switch (agent) {
      case "claude": {
        const env: Record<string, string> = {
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          IS_SANDBOX: "1", // root + --dangerously-skip-permissions requires this
        };
        if (gw) {
          // ANTHROPIC_API_KEY must be explicitly empty, or Claude Code sends it as x-api-key.
          Object.assign(env, { ANTHROPIC_BASE_URL: gw.base, ANTHROPIC_AUTH_TOKEN: gw.key, ANTHROPIC_API_KEY: "" });
        } else {
          if (this.env.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = this.env.CLAUDE_CODE_OAUTH_TOKEN;
          if (this.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = this.env.ANTHROPIC_API_KEY;
        }
        return {
          argv: [
            "claude", "--print", "--output-format", "stream-json", "--verbose",
            "--dangerously-skip-permissions", "--no-session-persistence",
            ...(model ? ["--model", model] : []), "--", prompt,
          ],
          env,
        };
      }
      case "codex": {
        const env: Record<string, string> = {};
        const providerArgs: string[] = [];
        if (gw) {
          env[gw.keyEnv] = gw.key;
          providerArgs.push(
            "--config", `model_provider="${gw.id}"`,
            "--config", `model_providers.${gw.id}={ name = "${gw.name} (herdr-cf-sandbox)", base_url = ${JSON.stringify(`${gw.base}${gw.v1}`)}, wire_api = "responses", env_key = "${gw.keyEnv}" }`,
            "--config", 'web_search="disabled"',
          );
        } else {
          // ChatGPT logins ROTATE single-use refresh tokens. Use the newest auth.json any box
          // has written back (credentials DO), else the configured one. See docs/JOURNAL.md §10.
          const auth = (await credentials(this.env).getCredential("codex-auth")) ??
            this.env.CODEX_AUTH_JSON ??
            (this.env.CODEX_AUTH_JSON_B64 ? atob(this.env.CODEX_AUTH_JSON_B64) : undefined);
          if (auth) {
            await this.#files.mkdir("/root/.codex", { recursive: true });
            await this.#files.writeFile("/root/.codex/auth.json", auth);
          }
          if (this.env.OPENAI_API_KEY) env.OPENAI_API_KEY = this.env.OPENAI_API_KEY;
        }
        return {
          argv: [
            "codex", "exec", "--json", "--ephemeral", "--skip-git-repo-check",
            "--dangerously-bypass-approvals-and-sandbox", // the Container is the sandbox
            "--output-last-message", LAST_MESSAGE,
            "--config", "analytics.enabled=false",
            "--config", "check_for_update_on_startup=false",
            "--config", "features.plugins=false",
            ...providerArgs,
            ...(model ? ["--model", model] : []), "--", prompt,
          ],
          env,
        };
      }
      case "pi": {
        const env: Record<string, string> = { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" };
        let modelArg = model ?? this.env.PI_MODEL ?? "anthropic/claude-sonnet-5-5";
        if (gw) {
          env[gw.keyEnv] = gw.key;
          await this.#files.mkdir("/root/.pi/agent", { recursive: true });
          await this.#files.writeFile("/root/.pi/agent/models.json", JSON.stringify({
            providers: {
              // pi defaults custom models to maxTokens 16384; reasoning models (z-ai/glm-5.4 on the
              // first real-Cloudflare run) spent all of it thinking and stopped with "length"
              // before writing a line. 64k leaves room to think and then act.
              [gw.id]: {
                baseUrl: `${gw.base}${gw.v1}`, api: gw.api ?? "openai-completions", apiKey: `$${gw.keyEnv}`,
                models: [{ id: model, maxTokens: gw.api === "anthropic-messages" ? 32000 : 65536 }],
              },
            },
          }, null, 2));
          modelArg = `${gw.id}/${model}`;
        } else {
          if (this.env.CLAUDE_CODE_OAUTH_TOKEN) env.ANTHROPIC_OAUTH_TOKEN = this.env.CLAUDE_CODE_OAUTH_TOKEN;
          if (this.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = this.env.ANTHROPIC_API_KEY;
          if (this.env.OPENAI_API_KEY) env.OPENAI_API_KEY = this.env.OPENAI_API_KEY;
        }
        return { argv: ["pi", "--mode", "json", "--no-session", "--model", modelArg, "-p", prompt], env };
      }
      case "opencode": {
        const env: Record<string, string> = { OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_SHARE: "1" };
        let modelArg = model;
        if (gw) {
          env[gw.keyEnv] = gw.key;
          await this.#files.mkdir("/root/.config/opencode", { recursive: true });
          await this.#files.writeFile("/root/.config/opencode/opencode.json", JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            provider: {
              [gw.id]: {
                npm: "@ai-sdk/openai-compatible",
                name: gw.name,
                options: { baseURL: `${gw.base}${gw.v1}`, apiKey: `{env:${gw.keyEnv}}` },
                models: { [model!]: { name: model } },
              },
            },
          }, null, 2));
          modelArg = `${gw.id}/${model}`;
        } else {
          if (this.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = this.env.ANTHROPIC_API_KEY;
          if (this.env.OPENAI_API_KEY) env.OPENAI_API_KEY = this.env.OPENAI_API_KEY;
        }
        // Warm-up: in a fresh box the first `opencode run` often stalled 4-8 minutes after the
        // model had replied (CPU-bound, no network); later runs took ~30s. A model-free
        // `opencode models` in the repo first (6-12s) avoided the stall. Doing it at image
        // build time did not. See docs/JOURNAL.md, "OpenCode first-run stall".
        return {
          argv: [
            "/bin/sh", "-c", 'opencode models >/dev/null 2>&1; exec opencode "$@"', "opencode",
            "run", "--format", "json", "--auto", ...(modelArg ? ["-m", modelArg] : []), prompt,
          ],
          env,
        };
      }
      case "gemini": {
        // Gemini CLI speaks only the Gemini API: native GEMINI_API_KEY, or cloudflare's
        // `/google-ai-studio` route. Its settings turn off telemetry, update checks and the
        // folder-trust prompt (the box is the sandbox).
        if (gw && provider !== "cloudflare") throw new Error(`gemini supports providers native and cloudflare, not ${provider}`);
        const env: Record<string, string> = { GEMINI_CLI_NO_RELAUNCH: "true" };
        if (gw) Object.assign(env, { GOOGLE_GEMINI_BASE_URL: gw.base, GEMINI_API_KEY: gw.key });
        else if (this.env.GEMINI_API_KEY) env.GEMINI_API_KEY = this.env.GEMINI_API_KEY;
        await this.#files.mkdir("/root/.gemini", { recursive: true });
        await this.#files.writeFile("/root/.gemini/settings.json", JSON.stringify({
          security: { auth: { selectedType: "gemini-api-key" }, folderTrust: { enabled: false } },
          privacy: { usageStatisticsEnabled: false },
          telemetry: { enabled: false },
          general: { disableAutoUpdate: true, disableUpdateNag: true },
        }, null, 2));
        return {
          argv: ["gemini", "--output-format", "stream-json", "--yolo", "--skip-trust", ...(model ? ["-m", model] : []), "-p", prompt],
          env,
        };
      }
      case "shell":
        // Deterministic "agent" for plumbing tests: the prompt IS a bash script.
        return { argv: ["/bin/bash", "-c", prompt], env: {} };
    }
  }

  async #outcome(agent: string, exitCode: number): Promise<TaskOutcome> {
    const events = await this.#jsonLines();
    if (agent === "claude") {
      const result = events.filter((e) => e.type === "result").pop();
      if (result === undefined) return this.#exitFailure(agent, exitCode);
      if (result.is_error) return { state: "failed", error: String(result.result ?? result.subtype) };
      return { state: "succeeded", result: String(result.result ?? "") };
    }
    if (agent === "codex") {
      if (exitCode === 0) return { state: "succeeded", result: (await this.#optional(LAST_MESSAGE)) ?? "" };
      const failure = events
        .filter((e) => e.type === "turn.failed" || e.type === "error")
        .map((e) => (e.type === "error" ? e.message : e.error?.message))
        .pop();
      return failure ? { state: "failed", error: String(failure) } : this.#exitFailure(agent, exitCode);
    }
    if (agent === "pi") {
      // pi exits 0 even when the model call fails; the last assistant message decides.
      if (exitCode !== 0) return this.#exitFailure(agent, exitCode);
      const final = events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").pop();
      if (final === undefined) return { state: "failed", error: "pi produced no assistant message" };
      if (final.message.stopReason === "error" || final.message.stopReason === "aborted") {
        return { state: "failed", error: final.message.errorMessage ?? `pi stopped: ${final.message.stopReason}` };
      }
      // "length" = the reply was cut off at maxTokens: the agent stopped mid-thought, not done.
      if (final.message.stopReason === "length") {
        return { state: "failed", error: "pi stopped: output token limit reached before the task finished" };
      }
      const text = (final.message.content ?? [])
        .filter((b: { type: string }) => b.type === "text")
        .map((b: { text?: string }) => b.text ?? "")
        .join("");
      return { state: "succeeded", result: text };
    }
    if (agent === "opencode") {
      const err = events.filter((e) => e.type === "error").pop();
      if (exitCode !== 0 || err) {
        return err ? { state: "failed", error: JSON.stringify(err.error ?? err).slice(0, 600) } : this.#exitFailure(agent, exitCode);
      }
      const text = events
        .filter((e) => e.type === "text" && e.part?.text)
        .map((e) => e.part.text)
        .pop();
      return { state: "succeeded", result: text ?? "" };
    }
    if (agent === "gemini") {
      // stream-json ends with one `result` event; assistant text arrives as message deltas.
      const result = events.filter((e) => e.type === "result").pop();
      if (result?.status === "error" || (!result && exitCode !== 0)) {
        return result?.error?.message ? { state: "failed", error: String(result.error.message) } : this.#exitFailure(agent, exitCode);
      }
      if (!result) return { state: "failed", error: "gemini produced no result event" };
      const text = events.filter((e) => e.type === "message" && e.role === "assistant").map((e) => e.content ?? "").join("");
      return { state: "succeeded", result: text };
    }
    return exitCode === 0 ? { state: "succeeded", result: "" } : this.#exitFailure(agent, exitCode);
  }

  // -------------------------------------------------------------------- helpers
  // If codex refreshed its token in this box, the old refresh token is now dead everywhere.
  // Persist the rotated auth.json so the next box starts from the live chain.
  async #writeBackCodexAuth(): Promise<void> {
    const current = await this.#optional("/root/.codex/auth.json");
    if (current === undefined) return;
    const store = credentials(this.env);
    const known = (await store.getCredential("codex-auth")) ?? (this.env.CODEX_AUTH_JSON_B64 ? atob(this.env.CODEX_AUTH_JSON_B64) : undefined);
    if (current !== known) {
      await store.putCredential("codex-auth", current);
      console.log({ event: "credentials.codex.rotated" });
    }
  }

  // Credentials storage (only on the "__credentials" instance; unreachable over HTTP,
  // because route names must match [a-z0-9-]).
  async getCredential(key: string): Promise<string | undefined> {
    return this.ctx.storage.kv.get<string>(`cred:${key}`);
  }

  async putCredential(key: string, value: string): Promise<void> {
    this.ctx.storage.kv.put(`cred:${key}`, value);
  }

  #taskRecord(): { agent: string; provider?: string; startedAt: number } | undefined {
    const raw = this.ctx.storage.kv.get<string>("task");
    return raw === undefined ? undefined : JSON.parse(raw);
  }

  async #status(): Promise<TaskStatus> {
    const rec = this.#taskRecord();
    const agent = rec?.agent ?? "unknown";
    const finished = async (code: string): Promise<TaskStatus> => {
      const exitCode = Number.parseInt(code, 10);
      let endedAt = this.ctx.storage.kv.get<number>("endedAt");
      if (endedAt === undefined) {
        endedAt = Date.now();
        this.ctx.storage.kv.put("endedAt", endedAt);
      }
      if (agent === "codex" && (rec?.provider ?? "native") === "native") await this.#writeBackCodexAuth();
      return { ...(await this.#outcome(agent, exitCode)), agent, exitCode, startedAt: rec?.startedAt, endedAt };
    };
    const code = await this.#optional(EXIT_CODE);
    if (code !== undefined) return finished(code);
    const pid = await this.#optional(PID);
    if (pid === undefined) return { state: "none" };
    this.ctx.storage.kv.delete("endedAt");
    const probe = await this.#run(["/bin/sh", "-c", 'kill -0 "$1"', "probe", pid.trim()], "/", {});
    if (probe.exitCode === 0) {
      if (await this.#settledButAlive(agent)) {
        // Reap: kill the wrapper FIRST (else it records the child's 137 over our 0), then
        // the agent, then record a clean exit with a note so the run log says so.
        await this.#run(["/bin/sh", "-c", `kids=$(pgrep -P "$1"); kill -KILL "$1"; kill -KILL $kids 2>/dev/null; \
printf '\n[herdr-cf-sandbox] %s settled (final stop step) but did not exit; reaped after ${SETTLE_GRACE_MS}ms\n' "$2" >>${STDERR}; \
printf '0\n' >${EXIT_CODE}.tmp && mv ${EXIT_CODE}.tmp ${EXIT_CODE}`, "reap", pid.trim(), agent], "/", {});
        return finished("0");
      }
      return { state: "running", agent, startedAt: rec?.startedAt ?? 0 };
    }
    const late = await this.#optional(EXIT_CODE);
    if (late !== undefined) return finished(late);
    return { state: "lost", agent };
  }

  // `opencode run` (1.19.x, x86_64 container under Rosetta locally) emits its final
  // step_finish{reason:"stop"} and then never exits. Treat "final stop step + quiet for
  // SETTLE_GRACE_MS" as done. Only opencode is reaped this way; others must exit.
  async #settledButAlive(agent: string): Promise<boolean> {
    if (agent !== "opencode") return false;
    const events = await this.#jsonLines();
    const last = events[events.length - 1];
    if (last?.type !== "step_finish" || last.part?.reason !== "stop") return false;
    const ts = typeof last.timestamp === "number" ? last.timestamp : 0;
    return ts > 0 && Date.now() - ts > SETTLE_GRACE_MS;
  }

  async #jsonLines(): Promise<any[]> {
    const raw = (await this.#optional(EVENTS)) ?? "";
    const out: any[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* non-JSON noise */
      }
    }
    return out;
  }

  async #exitFailure(agent: string, exitCode: number): Promise<TaskOutcome> {
    const stderr = (await this.#optional(STDERR)) ?? "";
    return { state: "failed", error: `${agent} exited with ${exitCode}: ${stderr.slice(-2_000)}` };
  }

  async #optional(path: string): Promise<string | undefined> {
    try {
      return await (await this.#files.readFile(path)).text();
    } catch (cause) {
      if (SandboxFileError.is(cause) && cause.code === "ENOENT") return undefined;
      throw cause;
    }
  }

  async #run(command: string[], cwd: string, env: Record<string, string>, timeoutMs?: number): Promise<CommandResult> {
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    const proc = await this.#container.exec(command, { cwd, env, signal });
    const output = await proc.output();
    const d = new TextDecoder();
    return { exitCode: output.exitCode, stdout: d.decode(output.stdout), stderr: d.decode(output.stderr) };
  }
}

const credentials = (env: Env) => env.SANDBOX.getByName("__credentials");

// -------------------------------------------------------------------- HTTP routes
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, egress: env.EGRESS_MODE ?? "allowlist", gateway: gatewayReady(env), defaultProvider: gatewayReady(env) ? "cloudflare" : "native" });
    }

    // Constant-time-ish bearer check. Every other route requires it.
    const auth = request.headers.get("authorization") ?? "";
    if (!env.BOX_TOKEN || auth !== `Bearer ${env.BOX_TOKEN}`) {
      return new Response("unauthorized\n", { status: 401 });
    }

    const match = /^\/sandboxes\/([^/]+)(?:\/(upload|task|events|stderr|diff|apply|exec))?$/.exec(url.pathname);
    if (match === null) return new Response("not found\n", { status: 404 });
    const [, name, resource] = match;
    if (!NAME.test(name)) return new Response("bad sandbox name\n", { status: 400 });

    const box = env.SANDBOX.getByName(name);
    try {
      if (resource === undefined && request.method === "DELETE") {
        await box.destroy();
        return new Response(null, { status: 204 });
      }
      if (resource === "upload" && request.method === "POST") {
        const result = await box.upload(name, await request.arrayBuffer());
        return Response.json(result, { status: result.exitCode === 0 ? 200 : 502 });
      }
      if (resource === "task" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          agent?: string; prompt?: string; provider?: string; model?: string; custom?: unknown;
        };
        const provider = (body.provider ?? "auto") as Provider;
        if (!PROVIDERS.includes(provider)) return new Response(`provider must be one of ${PROVIDERS.join(", ")}\n`, { status: 400 });
        let custom: CustomProvider | undefined;
        if (provider === "custom") {
          try {
            custom = checkCustomProvider(body.custom);
          } catch (e) {
            return new Response(`${(e as Error).message}\n`, { status: 400 });
          }
        }
        if (!body.agent || !AGENTS.includes(body.agent as AgentName)) {
          return new Response(`agent must be one of ${AGENTS.join(", ")}\n`, { status: 400 });
        }
        if (!body.prompt?.trim()) return new Response("prompt is required\n", { status: 400 });
        if (new TextEncoder().encode(body.prompt).byteLength >= 128 * 1024) {
          return new Response("prompt must be smaller than 128 KiB\n", { status: 413 });
        }
        const started = await box.startTask(name, body.agent as AgentName, body.prompt, provider, body.model || undefined, custom);
        if (started.state === "busy") return new Response("a task is already running\n", { status: 409 });
        return Response.json({ state: "running", provider: started.provider, model: started.model }, { status: 202 });
      }
      if (resource === "task" && request.method === "GET") return Response.json(await box.readTask());
      if (resource === "events" && request.method === "GET") {
        const offset = Number(url.searchParams.get("offset") ?? 0) || 0;
        const { text, next } = await box.readEvents(offset);
        return new Response(text, { headers: { "content-type": "application/x-ndjson", "x-next-offset": String(next) } });
      }
      if (resource === "stderr" && request.method === "GET") return new Response(await box.readStderr());
      if (resource === "diff" && request.method === "GET") {
        const r = await box.readDiff(name);
        if (r.exitCode !== 0) return Response.json(r, { status: 502 });
        return new Response(r.stdout, { headers: { "content-type": "text/x-diff" } });
      }
      if (resource === "apply" && request.method === "POST") {
        const r = await box.applyPatch(name, await request.text());
        return Response.json(r, { status: r.exitCode === 0 ? 200 : 409 });
      }
      if (resource === "exec" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { cmd?: string; timeoutMs?: number };
        if (!body.cmd) return new Response("cmd is required\n", { status: 400 });
        return Response.json(await box.exec(name, body.cmd, Math.min(body.timeoutMs ?? 120_000, 30 * 60_000)));
      }
      return new Response("method not allowed\n", { status: 405 });
    } catch (cause) {
      console.error({ event: "sandbox.request.failed", name, resource, error: cause instanceof Error ? cause.stack : String(cause) });
      if (SandboxFileError.is(cause)) return new Response(`file error: ${cause.code}\n`, { status: 500 });
      if (SandboxProtocolError.is(cause)) return new Response("sandbox file protocol failed\n", { status: 500 });
      return new Response(`sandbox request failed: ${cause instanceof Error ? cause.message : String(cause)}\n`, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
