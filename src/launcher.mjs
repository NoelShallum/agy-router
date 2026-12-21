import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENTRY = fileURLToPath(new URL("../bin/agy-router.mjs", import.meta.url));
const MARKER = "agy-router managed launcher";

function launcherPath(env) {
  const windows = process.platform === "win32";
  const defaultDirectory = windows
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy-router", "bin")
    : path.join(os.homedir(), ".local", "bin");
  return path.resolve(env.AGY_ROUTER_BIN_DIR || defaultDirectory, windows ? "agy-router.cmd" : "agy-router");
}

function canReplace(filename) {
  const stat = lstatSync(filename, { throwIfNoEntry: false });
  if (!stat) return false;
  const content = stat.isFile() && stat.size < 16384 ? readFileSync(filename, "utf8") : "";
  const [, marker] = content.split(/\r?\n/, 2);
  if (marker !== `# ${MARKER}` && marker !== `REM ${MARKER}`) {
    throw new Error(`A different launcher already exists at ${filename}. Set AGY_ROUTER_BIN_DIR to another directory.`);
  }
  return true;
}

function launcherContents() {
  if (process.platform === "win32") {
    const quote = (value) => `"${value.replaceAll("%", "%%")}"`;
    return `@echo off\r\nREM ${MARKER}\r\nsetlocal DisableDelayedExpansion\r\n` +
      `${quote(process.execPath)} ${quote(ENTRY)} %*\r\n`;
  }
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh\n# ${MARKER}\nexec ${quote(process.execPath)} ${quote(ENTRY)} "$@"\n`;
}

export function installLauncher(env = process.env) {
  const filename = launcherPath(env);
  const replacing = canReplace(filename);
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, launcherContents(), { flag: "wx", mode: 0o700 });
    if (process.platform !== "win32") chmodSync(temporary, 0o700);
    if (replacing) renameSync(temporary, filename);
    else linkSync(temporary, filename);
  } finally {
    rmSync(temporary, { force: true });
  }
  return filename;
}

export function uninstallLauncher(env = process.env) {
  const filename = launcherPath(env);
  if (!canReplace(filename)) throw new Error("The AGY Router launcher is already absent.");
  unlinkSync(filename);
  return filename;
}

export function updateRouterCheckout() {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const git = (args, stdio = ["ignore", "pipe", "pipe"]) => spawnSync("git", args, {
    cwd, encoding: "utf8", stdio, windowsHide: true,
  });
  const root = git(["rev-parse", "--show-toplevel"]);
  if (root.status !== 0 || realpathSync(root.stdout.trim()) !== realpathSync(cwd)) {
    throw new Error("Router updates require a Git checkout. Run agy update to update the CLI from this installation.");
  }
  const status = git(["status", "--porcelain"]);
  if (status.status !== 0 || status.stdout.trim()) {
    throw new Error("Commit or stash changes in the AGY Router checkout before updating it.");
  }
  if (git(["pull", "--ff-only"], "inherit").status !== 0) {
    throw new Error("Could not fast-forward the AGY Router checkout. Check its upstream branch.");
  }
}
