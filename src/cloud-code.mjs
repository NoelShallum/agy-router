import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { chatRequest, geminiResponse, geminiStream } from "./gemini-wire.mjs";
import { json, parseJson, readBody, RequestError } from "./http.mjs";

const GOOGLE_ORIGINS = new Set([
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
  "https://daily-cloudcode-pa.sandbox.googleapis.com",
]);
const MODEL_PREFIX = "agy-router-";
// Cloud Code pairs a selectable model key with an Antigravity model-profile enum.
// Prefer profiles with tool support when the live catalog uses their enum range.
const PROFILE_SLOTS = [408, 409, 410, 411, 412, 413, 420, 421, 429, 430, 431, 124, 317, 26, 35, 148];
const GENERATION = new Set(["generateContent", "streamGenerateContent", "countTokens"]);
const HOP_HEADERS = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
  "trailer", "transfer-encoding", "upgrade",
];

export function googleOrigin(value) {
  const endpoint = (value || GOOGLE_ORIGINS.values().next().value).replace(/\/$/, "");
  if (!GOOGLE_ORIGINS.has(endpoint)) {
    throw new Error("Signed-in routing requires CLOUD_CODE_URL to use an Antigravity Google endpoint.");
  }
  return endpoint;
}

export function cloudCodeModelId(id, effort) {
  const name = id.replace(/[^a-z0-9-]+/g, "-").slice(0, 64);
  const suffix = createHash("sha256").update(id).digest("hex").slice(0, 12);
  return `${MODEL_PREFIX}${name}-${suffix}${effort ? `-${effort}` : ""}`;
}

function placeholderSlot(value) {
  if (Number.isSafeInteger(value) && value >= 1000) return value - 1000;
  const match = typeof value === "string" && /^MODEL_PLACEHOLDER_M(\d+)$/.exec(value);
  return match ? Number(match[1]) : undefined;
}

function mergeCatalog(catalog, registry) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    throw new RequestError(502, "Google returned an unreadable model catalog.");
  }
  const native = catalog.models;
  if (!native || typeof native !== "object" || Array.isArray(native) ||
      (catalog.agentModelSorts && !Array.isArray(catalog.agentModelSorts))) return [];
  const occupied = new Set(Object.values(native).map((entry) => placeholderSlot(entry?.model)).filter(Number.isSafeInteger));
  const ceiling = [...occupied].reduce((largest, slot) => Math.max(largest, slot), -1);
  const assignments = new Map();
  for (const [id, slot] of registry.slots) {
    if (registry.routes.has(id) && slot <= ceiling && !occupied.has(slot)) {
      assignments.set(id, slot);
      occupied.add(slot);
    }
  }
  const limit = Math.min(ceiling + 1, occupied.size + registry.routes.size);
  const slots = [...new Set([...PROFILE_SLOTS, ...Array.from({ length: limit }, (_, index) => index)])]
    .filter((slot) => slot <= ceiling && !occupied.has(slot));
  const entries = {};
  for (const [id, route] of registry.routes) {
    if (Object.hasOwn(native, id)) continue;
    const slot = assignments.get(id) ?? slots.shift();
    if (slot === undefined) continue;
    assignments.set(id, slot);
    entries[id] = {
      model: `MODEL_PLACEHOLDER_M${slot}`,
      displayName: route.effort ? `${route.id} (${route.effort[0].toUpperCase()}${route.effort.slice(1)})` : route.id,
      maxTokens: route.contextWindow ?? Math.max(131072, route.maxOutput + 65536),
      maxOutputTokens: route.maxOutput,
      ...(route.supportsImages === true && { supportsImages: true }),
      tokenizerType: "LLAMA_WITH_SPECIAL",
      apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
      modelProvider: "MODEL_PROVIDER_GOOGLE",
    };
  }
  const ids = Object.keys(entries);
  registry.slots = assignments;
  if (ids.length < registry.routes.size) {
    console.error(`agy-router: Antigravity published ${ids.length} of ${registry.routes.size} external models to its signed-in picker. Use --gateway-only to browse external models.`);
  }
  catalog.models = { ...native, ...entries };

  // Keep the account's default, tiers, and picker groups. Add external IDs to
  // the existing sorts so they can be selected from the same conversation.
  const groups = (catalog.agentModelSorts || []).flatMap((sort) =>
    sort?.groups?.find((group) => Array.isArray(group?.modelIds)) || []);
  for (const group of groups) group.modelIds = [...new Set([...group.modelIds, ...ids])];
  if (!groups.length) {
    catalog.agentModelSorts = [{ displayName: "Models", groups: [{ modelIds: Object.keys(catalog.models) }] }];
  }
  return ids;
}

function addOrchestratorModels(experiments, externalIds) {
  const flags = experiments?.flags;
  if (!Array.isArray(flags) || externalIds.length === 0) return false;
  const flag = flags.find((entry) => entry?.name === "orchestrator-model-roles");
  if (!flag) return false;
  const field = typeof flag.stringValue === "string" ? "stringValue" : "string_value";
  let roles;
  try {
    roles = JSON.parse(flag[field]);
  } catch {
    return false;
  }
  let changed = false;
  for (const role of ["orchestrators", "executors"]) {
    const current = roles?.[role];
    // Existing role lists reflect the account's Orchestrator entitlement.
    if (!Array.isArray(current) || !current.length || current.some((id) => typeof id !== "string")) continue;
    for (const id of externalIds) {
      if (current.includes(id)) continue;
      current.push(id);
      changed = true;
    }
  }
  if (changed) flag[field] = JSON.stringify(roles);
  return changed;
}

