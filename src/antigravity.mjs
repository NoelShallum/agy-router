import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { constants } from "node:os";

import { cloudCodeModelId, googleOrigin } from "./cloud-code.mjs";
import { isDeepSeek } from "./effort.mjs";
import { startGateway } from "./gateway.mjs";
import { modelKey, PROVIDERS } from "./models.mjs";

const GATEWAY_TIERS = ["AGY_LLM_GATEWAY_TIER_FLASH", "AGY_LLM_GATEWAY_TIER_FLASH_LITE", "AGY_LLM_GATEWAY_TIER_PRO"];
const GATEWAY_MODEL_LIMIT = 32;
const GATEWAY_BASE_CHOICES = 24;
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

function gatewaySettings(env, families, aliases, selection) {
  const available = [...families.values()].flat();
  const byId = new Map(available.map((model) => [model.gatewayId, model]));
  const tiers = {};
  for (const variable of GATEWAY_TIERS) {
    const id = env[variable]?.trim();
    if (!id) continue;
    const resolved = aliases.get(id) ?? id;
    const model = byId.get(resolved);
    if (!model || model.supportsTools === false) {
      throw new Error(`${variable} must name a ready model with tool support from agy-router routes.`);
    }
    tiers[variable] = resolved;
  }
  let pickerIds;
  if (available.length > GATEWAY_MODEL_LIMIT || available.some((model) => model.effort)) {
    const required = new Set([...selection.roles, ...Object.values(tiers)]);
    pickerIds = gatewayPicker(families, byId, [...selection.models, ...required], required);
  }
  return { pickerIds, tiers };
}

