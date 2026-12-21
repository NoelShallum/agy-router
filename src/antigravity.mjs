import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { constants } from "node:os";

import { cloudCodeModelId, googleOrigin } from "./cloud-code.mjs";
import { startGateway } from "./gateway.mjs";
import { modelKey, PROVIDERS } from "./models.mjs";

const GATEWAY_TIERS = ["AGY_LLM_GATEWAY_TIER_FLASH", "AGY_LLM_GATEWAY_TIER_FLASH_LITE", "AGY_LLM_GATEWAY_TIER_PRO"];
const GATEWAY_MODEL_LIMIT = 32;
const AGY_MODEL_PROVIDER = /^(?:openai|anthropic|google)\//;

function executable(env) {
  return env.AGY_ROUTER_AGY_BIN || "agy";
}

function childEnvironment(env, models) {
  const keyNames = new Set([...models, ...Object.values(PROVIDERS)].map(({ keyEnv }) => keyEnv?.toUpperCase()).filter(Boolean));
  return Object.fromEntries(Object.entries(env).filter(([name]) => {
    const canonical = name.toUpperCase();
    return !canonical.startsWith("AGY_LLM_GATEWAY_") && !keyNames.has(canonical);
  }));
}

function gatewayEnvironment(env, models, available, gateway, selected) {
  const childEnv = childEnvironment(env, models);
  const noProxy = [childEnv.NO_PROXY || childEnv.no_proxy, "127.0.0.1", "localhost"]
    .filter(Boolean)
    .join(",");
  const tiers = {};
  let picker;
  if (!gateway.cloudCodeUrl) {
    for (const variable of GATEWAY_TIERS) {
      const id = env[variable]?.trim();
      if (!id) continue;
      const model = available.find((entry) => entry.id === id || entry.gatewayId === id);
      if (!model || model.supportsTools === false) {
        throw new Error(`${variable} must name a ready model with tool support from agy-router routes.`);
      }
      tiers[variable] = model.gatewayId || id;
    }
    if (available.length > GATEWAY_MODEL_LIMIT) {
      const ids = available.map(({ gatewayId, id }) => gatewayId || id);
      const ordered = new Set([...selected, ...Object.values(tiers), ...ids].filter((id) => ids.includes(id)));
      picker = [...ordered].slice(0, GATEWAY_MODEL_LIMIT).join(",");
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
      ...(picker && { AGY_LLM_GATEWAY_MODELS: picker }),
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

function gatewayModels(models) {
  const taken = new Set(models.map(({ id }) => id));
  return models.map((model) => {
    if (AGY_MODEL_PROVIDER.test(model.id) || model.supportsTools === false) return model;
    // The gateway catalog uses provider-qualified aliases for Orchestrator.
    // The router keeps its original route IDs for CLI arguments and traces.
    const family = model.modelProvider || (model.provider === "gemini" ? "google" : "openai");
    let gatewayId = `${family}/${model.id}`;
    if (taken.has(gatewayId)) {
      const suffix = createHash("sha256").update(model.id).digest("hex").slice(0, 12);
      do {
        gatewayId += `~${suffix}`;
      } while (taken.has(gatewayId));
    }
    taken.add(gatewayId);
    return { ...model, gatewayId };
  });
}

function modelArguments(args, ids) {
  const forwarded = [...args];
  const selected = [];
  for (let index = 0; index < forwarded.length; index++) {
    const argument = forwarded[index];
    if (argument === "--") break;
    const flag = argument.split("=", 1)[0];
    if (flag !== "--model" && flag !== "--settings") continue;
    const inlineFlag = argument.includes("=");
    if (!inlineFlag) index++;
    const value = inlineFlag ? argument.slice(flag.length + 1) : forwarded[index];
    if (value === undefined) continue;
    if (flag === "--model") {
      const id = ids.get(value) ?? value;
      selected.push(id);
      forwarded[index] = inlineFlag ? `${flag}=${id}` : id;
    } else {
      const inlineSettings = value.trimStart().startsWith("{");
      let settings;
      try {
        settings = JSON.parse(inlineSettings ? value : readFileSync(value, "utf8"));
      } catch {
        // Let Antigravity report invalid or unreadable settings.
        continue;
      }
      let changed = false;
      for (const role of ["planner", "executor"]) {
        const id = settings?.orchestrator?.[role];
        if (typeof id !== "string" || !id) continue;
        const resolved = inlineSettings ? ids.get(id) ?? id : id;
        selected.push(resolved);
        if (resolved !== id) {
          settings.orchestrator[role] = resolved;
          changed = true;
        }
      }
      if (changed) {
        const json = JSON.stringify(settings);
        forwarded[index] = inlineFlag ? `${flag}=${json}` : json;
      }
    }
  }
  return { forwarded, selected };
}

export async function launchAntigravity(args, models, { env = process.env, gatewayOnly = false, traceFile, provider } = {}) {
  const lifecycle = args[0] === "login" || args[0] === "logout";
  const available = models.filter((model) => !provider || model.provider === provider)
    .map((model) => ({ ...model, key: modelKey(model, env) }))
    .filter((model) => !model.keyEnv || model.key);
  const native = !lifecycle && !gatewayOnly && signedIn(models, env);
  if (provider && !available.length) throw new Error(`No ready models from ${provider}. Check agy-router routes.`);
  if (!lifecycle && !native && models.length === 0) {
    throw new Error("Add a model with agy-router add before starting a session.");
  }
  if (!lifecycle && !native && available.length === 0) {
    const variables = [...new Set(models.map((model) => model.keyEnv))].join(", ");
    throw new Error(`Set a provider key in your current shell. Configured key variables are ${variables}.`);
  }

  const routed = !lifecycle && available.length > 0;
  const cloudCodeOrigin = routed && native ? googleOrigin(env.CLOUD_CODE_URL) : undefined;
  const served = routed && !cloudCodeOrigin ? gatewayModels(available) : available;
  let forwarded = args;
  let selected = [];
  if (routed && args[0] !== "models") {
    const ids = new Map(served.map(({ id, gatewayId }) => [id, cloudCodeOrigin ? cloudCodeModelId(id) : gatewayId || id]));
    if (cloudCodeOrigin && args.includes("--server")) {
      throw new Error("Signed-in routing uses an embedded Antigravity session. Remove --server.");
    }
    ({ forwarded, selected } = modelArguments(args, ids));
    if (cloudCodeOrigin && !forwarded.includes("--no-server")) forwarded.unshift("--no-server");
  }
  const gateway = routed ? await startGateway(served, { cloudCodeOrigin, traceFile }) : undefined;
  const handlers = new Map();
  try {
    const child = spawn(executable(env), forwarded, {
      stdio: "inherit",
      env: gateway ? gatewayEnvironment(env, models, served, gateway, selected) : childEnvironment(env, models),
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
