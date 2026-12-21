import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { deepSeekEfforts, reasoningEfforts } from "./effort.mjs";
import { readBody } from "./http.mjs";
import { completionsEndpoint, listModels, modelKey, providerModelName, PROVIDERS } from "./models.mjs";
import { redactCredentials } from "./upstream-trace.mjs";

const NON_CHAT_TYPES = new Set([
  "audio", "decision", "embedding", "embeddings", "image", "moderation", "rerank", "speech", "transcription", "video",
]);
const DISCOVERY_TIMEOUT = 10000;
const REFRESH_MS = 60000;
const DEFAULT_MAX_OUTPUT = 8192;
const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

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
  let url = catalogUrl(connection);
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
      if (connection.provider === "gemini" && url.href !== GEMINI_MODELS_URL &&
          !seenCursors.size && [404, 405, 501].includes(response.status)) {
        url = new URL(GEMINI_MODELS_URL);
        delete headers.authorization;
        headers["x-goog-api-key"] = key;
        continue;
      }
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    const bytes = await readBody(Readable.fromWeb(response.body));
    let body;
    try {
      body = JSON.parse(bytes);
    } catch {
      throw new Error("the model list returned invalid JSON");
    }
    const geminiList = connection.provider === "gemini" && Array.isArray(body?.models);
    const page = geminiList ? body.models.filter((model) => Array.isArray(model?.supportedGenerationMethods) &&
      model.supportedGenerationMethods.includes("generateContent"))
      .map((model) => ({ id: model.name, context_window: model.inputTokenLimit, max_output_tokens: model.outputTokenLimit }))
      : body?.data;
    if (!Array.isArray(page)) throw new Error("the model list has no model array");
    entries.push(...page);
    const nextPage = geminiList ? body.nextPageToken : body.next_cursor;
    if (body.has_more !== true && !nextPage) return entries;
    const cursor = nextPage ?? body.last_id ?? page.at(-1)?.id;
    if (typeof cursor !== "string" || !cursor || seenCursors.has(cursor)) {
      throw new Error("the provider repeated or omitted a model list cursor");
    }
    seenCursors.add(cursor);
    const parameter = geminiList ? "pageToken" : body.next_cursor ? "cursor" : connection.provider === "anthropic" ? "after_id" : "after";
    url.searchParams.set(parameter, cursor);
  }
}

function isChatModel(entry, provider) {
  if (typeof entry?.id !== "string" || !entry.id.trim() || /[\x00-\x1f\x7f]/.test(entry.id)) return false;
  if (NON_CHAT_TYPES.has(entry.type)) return false;
  const output = entry.modalities?.output ?? entry.architecture?.output_modalities;
  if (Array.isArray(output) && output.length && !output.includes("text")) return false;
  if (provider === "gemini" && /^(?:gemini-embedding-|embedding-|text-embedding-)/i.test(entry.id)) return false;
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

function discoveredAlias(connection, model, taken) {
  const prefix = connection.provider === "custom"
    ? `custom/${hash(connectionId(connection))}`
    : connection.provider;
  const candidate = `${prefix}/${model.toLowerCase()}`;
  if (/^[a-z0-9][a-z0-9._:/~-]{0,159}$/.test(candidate) && !taken.has(candidate)) return candidate;
  const name = model.toLowerCase().replace(/[^a-z0-9._:/~-]/g, "-").slice(0, 105);
  return `${prefix}/${name}~${hash(JSON.stringify([connectionId(connection), model]))}`;
}

export async function discoverModels(env = process.env, {
  fetchModels = fetch, warn = console.error, cached = new Map(), aliases = new Map(), saved = listModels(env),
} = {}) {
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

  const taken = new Set([...routes.keys(), ...aliases.values()]);
  const connections = activeConnections(saved, env);
  const catalogs = await Promise.allSettled(connections.map((connection) => catalogEntries(connection, env, fetchModels)));
  for (const [index, catalog] of catalogs.entries()) {
    const connection = connections[index];
    const identity = connectionId(connection);
    const key = modelKey(connection, env);
    let entries;
    if (catalog.status === "rejected") {
      const { hostname } = catalogUrl(connection);
      const reason = catalog.reason?.name === "TimeoutError" ? "request timed out" : catalog.reason?.message;
      warn(`agy-router: model discovery for ${connection.provider} (${hostname}) failed: ${redactCredentials(reason || "request failed", [key])}.`);
      const previous = cached.get(identity);
      if ([401, 403].includes(catalog.reason?.status) || previous?.key !== key) cached.delete(identity);
      entries = cached.get(identity)?.entries ?? [];
    } else {
      entries = catalog.value;
      cached.set(identity, { key, entries });
    }
    for (const item of entries) {
      if (typeof item?.id !== "string") continue;
      const entry = { ...item, id: providerModelName(connection.provider, item.id) };
      if (!isChatModel(entry, connection.provider)) continue;
      const properties = routeMetadata(entry, connection.provider);
      const key = JSON.stringify([identity, entry.id]);
      const existing = configured.get(key);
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
      const id = aliases.get(key) ?? discoveredAlias(connection, entry.id, taken);
      aliases.set(key, id);
      taken.add(id);
      const model = {
        ...connection,
        ...properties,
        id,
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

export function modelDiscovery(env = process.env, { refreshMs = REFRESH_MS, ...options } = {}) {
  const cached = new Map();
  const aliases = new Map();
  const saved = listModels(env);
  let models;
  let refreshAfter = 0;
  let pending;
  return () => {
    if (pending) return pending;
    if (models && Date.now() < refreshAfter) return Promise.resolve(models);
    pending = discoverModels(env, { ...options, cached, aliases, saved }).then((next) => {
      refreshAfter = Date.now() + refreshMs;
      models = next;
      return models;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