function gatewayEnvironment(env, models, gateway, tiers) {
  const childEnv = childEnvironment(env, models);
  const noProxy = [childEnv.NO_PROXY || childEnv.no_proxy, "127.0.0.1", "localhost"]
    .filter(Boolean)
    .join(",");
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

function gatewayModels(models) {
  const taken = new Set(models.map(({ id }) => id));
  return models.map((model) => {
    // The gateway catalog uses provider-qualified aliases for Orchestrator.
    // The router keeps its original route IDs for CLI arguments and traces.
    const family = model.modelProvider || (model.provider === "gemini" ? "google" : "openai");
    const needsProvider = !AGY_MODEL_PROVIDER.test(model.id) && model.supportsTools !== false;
    let gatewayId = needsProvider ? `${family}/${model.id}` : model.id;
    const variants = (id) => (model.effortLevels || []).map((level) => `${id}-${level}`);
    const occupied = (id) => (id !== model.id && taken.has(id)) || variants(id).some((variant) => taken.has(variant));
    if (occupied(gatewayId)) {
      const suffix = createHash("sha256").update(model.id).digest("hex").slice(0, 12);
      do {
        gatewayId += `~${suffix}`;
      } while (occupied(gatewayId));
    }
    taken.add(gatewayId);
    for (const variant of variants(gatewayId)) taken.add(variant);
    return { ...model, gatewayId };
  });
}

function modelFamilies(models, native) {
  const bases = native ? models : gatewayModels(models);
  const families = new Map(bases.map((model) => [
    model.id,
    [model, ...(model.effortLevels || []).map((effort) => ({
      ...model, effort,
      ...(!native && { gatewayId: `${model.gatewayId}-${effort}` }),
    }))],
  ]));
  const clientId = (model) => native ? cloudCodeModelId(model.id, model.effort) : model.gatewayId;
  const aliases = new Map(bases.map((model) => [model.id, clientId(model)]));
  for (const family of families.values()) {
    for (const variant of family.slice(1)) {
      const alias = `${variant.id}-${variant.effort}`;
      if (!aliases.has(alias)) aliases.set(alias, clientId(variant));
    }
  }
  return { families, aliases };
}

function gatewayPicker(families, byId, requested, required) {
  const byProvider = new Map();
  const bases = [...families.values()].map(([base]) => base);
  // Rotate through providers so a large catalog cannot crowd out every
  // model from another provider. Keep featured and DeepSeek routes near
  // the front for agent workloads.
  for (const model of bases.sort((a, b) =>
    Number(Boolean(b.featured || isDeepSeek(b))) - Number(Boolean(a.featured || isDeepSeek(a))))) {
    if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
    byProvider.get(model.provider).push(model);
  }
  const queues = [...byProvider.values()].map((models) => {
    const seen = new Set();
    const primary = [];
    const alternatives = [];
    for (const model of models) {
      const canonical = JSON.stringify([model.endpoint, model.keyEnv, model.canonicalModel || model.model]);
      if (model.supportsTools === false || seen.has(canonical)) {
        alternatives.push(model);
      } else {
        seen.add(canonical);
        primary.push(model);
      }
    }
    return [...primary, ...alternatives];
  });
  const ordered = [];
  for (let index = 0; ordered.length < bases.length; index++) {
    for (const queue of queues) if (queue[index]) ordered.push(queue[index]);
  }

  const selected = new Set(requested.filter((id) => byId.has(id)));
  const pinned = new Set([...selected].map((id) => byId.get(id).id));
  const expanded = new Set();
  function addFamily(id) {
    const [base, ...variants] = families.get(id).map(({ gatewayId }) => gatewayId);
    if (!variants.length) return;
    const missing = variants.filter((model) => !selected.has(model));
    const replace = selected.has(base) && !required.has(base);
    if (selected.size + missing.length - Number(replace) <= GATEWAY_MODEL_LIMIT) {
      if (replace) selected.delete(base);
      for (const model of missing) selected.add(model);
      expanded.add(id);
    }
  }
  for (const id of pinned) addFamily(id);
  // Leave some slots for effort levels without letting variants consume
  // the entire picker. Sessions launched with --model pin that family.
  const defaults = byId.size <= GATEWAY_MODEL_LIMIT ? ordered : ordered.slice(0, GATEWAY_BASE_CHOICES);
  for (const model of defaults) if (!expanded.has(model.id)) selected.add(model.gatewayId);
  for (const model of defaults.sort((a, b) => Number(Boolean(b.featured)) - Number(Boolean(a.featured)))) {
    addFamily(model.id);
  }
  for (const model of ordered) {
    if (selected.size >= GATEWAY_MODEL_LIMIT) break;
    if (!expanded.has(model.id)) selected.add(model.gatewayId);
  }
  const order = new Set([...pinned, ...ordered.map(({ id }) => id)]);
  return [...order].flatMap((id) => families.get(id).map(({ gatewayId }) => gatewayId))
    .filter((id) => selected.has(id)).slice(0, GATEWAY_MODEL_LIMIT);
}

function modelArguments(args, ids) {
  const forwarded = [...args];
  const selection = { models: [], roles: [] };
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
      selection.models.push(id);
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
        selection.roles.push(resolved);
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
  return { forwarded, selection };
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
  const { families, aliases } = modelFamilies(available, Boolean(cloudCodeOrigin));
  if (cloudCodeOrigin) aliases.set("Orchestrator", "gemini-pro-orchestrator");
  const served = [...families.values()].flat();
  let forwarded = args;
  let selection = { models: [], roles: [] };
  if (routed && args[0] !== "models") {
    if (cloudCodeOrigin && args.includes("--server")) {
      throw new Error("Signed-in routing uses an embedded Antigravity session. Remove --server.");
    }
    ({ forwarded, selection } = modelArguments(args, aliases));
    if (cloudCodeOrigin && !forwarded.includes("--no-server")) forwarded.unshift("--no-server");
  }
  const { pickerIds, tiers } = routed && !cloudCodeOrigin ? gatewaySettings(env, families, aliases, selection) : {};
  const gateway = routed ? await startGateway(served, { cloudCodeOrigin, traceFile, pickerIds }) : undefined;
  const handlers = new Map();
  try {
    const child = spawn(executable(env), forwarded, {
      stdio: "inherit",
      env: gateway ? gatewayEnvironment(env, models, gateway, tiers) : childEnvironment(env, models),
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
