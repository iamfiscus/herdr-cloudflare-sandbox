// Where the control Worker lives and how to authenticate to it.
// Precedence: env (CF_BOX_URL / CF_BOX_TOKEN) > ~/.config/herdr-cf-sandbox/config.json
// > local dev defaults (http://127.0.0.1:8799 + BOX_TOKEN from worker/.dev.vars).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_DIR = process.env.HERDR_CF_CONFIG_DIR ?? join(homedir(), ".config", "herdr-cf-sandbox");

function readDevVars() {
  const path = join(PLUGIN_ROOT, "worker", ".dev.vars");
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function loadConfig() {
  let file = {};
  const path = join(CONFIG_DIR, "config.json");
  if (existsSync(path)) file = JSON.parse(readFileSync(path, "utf8"));
  const dev = readDevVars();
  const url = (process.env.CF_BOX_URL ?? file.url ?? "http://127.0.0.1:8799").replace(/\/$/, "");
  const token = process.env.CF_BOX_TOKEN ?? file.token ?? dev.BOX_TOKEN;
  if (!token) throw new Error("no BOX_TOKEN: set CF_BOX_TOKEN, write ~/.config/herdr-cf-sandbox/config.json, or run `npm run secrets`");
  return { url, token, runsDir: process.env.HERDR_CF_RUNS_DIR ?? file.runsDir ?? join(process.cwd(), "runs") };
}

// How panes should invoke the CLI: plain `cf-box` when PATH resolves to this checkout
// (short, readable on screen), else an absolute `node .../bin/cf-box`.
export function cfBoxCommand() {
  const ours = join(PLUGIN_ROOT, "bin", "cf-box");
  try {
    const found = execFileSync("/bin/sh", ["-c", "command -v cf-box"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    if (found && realpathSync(found) === realpathSync(ours)) return "cf-box";
  } catch {
    /* not on PATH */
  }
  return `node '${ours}'`;
}
