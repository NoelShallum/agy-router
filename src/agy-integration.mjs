import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AGY_GATEWAY_PATH, agyGatewayKey } from "./caller-auth.mjs";
import { writePrivateFile } from "./file-security.mjs";
import { AGY_LAUNCHER_PATH, CALLER_SECRET_PATH, PORTS, SOURCE_ROOT, STATE_DIR, loopback } from "./paths.mjs";
import { commandOnPath, spawnableCommand } from "./spawnable-command.mjs";
import { assertStateOwnership } from "./state-owner.mjs";

const LAUNCHER_MARKER = "codex-router-agy-launcher";
export const MINIMUM_AGY_VERSION = "1.2.15";
const ENABLE_HINT = "Run ./bin/model-router agy enable.";

function agyBinary() {
  return process.env.AGY_BIN || commandOnPath("agy");
}

export function agyCliStatus() {
  const binary = agyBinary();
  if (!binary) return { available: false, version: null, binary: null };

  const command = spawnableCommand(binary, ["--version"]);
  const result = spawnSync(command.command, command.args, {
    ...command.options,
    env: { ...agyProcessEnvironment(process.env), AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    windowsHide: true,
  });
  const version = result.status === 0
    ? (result.stdout || result.stderr).match(/\bv?(\d+)\.(\d+)\.(\d+)\b/)
    : null;
  if (!version) return { available: false, version: null, binary };
  const [major, minor, patch] = version.slice(1).map(Number);
  const [minMajor, minMinor, minPatch] = MINIMUM_AGY_VERSION.split(".").map(Number);
  const available = major > minMajor ||
    (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
  return { available, version: version.slice(1).join("."), binary };
}

function launcherState() {
  const metadata = lstatSync(AGY_LAUNCHER_PATH, { throwIfNoEntry: false });
  if (!metadata) return { present: false, owned: false };
  const content = metadata.isFile() && metadata.size <= 16_384
    ? readFileSync(AGY_LAUNCHER_PATH, "utf8")
    : "";
  const [header, marker] = content.split(/\r?\n/, 2);
  const owned = (header === "#!/bin/sh" && marker === `# ${LAUNCHER_MARKER}`) ||
    (header === "@echo off" && marker === `REM ${LAUNCHER_MARKER}`);
  return { present: true, owned };
}

export function agyIntegrationInstalled() {
  try {
    return launcherState().owned;
  } catch {
    // An unreadable launcher should not cause the shared service to be retired.
    return true;
  }
}

function assertLauncherOwnership() {
  const state = launcherState();
  if (state.present && !state.owned) {
    throw new Error(`${AGY_LAUNCHER_PATH} already exists and is not a router-owned launcher.`);
  }
  return state.owned;
}

function launcherContents() {
  const chosenNode = process.env.CODEX_ROUTER_NODE_BIN;
  const node = chosenNode && path.isAbsolute(chosenNode) && existsSync(chosenNode)
    ? chosenNode
    : process.execPath;
  const entry = path.join(SOURCE_ROOT, "src", "agy-integration.mjs");
  const bindings = [
    ["MODEL_ROUTER_AGY_LAUNCHER", path.resolve(AGY_LAUNCHER_PATH)],
    ["MODEL_ROUTER_STATE_DIR", path.resolve(STATE_DIR)],
    ["MODEL_ROUTER_PORT", String(PORTS.router)],
  ];
  if (process.platform === "win32") {
    const quote = (value) => `"${value.replaceAll("%", "%%")}"`;
    const environment = bindings.map(([name, value]) => `set ${quote(`${name}=${value}`)}\r\n`).join("");
    return `@echo off\r\nREM ${LAUNCHER_MARKER}\r\nsetlocal DisableDelayedExpansion\r\n` +
      `${environment}${quote(node)} ${quote(entry)} launch %*\r\n`;
  }
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const environment = bindings.map(([name, value]) => `export ${name}=${quote(value)}\n`).join("");
  return `#!/bin/sh\n# ${LAUNCHER_MARKER}\n${environment}exec ${quote(node)} ${quote(entry)} launch "$@"\n`;
}

function callerKey() {
  try {
    return agyGatewayKey(readFileSync(CALLER_SECRET_PATH, "utf8").trim());
  } catch {
    throw new Error("The router caller key is unreadable or invalid. Run ./bin/model-router agy doctor --fix.");
  }
}

function gatewayUrl() {
  return loopback(PORTS.router, AGY_GATEWAY_PATH);
}

export function agyIntegrationStatus() {
  return {
    installed: launcherState().owned,
    launcher: AGY_LAUNCHER_PATH,
    baseUrl: gatewayUrl(),
  };
}

export async function checkAgyGateway() {
  const { directLoopbackFetch } = await import("./fetch-transport.mjs");
  const response = await directLoopbackFetch(`${gatewayUrl()}/v1beta/models`, {
    headers: { authorization: `Bearer ${callerKey()}` },
    redirect: "error",
    signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) throw new Error(`Model discovery returned HTTP ${response.status}.`);
  const { models } = await response.json();
  if (!Array.isArray(models)) throw new Error("Model discovery returned an invalid catalog.");
  return models.length;
}

export function installAgyIntegration() {
  assertStateOwnership("install the Antigravity CLI integration");
  const cli = agyCliStatus();
  if (!cli.available) {
    throw new Error(`Install Antigravity CLI (agy) ${MINIMUM_AGY_VERSION} or newer, or set AGY_BIN to its executable.`);
  }
  assertLauncherOwnership();
  callerKey();
  writePrivateFile(AGY_LAUNCHER_PATH, launcherContents(), { executable: true });
  return { ...agyIntegrationStatus(), cli };
}

export function removeAgyIntegration() {
  assertStateOwnership("remove the Antigravity CLI integration");
  const removed = assertLauncherOwnership();
  if (removed) unlinkSync(AGY_LAUNCHER_PATH);
  return { removed };
}

function agyProcessEnvironment(environment) {
  // Start with a fresh gateway selection. Inherited model ids, headers and
  // proxy variables scoped to a different gateway don't belong in this session.
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => {
      const upper = name.toUpperCase();
      return !upper.startsWith("AGY_LLM_GATEWAY_") &&
        !["CODEX_ROUTER_CALLER_KEY", "CODEX_ROUTER_INTERNAL_KEY", "KIMI_INTERNAL_KEY"].includes(upper);
    }),
  );
}

function agyGatewayEnvironment(environment, key) {
  const env = agyProcessEnvironment(environment);
  const bypass = [env.NO_PROXY ?? env.no_proxy, "localhost", "127.0.0.1", "::1"].filter(Boolean).join(",");
  return {
    ...env,
    NO_PROXY: bypass,
    no_proxy: bypass,
    AGY_LLM_GATEWAY_URL: gatewayUrl(),
    AGY_LLM_GATEWAY_API_KEY: key,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
  };
}

function launchAgy(args) {
  if (!launcherState().owned) throw new Error(`Antigravity CLI routing is disabled. ${ENABLE_HINT}`);
  const binary = agyBinary();
  if (!binary) throw new Error("Install Antigravity CLI (agy) or set AGY_BIN to its executable.");
  const command = spawnableCommand(binary, args);
  const child = spawn(command.command, command.args, {
    ...command.options,
    env: agyGatewayEnvironment(process.env, callerKey()),
    stdio: "inherit",
  });
  child.once("error", (error) => {
    console.error(`Could not start agy: ${error.message}`);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command = "status", ...args] = process.argv.slice(2);
  const handlers = {
    install: installAgyIntegration,
    status: agyIntegrationStatus,
    uninstall: removeAgyIntegration,
  };
  try {
    if (command === "launch") launchAgy(args);
    else if (Object.hasOwn(handlers, command)) {
      process.stdout.write(`${JSON.stringify(handlers[command](), null, 2)}\n`);
    } else {
      console.error("Usage: agy-integration install|status|uninstall|launch [agy arguments]");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
