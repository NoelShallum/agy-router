import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { deepSeekEfforts, reasoningEfforts } from "./effort.mjs";
import { readBody } from "./http.mjs";
import { completionsEndpoint, listModels, modelKey, PROVIDERS } from "./models.mjs";

const NON_CHAT_TYPES = new Set([
  "audio", "decision", "embedding", "embeddings", "image", "moderation", "rerank", "speech", "transcription", "video",
]);
const DISCOVERY_TIMEOUT = 10000;
const DEFAULT_MAX_OUTPUT = 8192;

function connectionId({ provider, endpoint, keyEnv }) {
  return JSON.stringify([provider, endpoint, keyEnv]);
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function activeConnections(models, env) {
  const connections = new Map();
  for (const [provider, preset] of Object.entries(PROVIDERS)) {
    if (!preset.keyEnv || !modelKey(preset, env)) continue;
    const connection = { provider, endpoint: completionsEndpoint(preset.baseUrl), keyEnv: preset.keyEnv };
    connections.set(connectionId(connection), connection);
  }
  for (const { provider, endpoint, keyEnv } of models) {
    const connection = { provider, endpoint, keyEnv };
    if (keyEnv && !modelKey(connection, env)) continue;
    connections.set(connectionId(connection), connection);
  }
  return [...connections.values()];
}

function catalogUrl(connection) {
  const preset = PROVIDERS[connection.provider];
  if (preset?.modelsUrl) return new URL(preset.modelsUrl);
  const url = new URL(connection.endpoint);
  url.pathname = url.pathname.replace(/\/chat\/completions$/, "/models");
  return url;
}

async function catalogEntries(connection, env, fetchModels) {
  const url = catalogUrl(connection);
  const key = modelKey(connection, env);
  const headers = { accept: "application/json" };
  if (key && connection.provider === "anthropic") {
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
  } else if (key) {
    headers.authorization = `Bearer ${key}`;
  }
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT);
  const seenCursors = new Set();
  const entries = [];
  for (;;) {
    const response = await fetchModels(url, { headers, redirect: "error", signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const bytes = await readBody(Readable.fromWeb(response.body));
    let body;
    try {
      body = JSON.parse(bytes);
    } catch {
      throw new Error("the model list returned invalid JSON");
    }
    if (!Array.isArray(body?.data)) throw new Error("the model list has no data array");
    entries.push(...body.data);
    if (body.has_more !== true && !body.next_cursor) return entries;
    const cursor = body.next_cursor ?? body.last_id ?? body.data.at(-1)?.id;
    if (typeof cursor !== "string" || !cursor || seenCursors.has(cursor)) {
      throw new Error("the provider repeated or omitted a model list cursor");
    }
    seenCursors.add(cursor);
    const parameter = body.next_cursor ? "cursor" : connection.provider === "anthropic" ? "after_id" : "after";
    url.searchParams.set(parameter, cursor);
  }
}

function isChatModel(entry, provider) {
  if (typeof entry?.id !== "string" || !entry.id.trim() || /[\x00-\x1f\x7f]/.test(entry.id)) return false;
  if (NON_CHAT_TYPES.has(entry.type)) return false;
  const output = entry.modalities?.output ?? entry.architecture?.output_modalities;
  if (Array.isArray(output) && output.length && !output.includes("text")) return false;
  return provider !== "openai" || !/^(?:text-embedding-|dall-e-|gpt-image-|whisper-|tts-|omni-moderation-)/i.test(entry.id);
}

function routeMetadata(entry, provider) {
  const contextWindow = entry.limit?.context ?? entry.context_length ?? entry.context_window;
  const outputLimit = entry.limit?.output ?? entry.top_provider?.max_completion_tokens ?? entry.max_output_tokens;
  const capabilities = entry.capabilities;
  const reasoning = capabilities?.reasoning;
  const canonicalModel = typeof entry.canonical_id === "string" && entry.canonical_id.trim();
  const levels = Array.isArray(reasoning?.effort) ? [...reasoning.effort] : deepSeekEfforts(provider, entry.id) ?? [];
  if (levels.length && reasoning?.toggle === true) levels.push("none");
  const effortLevels = reasoning?.supported === false ? [] : reasoningEfforts(levels);
  const reasoningContent = entry.api?.["chat-completions"]?.compatibility?.reasoning_field === "reasoning_content";
  const input = entry.modalities?.input ?? entry.architecture?.input_modalities;
  const tools = capabilities?.tools?.supported ?? (
    Array.isArray(entry.supported_parameters) ? entry.supported_parameters.includes("tools") : undefined
  );
  const modelProvider = entry.api?.messages ? "anthropic" : entry.api?.["generate-content"] ? "google" : undefined;
  return {
    ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 && { contextWindow }),
    ...(Number.isSafeInteger(outputLimit) && outputLimit > 0 && { outputLimit }),
    ...(typeof tools === "boolean" && { supportsTools: tools }),
    ...(modelProvider && { modelProvider }),
    ...(Array.isArray(input) && { supportsImages: input.some((mime) => typeof mime === "string" && /^image(?:\/|$)/.test(mime)) }),
    ...(capabilities?.temperature === false && { supportsTemperature: false }),
    ...(capabilities?.top_p === false && { supportsTopP: false }),
    ...((effortLevels.length || reasoning?.supported === false) && { effortLevels }),
    ...(reasoningContent && { reasoningContent }),
    ...(canonicalModel && { canonicalModel }),
    ...(entry.go?.featured === true && { featured: true }),
  };
}

function discoveredAlias(connection, model, routes) {
  const prefix = connection.provider === "custom"
    ? `custom/${hash(connectionId(connection))}`
    : connection.provider;
  const candidate = `${prefix}/${model.toLowerCase()}`;
  if (/^[a-z0-9][a-z0-9._:/~-]{0,159}$/.test(candidate) && !routes.has(candidate)) return candidate;
  const name = model.toLowerCase().replace(/[^a-z0-9._:/~-]/g, "-").slice(0, 105);
  return `${prefix}/${name}~${hash(JSON.stringify([connectionId(connection), model]))}`;
}

export async function discoverModels(env = process.env, { fetchModels = fetch, warn = console.error } = {}) {
  const saved = listModels(env, { includeStarterModels: false });
  const routes = new Map(saved.map((model) => {
    const effortLevels = model.effortLevels ?? deepSeekEfforts(model.provider, model.model);
    return [model.id, { ...model, ...(effortLevels && { effortLevels }) }];
  }));
  const configured = new Map();
  function register(model) {
    const key = JSON.stringify([connectionId(model), model.model]);
    if (!configured.has(key)) configured.set(key, []);
    configured.get(key).push(model);
  }
  for (const model of saved) register(model);

  const connections = activeConnections(saved, env);
  const catalogs = await Promise.allSettled(connections.map((connection) => catalogEntries(connection, env, fetchModels)));
  for (const [index, catalog] of catalogs.entries()) {
    const connection = connections[index];
    const identity = connectionId(connection);
    if (catalog.status === "rejected") {
      const { hostname } = catalogUrl(connection);
      const reason = catalog.reason?.name === "TimeoutError" ? "request timed out" : catalog.reason?.message;
      warn(`agy-router: model discovery for ${connection.provider} (${hostname}) failed: ${reason || "request failed"}.`);
      if (connection.provider === "opencode-go" && connection.keyEnv === PROVIDERS["opencode-go"].keyEnv && !/^HTTP 40[13]$/.test(reason || "")) {
        for (const model of listModels(env)) {
          if (model.provider === "opencode-go" && !routes.has(model.id)) routes.set(model.id, model);
        }
      }
      continue;
    }
    for (const entry of catalog.value) {
      if (!isChatModel(entry, connection.provider)) continue;
      const properties = routeMetadata(entry, connection.provider);
      const existing = configured.get(JSON.stringify([identity, entry.id]));
      if (existing) {
        for (const model of existing) {
          routes.set(model.id, {
            ...model, ...properties,
            ...(model.effortLevels && { effortLevels: model.effortLevels }),
            maxOutput: Math.min(model.maxOutput, properties.outputLimit ?? Infinity),
          });
        }
        continue;
      }
      const model = {
        ...connection,
        ...properties,
        id: discoveredAlias(connection, entry.id, routes),
        model: entry.id,
        tokenField: entry.api?.responses && connection.provider === "opencode-go"
          ? "max_completion_tokens" : PROVIDERS[connection.provider]?.tokenField || "max_tokens",
        maxOutput: Math.min(DEFAULT_MAX_OUTPUT, properties.outputLimit ?? Infinity),
      };
      routes.set(model.id, model);
      register(model);
    }
  }
  return [...routes.values()].sort((a, b) => a.id.localeCompare(b.id));
}
