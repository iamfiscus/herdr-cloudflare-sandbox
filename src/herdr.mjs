// The only file that talks to herdr. Everything is best-effort: outside herdr
// (HERDR_ENV unset) or on an older server, swarm still runs and just skips the panes.
import { execFileSync } from "node:child_process";

export const inHerdr = () => process.env.HERDR_ENV === "1" && !!process.env.HERDR_PANE_ID;

function herdr(args) {
  const out = execFileSync("herdr", args, { stdio: ["ignore", "pipe", "pipe"] }).toString();
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}

export function safe(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export const createTab = (label, cwd) =>
  herdr(["tab", "create", "--workspace", process.env.HERDR_WORKSPACE_ID, "--label", label, "--cwd", cwd, "--no-focus"]);
export const focusTab = (tabId) => herdr(["tab", "focus", tabId]);
export const split = (paneId, direction, cwd, ratio) =>
  herdr(["pane", "split", paneId, "--direction", direction, "--cwd", cwd, "--no-focus", ...(ratio ? ["--ratio", String(ratio)] : [])]);
export const run = (paneId, command) => herdr(["pane", "run", paneId, command]);
export const rename = (paneId, label) => herdr(["pane", "rename", paneId, label]);
export const notify = (title, body) => herdr(["notification", "show", title, "--body", body, "--sound", "done"]);

// Declare that this pane hosts a (remote) agent so herdr's sidebar tracks it.
export const reportAgent = (paneId, agent, state, message) =>
  herdr(["pane", "report-agent", paneId, "--source", "herdr-cf-sandbox", "--agent", agent, "--state", state,
    ...(message ? ["--message", message] : [])]);
export const releaseAgent = (paneId, agent) =>
  herdr(["pane", "release-agent", paneId, "--source", "herdr-cf-sandbox", "--agent", agent]);
export const reportTitle = (paneId, title) =>
  herdr(["pane", "report-metadata", paneId, "--source", "herdr-cf-sandbox", "--title", title]);
