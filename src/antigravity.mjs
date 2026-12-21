import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";

import { startGateway } from "./gateway.mjs";
import { modelKey } from "./models.mjs";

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

function gatewayEnvironment(env, models, gateway) {
  const childEnv = childEnvironment(env, models);
  const noProxy = [childEnv.NO_PROXY || childEnv.no_proxy, "127.0.0.1", "localhost"]
    .filter(Boolean)
    .join(",");
  return {
    ...childEnv,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    AGY_LLM_GATEWAY_URL: gateway.url,
    AGY_LLM_GATEWAY_API_KEY: gateway.key,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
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

export async function launchAntigravity(args, models, env = process.env) {
  if (models.length === 0) throw new Error("Add a model with agy-router add before starting a session.");
  const available = models
    .map((model) => ({ ...model, key: modelKey(model, env) }))
    .filter((model) => !model.keyEnv || model.key);
  if (available.length === 0) {
    const variables = [...new Set(models.map((model) => model.keyEnv))].join(", ");
    throw new Error(`Set a provider key in your current shell. Configured key variables are ${variables}.`);
  }

  const gateway = await startGateway(available);
  const handlers = new Map();
  try {
    const child = spawn(executable(env), args, {
      stdio: "inherit",
      env: gatewayEnvironment(env, models, gateway),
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
    await gateway.close();
  }
}
