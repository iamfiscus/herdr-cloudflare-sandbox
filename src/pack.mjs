// Snapshot a worktree as tar.gz: tracked + untracked-but-not-ignored files, so
// uncommitted edits ride along (same contract as the E2B plugin's snapshot upload).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export function packWorktree(dir) {
  const files = execFileSync("git", ["-C", dir, "ls-files", "-co", "--exclude-standard", "-z"])
    .toString()
    .split("\0")
    .filter(Boolean);
  if (files.length === 0) throw new Error(`${dir}: no files to upload (is it a git worktree?)`);
  // COPYFILE_DISABLE + --no-xattrs keep macOS ._ files and xattrs out of the box.
  const archive = execFileSync("tar", ["--no-xattrs", "-czf", "-", "-C", dir, "--null", "-T", "-"], {
    input: files.join("\0"),
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    maxBuffer: 512 * 1024 * 1024,
  });
  return {
    archive,
    files: files.length,
    bytes: archive.length,
    sha256: createHash("sha256").update(archive).digest("hex"),
    head: tryGit(dir, ["rev-parse", "--short", "HEAD"]),
    dirty: tryGit(dir, ["status", "--porcelain"]) !== "",
  };
}

function tryGit(dir, args) {
  try {
    return execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}
