import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";

import { cloudCodeModelId, googleOrigin } from "./cloud-code.mjs";
import { startGateway } from "./gateway.mjs";
import { modelKey } from "./models.mjs";

const GATEWAY_TIERS = ["AGY_LLM_GATEWAY_TIER_FLASH", "AGY_LLM_GATEWAY_TIER_FLASH_LITE", "AGY_LLM_GATEWAY_TIER_PRO"];

function executable(env) {
  return env.AGY_ROUTER_AGY_BIN || "agy";
}

function childEnvironment(env, models) {
  const keyNames = new Set(models.map(({ keyEnv }) => keyEnv?.toUpperCase()).filter(Boolean));
  return Object.fromEntries(Object.entries(env).filter(([name]) => {
    const canonical = name.toUpperCase();
    return !canonical.startsWith("AGY_LLM_GATEWAY_") && !keyNames.has(canonical);
  }));
}

function gatewayEnvironment(env, models, available, gateway) {
  const childEnv = childEnvironment(env, models);
  const noProxy = [childEnv.NO_PROXY || childEnv.no_proxy, "127.0.0.1", "localhost"]
    .filter(Boolean)
    .join(",");
  const tiers = {};
  if (!gateway.cloudCodeUrl) {
    for (const variable of GATEWAY_TIERS) {
      const id = env[variable]?.trim();
      if (!id) continue;
      if (!available.some((model) => model.id === id)) {
        throw new Error(`${variable} must name a ready model from agy-router routes.`);
      }
      tiers[variable] = id;
    }
  }
  return {
    ...childEnv,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    ...(gateway.cloudCodeUrl ? { CLOUD_CODE_URL: gateway.cloudCodeUrl } : {
      AGY_LLM_GATEWAY_URL: gateway.url,
      AGY_LLM_GATEWAY_API_KEY: gateway.key,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
      ...tiers,
    }),
  };
}

export function antigravityVersion(models, env = process.env) {
  const result = spawnSync(executable(env), ["--version"], {
    env: { ...childEnvironment(env, models), AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10000,
    windowsHide: true,
  });
  return result.status === 0 ? (result.stdout || result.stderr).trim() : undefined;
}

function signedIn(models, env) {
  const version = antigravityVersion(models, env);
  const match = /^v?(\d+)\.(\d+)\./.exec(version || "");
  if (!match || Number(match[1]) < 1 || (Number(match[1]) === 1 && Number(match[2]) < 6)) return false;
  return spawnSync(executable(env), ["login", "--status"], {
    env: { ...childEnvironment(env, models), AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    stdio: "ignore",
    timeout: 5000,
    windowsHide: true,
  }).status === 0;
}

function signedInArguments(args, models) {
  if (args[0] === "models") return args;
  if (args.includes("--server")) throw new Error("Signed-in routing uses an embedded Antigravity session. Remove --server.");
  const ids = new Map(models.map(({ id }) => [id, cloudCodeModelId(id)]));
  const forwarded = args.includes("--no-server") ? [...args] : ["--no-server", ...args];
  for (let index = 0; index < forwarded.length; index++) {
    const argument = forwarded[index];
    if (argument === "--") break;
    if (argument === "--model") {
      const id = forwarded[++index];
      if (ids.has(id)) forwarded[index] = ids.get(id);
    } else if (argument.startsWith("--model=")) {
      const id = argument.slice("--model=".length);
      if (ids.has(id)) forwarded[index] = `--model=${ids.get(id)}`;
    }
  }
  return forwarded;
}

export async function launchAntigravity(args, models, { env = process.env, gatewayOnly = false, traceFile } = {}) {
  const lifecycle = args[0] === "login" || args[0] === "logout";
  const available = models
    .map((model) => ({ ...model, key: modelKey(model, env) }))
    .filter((model) => !model.keyEnv || model.key);
  const native = !lifecycle && !gatewayOnly && signedIn(models, env);
  if (!lifecycle && !native && models.length === 0) {
    throw new Error("Add a model with agy-router add before starting a session.");
  }
  if (!lifecycle && !native && available.length === 0) {
    const variables = [...new Set(models.map((model) => model.keyEnv))].join(", ");
    throw new Error(`Set a provider key in your current shell. Configured key variables are ${variables}.`);
  }

  const routed = !lifecycle && available.length > 0;
  const cloudCodeOrigin = routed && native ? googleOrigin(env.CLOUD_CODE_URL) : undefined;
  const forwarded = cloudCodeOrigin ? signedInArguments(args, available) : args;
  const gateway = routed ? await startGateway(available, { cloudCodeOrigin, traceFile }) : undefined;
  const handlers = new Map();
  try {
    const child = spawn(executable(env), forwarded, {
      stdio: "inherit",
      env: gateway ? gatewayEnvironment(env, models, available, gateway) : childEnvironment(env, models),
    });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const forward = () => child.kill(signal);
      handlers.set(signal, forward);
      process.on(signal, forward);
    }
    const [code, signal] = await once(child, "exit");
    return code ?? 128 + (constants.signals[signal] ?? 1);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("Install Antigravity CLI and put agy on PATH, or set AGY_ROUTER_AGY_BIN.");
    }
    throw error;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    await gateway?.close();
  }
}
