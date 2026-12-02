// herdr action entry point. Actions have no TTY, so anything interactive or long-running
// is handed to a new pane via the herdr CLI; one-shot results go to the plugin log
// (`herdr plugin log list --plugin oss.herdr-cf-sandbox`) and a notification.
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { client } from "./client.mjs";
import { cfBoxCommand, PLUGIN_ROOT } from "./config.mjs";
import * as herdr from "./herdr.mjs";

const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const ctx = (() => {
  try {
    return JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON ?? "{}");
  } catch {
    return {};
  }
})();
const cwd = ctx.focused_pane_cwd ?? ctx.workspace_cwd ?? process.cwd();
const pane = ctx.focused_pane_id ?? process.env.HERDR_PANE_ID;
const cfBox = cfBoxCommand();

function inNewPane(command, direction = "down") {
  const res = herdr.split(pane, direction, cwd);
  const id = res?.result?.pane?.pane_id;
  if (!id) throw new Error(`could not split pane ${pane}: ${JSON.stringify(res)}`);
  herdr.run(id, command);
  return id;
}

const action = process.env.HERDR_PLUGIN_ACTION_ID ?? process.argv[2];
try {
  if (action === "start-worker") {
    const id = inNewPane(`cd ${q(PLUGIN_ROOT)} && npm run dev`);
    herdr.safe(() => herdr.rename(id, "cf-sandbox worker"));
    console.log(`started wrangler dev in ${id}`);
  } else if (action === "swarm") {
    // HERDR_CF_SWARM_SPEC picks another spec in the worktree (demo/record.sh sets it);
    // otherwise the worktree's .herdr-swarm.json.
    const names = process.env.HERDR_CF_SWARM_SPEC ? [process.env.HERDR_CF_SWARM_SPEC] : [".herdr-swarm.json", "herdr-swarm.json"];
    const spec = names.map((f) => resolve(cwd, f)).find(existsSync);
    if (!spec) {
      herdr.safe(() => herdr.notify("cf-sandbox swarm", `no .herdr-swarm.json in ${cwd}`));
      throw new Error(`no .herdr-swarm.json in ${cwd} (see ${join(PLUGIN_ROOT, "examples")})`);
    }
    // A swarm gets its own tab: orchestrator on the left, one pane per member on the right.
    const name = JSON.parse(readFileSync(spec, "utf8")).name ?? "swarm";
    const tab = herdr.createTab(`swarm: ${name}`, cwd)?.result;
    const id = tab?.root_pane?.pane_id;
    if (!id) throw new Error(`could not create a tab for the swarm: ${JSON.stringify(tab)}`);
    herdr.safe(() => herdr.focusTab(tab.tab.tab_id));
    herdr.safe(() => herdr.rename(id, "swarm orchestrator"));
    // The tab's cwd is the worktree, so the spec is passed relative (short on screen).
    herdr.run(id, `${cfBox} swarm ${q(relative(cwd, spec))}`);
    console.log(`swarm ${spec} running in ${id} (tab ${tab.tab.tab_id})`);
  } else if (action === "health") {
    const h = await client().health();
    console.log(JSON.stringify(h));
    herdr.safe(() => herdr.notify("cf-sandbox worker", h.ok ? `healthy · egress ${h.egress}` : "unhealthy"));
  } else {
    throw new Error(`unknown action ${action}`);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
