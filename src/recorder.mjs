// Every swarm run gets a directory: run.jsonl (append-only, timestamped event log),
// per-member artifacts, summary.json and RESULTS.md. Nothing here is secret: we never
// log request bodies that could hold credentials, only names, sizes, states, timings.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function recorder(dir, { quiet = false } = {}) {
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const log = join(dir, "run.jsonl");
  const rec = {
    dir,
    t0,
    event(type, data = {}) {
      const entry = { ts: new Date().toISOString(), t: +((Date.now() - t0) / 1000).toFixed(2), type, ...data };
      appendFileSync(log, `${JSON.stringify(entry)}\n`);
      if (!quiet) {
        const who = data.member ? `[${data.member}] ` : "";
        const extra = Object.entries(data)
          .filter(([k]) => k !== "member")
          .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
          .join(" ");
        console.log(`${String(entry.t.toFixed(1)).padStart(6)}s  ${who}${type}${extra ? `  ${extra}` : ""}`);
      }
      return entry;
    },
    write(rel, content) {
      const path = join(dir, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, typeof content === "string" || Buffer.isBuffer(content) ? content : `${JSON.stringify(content, null, 2)}\n`);
      return path;
    },
  };
  return rec;
}
