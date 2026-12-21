import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { EFFORT_LEVELS, reasoningEfforts } from "./effort.mjs";

export const PROVIDERS = Object.freeze({
  anthropic: { baseUrl: "https://api.anthropic.com/v1", keyEnv: "ANTHROPIC_API_KEY" },
  deepseek: { baseUrl: "https://api.deepseek.com", keyEnv: "DEEPSEEK_API_KEY" },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyEnv: "GEMINI_API_KEY" },
  kimi: { baseUrl: "https://api.moonshot.ai/v1", keyEnv: "MOONSHOT_API_KEY" },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1" },
  "ollama-cloud": { baseUrl: "https://ollama.com/v1", keyEnv: "OLLAMA_API_KEY" },
  openai: { baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", tokenField: "max_completion_tokens" },
  "opencode-go": {
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    modelsUrl: "https://opencode.ai/inference/go/v1/models",
    keyEnv: "OPENCODE_GO_API_KEY",
  },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
});

const GO_STARTER_MODELS = ["deepseek-v4.1-flash", "deepseek-v4-pro"];
const ID_PATTERN = /^[a-z0-9][a-z0-9._:/~-]{0,159}$/;
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_MAX_OUTPUT = 8192;

export function modelsDirectory(env = process.env) {
  if (env.AGY_ROUTER_CONFIG_DIR) return path.resolve(env.AGY_ROUTER_CONFIG_DIR, "models");
  const configHome = process.platform === "win32"
    ? env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
    : env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.resolve(configHome, "agy-router", "models");
}

function normalizeModelId(value) {
  const id = typeof value === "string" ? value.toLowerCase() : "";
  if (!ID_PATTERN.test(id)) {
    throw new Error("Choose a model alias with 1–160 letters, numbers, or . _ : / ~ - characters.");
  }
  return id;
}

export function completionsEndpoint(baseUrl) {
  let endpoint;
  try {
    endpoint = new URL(baseUrl);
  } catch {
    throw new Error("Set a valid provider base URL.");
  }
  const loopback = endpoint.hostname === "localhost" || endpoint.hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new Error("Use HTTPS for hosted providers. Local endpoints can use loopback HTTP.");
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Use a base URL without credentials, a query, or a fragment. Set the API key in an environment variable.");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "");
  if (!endpoint.pathname.endsWith("/chat/completions")) {
    endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/chat/completions`;
  }
  return endpoint.href;
}

function normalizeModel(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("Expected a model configuration object.");
  }
  const { provider, model } = entry;
  const preset = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : undefined;
  if (!preset && provider !== "custom") {
    throw new Error("Unknown provider. Run agy-router providers for available presets.");
  }
  if (typeof model !== "string" || !model.trim() || /[\x00-\x1f\x7f]/.test(model)) {
    throw new Error("Enter the model ID published by your provider.");
  }
  if (preset && entry.baseUrl !== undefined) {
    throw new Error("Use the custom provider to configure a base URL.");
  }
  const keyEnv = entry.keyEnv ?? preset?.keyEnv;
  if (keyEnv !== undefined && (typeof keyEnv !== "string" || !KEY_PATTERN.test(keyEnv))) {
    throw new Error("Pass the environment variable name with --key-env.");
  }
  const maxOutput = entry.maxOutput ?? DEFAULT_MAX_OUTPUT;
  if (!Number.isSafeInteger(maxOutput) || maxOutput < 1) {
    throw new Error("--max-output must be a positive integer.");
  }
  const tokenField = entry.tokenField ?? preset?.tokenField ?? "max_tokens";
  if (tokenField !== "max_tokens" && tokenField !== "max_completion_tokens") {
    throw new Error("--token-field accepts max_tokens or max_completion_tokens.");
  }
  if (entry.effortLevels !== undefined && (
    !Array.isArray(entry.effortLevels) || !entry.effortLevels.length ||
    entry.effortLevels.some((level) => !EFFORT_LEVELS.includes(level))
  )) {
    throw new Error(`--effort-levels accepts a comma-separated list of ${EFFORT_LEVELS.join(", ")}.`);
  }
  const id = normalizeModelId(entry.id ?? `${provider}/${model}`);
  return {
    id, provider, model, keyEnv, maxOutput, tokenField,
    ...(entry.effortLevels && { effortLevels: reasoningEfforts(entry.effortLevels) }),
    endpoint: completionsEndpoint(preset?.baseUrl ?? entry.baseUrl),
    ...(provider === "custom" && { baseUrl: entry.baseUrl }),
  };
}

function modelPath(directory, id) {
  const key = createHash("sha256").update(id).digest("hex");
  return path.join(directory, `${key}.json`);
}

export function listModels(env = process.env, { includeStarterModels = true } = {}) {
  const directory = modelsDirectory(env);
  let files = [];
  try {
    files = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const models = new Map();
  if (includeStarterModels && env.OPENCODE_GO_API_KEY?.trim()) {
    for (const model of GO_STARTER_MODELS) {
      const entry = normalizeModel({ provider: "opencode-go", model });
      models.set(entry.id, entry);
    }
  }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const filename = path.join(directory, file.name);
    try {
      const model = normalizeModel(JSON.parse(readFileSync(filename, "utf8")));
      if (modelPath(directory, model.id) !== filename) {
        throw new Error("Use agy-router add to create or rename a model alias.");
      }
      models.set(model.id, model);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw new Error(`${filename}: ${error instanceof SyntaxError ? "Invalid JSON." : error.message}`);
    }
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function installModel(entry, { replace = false, env = process.env } = {}) {
  const model = normalizeModel(entry);
  const directory = modelsDirectory(env);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = modelPath(directory, model.id);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const { endpoint, ...settings } = model;
  try {
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    // Linking a complete file publishes a new route atomically and fails if
    // another process created that alias. A replacement affects one route.
    if (replace) renameSync(temporary, filename);
    else linkSync(temporary, filename);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`Model ${model.id} already exists. Use --replace to change it.`);
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  return model;
}

export function removeModel(alias, env = process.env) {
  const id = normalizeModelId(alias);
  try {
    unlinkSync(modelPath(modelsDirectory(env), id));
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`No configured model named ${id}.`);
    throw error;
  }
  return id;
}

export function modelKey(model, env = process.env) {
  return model.keyEnv ? env[model.keyEnv]?.trim() : undefined;
}