function forwardedHeaders(source) {
  const headers = new Headers(source);
  const connection = headers.get("connection") || "";
  for (const name of [...HOP_HEADERS, ...connection.split(",").map((name) => name.trim()).filter(Boolean)]) {
    headers.delete(name);
  }
  headers.delete("content-length");
  headers.delete("host");
  return headers;
}

async function forwardGoogle(request, response, target, body, method, registry, fetchGoogle, refreshModels, signal) {
  const headers = forwardedHeaders(request.headers);
  headers.set("accept-encoding", "identity");
  const upstream = await fetchGoogle(target, {
    method: request.method,
    headers,
    ...(body && { body }),
    redirect: "error",
    signal,
  });
  let original;
  if (upstream.ok && upstream.body && (method === "fetchAvailableModels" || method === "listExperiments")) {
    const catalogBytes = await readBody(Readable.fromWeb(upstream.body), upstream.headers.get("content-length"));
    if (method === "fetchAvailableModels") {
      const catalog = parseJson(catalogBytes);
      if (refreshModels) {
        const next = await refreshModels();
        if (next !== registry.models) {
          registry.models = next;
          registry.routes = cloudCodeRoutes(next);
        }
      }
      registry.listed = mergeCatalog(catalog, registry);
      json(response, upstream.status, catalog);
      return;
    }
    try {
      const experiments = JSON.parse(catalogBytes);
      // The CLI can fetch experiments before its model catalog. It resolves
      // role IDs against the models available to the current session.
      const externalIds = (registry.listed ?? [])
        .filter((id) => registry.routes.get(id)?.supportsTools !== false);
      if (addOrchestratorModels(experiments, externalIds)) {
        json(response, upstream.status, experiments);
        return;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    original = catalogBytes;
  }
  const replyHeaders = forwardedHeaders(upstream.headers);
  // Fetch already decodes the upstream entity.
  replyHeaders.delete("content-encoding");
  replyHeaders.delete("set-cookie");
  replyHeaders.set("cache-control", "no-store");
  response.writeHead(upstream.status, Object.fromEntries(replyHeaders));
  if (original) response.end(original);
  else if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
  else response.end();
}

function cloudCodeRoutes(models) {
  return new Map(models.map((model) => [cloudCodeModelId(model.id, model.effort), model]));
}

export function createCloudCodeHandler(models, { origin, complete, fetchGoogle = fetch, refreshModels }) {
  const upstream = googleOrigin(origin);
  const registry = { models, routes: cloudCodeRoutes(models), slots: new Map() };
  return async (request, response, path) => {
    const pathname = path.split("?")[0];
    const rpc = /^\/v1internal:([a-zA-Z][a-zA-Z0-9]*)$/.exec(pathname)?.[1];
    const operation = /^\/v1internal\/operations\/[a-zA-Z0-9_./-]+$/.test(pathname) &&
      !pathname.split("/").some((segment) => segment === "." || segment === "..");
    if (!(rpc && request.method === "POST") && !(operation && request.method === "GET")) {
      throw new RequestError(404, "Unknown Antigravity API endpoint.");
    }
    if (!/^Bearer [^\s,]+$/i.test(request.headers.authorization || "")) {
      throw new RequestError(401, "Sign in with agy login.");
    }
    const controller = new AbortController();
    const disconnect = () => {
      if (!response.writableFinished) controller.abort();
    };
    response.once("close", disconnect);
    try {
      const body = rpc && await readBody(request);
      if (GENERATION.has(rpc)) {
        const envelope = parseJson(body, request.headers["content-encoding"]);
        const model = envelope?.model ?? envelope?.request?.model;
        const id = typeof model === "string" ? model.split("/").at(-1) : "";
        const route = registry.routes.get(id);
        if (route) {
          const input = envelope.request ?? envelope;
          if (rpc === "countTokens") {
            const bytes = Buffer.byteLength(JSON.stringify(input));
            json(response, 200, { totalTokens: Math.ceil(bytes / 4) });
            return;
          }
          const stream = rpc === "streamGenerateContent";
          const reply = await complete(chatRequest(input, stream), route, controller.signal);
          if (stream) {
            if (!reply.body || !reply.headers.get("content-type")?.includes("text/event-stream")) {
              await reply.body?.cancel();
              throw new RequestError(502, "The provider did not return a streaming completion.");
            }
            response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
            await pipeline(Readable.from(geminiStream(reply.body)), response);
          } else {
            json(response, 200, { response: geminiResponse(await reply.json()) });
          }
          return;
        }
        if (id.startsWith(MODEL_PREFIX)) throw new RequestError(404, "This external model is unavailable in the current session.");
      }
      await forwardGoogle(request, response, upstream + path, body, rpc, registry, fetchGoogle, refreshModels, controller.signal);
    } finally {
      response.off("close", disconnect);
    }
  };
}
