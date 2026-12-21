import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { discoverModels } from "../src/discovery.mjs";
import { installModel, listModels, modelKey, modelsDirectory, removeModel } from "../src/models.mjs";

function environment(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "agy-router-models-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { AGY_ROUTER_CONFIG_DIR: directory, OPENROUTER_API_KEY: "fixture-provider-key" };
}

test("an OpenCode Go key adds DeepSeek models without a configuration file", (t) => {
  const env = { ...environment(t), OPENCODE_GO_API_KEY: "fixture-go-key" };
  const models = listModels(env);
  assert.deepEqual(new Set(models.map(({ id }) => id)), new Set([
    "opencode-go/deepseek-v4.1-flash",
    "opencode-go/deepseek-v4-pro",
  ]));
  assert.ok(models.every((model) => model.endpoint === "https://opencode.ai/inference/go/openai/v1/chat/completions"));
  assert.ok(models.every((model) => modelKey(model, env) === "fixture-go-key"));
  assert.equal(existsSync(modelsDirectory(env)), false);
  assert.deepEqual(listModels({ ...env, OPENCODE_GO_API_KEY: "" }), []);
});

test("route files store model settings and key variable names", (t) => {
  const env = environment(t);
  const route = installModel({ provider: "openrouter", model: "anthropic/claude-example", id: "Claude" }, { env });
  assert.equal(route.id, "claude");
  assert.equal(route.endpoint, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(modelKey(route, env), "fixture-provider-key");
  assert.deepEqual(listModels(env), [route]);
  const directory = modelsDirectory(env);
  const [file] = readdirSync(directory);
  const settings = readFileSync(path.join(directory, file), "utf8");
  assert.match(settings, /OPENROUTER_API_KEY/);
  assert.doesNotMatch(settings, /fixture-provider-key|chat\/completions/);
});

test("new routes cannot replace an alias accidentally", (t) => {
  const env = environment(t);
  const original = { provider: "ollama", model: "first", id: "local" };
  const updated = { ...original, model: "second" };
  installModel(original, { env });
  installModel({ provider: "ollama", model: "other" }, { env });
  assert.throws(() => installModel(updated, { env }), /already exists/);
  assert.equal(listModels(env)[0].model, "first");
  installModel(updated, { replace: true, env });
  assert.deepEqual(listModels(env).map(({ model }) => model), ["second", "other"]);
  assert.equal(removeModel("LOCAL", env), "local");
  assert.deepEqual(listModels(env).map(({ id }) => id), ["ollama/other"]);
});

test("custom routes accept loopback HTTP and reject URLs carrying credentials", (t) => {
  const env = environment(t);
  const custom = { provider: "custom", model: "model" };
  const route = installModel({ ...custom, baseUrl: "http://127.0.0.1:8080/v1/chat/completions" }, { env });
  assert.equal(route.endpoint, "http://127.0.0.1:8080/v1/chat/completions");
  for (const baseUrl of [
    "http://example.test/v1",
    "https://user:password@example.test/v1",
    "https://example.test/v1?key=example",
    "file:///tmp/endpoint",
  ]) {
    assert.throws(() => installModel({ ...custom, baseUrl }, { env }), /HTTPS|credentials/);
  }
  assert.throws(() => installModel({ ...custom, baseUrl: "https://example.test", maxOutput: 0 }, { env }), /positive integer/);
  assert.throws(() => installModel({ provider: "openai", model: "test", baseUrl: "https://custom.example.test" }, { env }), /custom provider/);
});

test("connected providers discover the full chat catalog and retain model capabilities", async (t) => {
  const env = {
    ...environment(t),
    OPENROUTER_API_KEY: "",
    OPENCODE_GO_API_KEY: "fixture-go-key",
    OLLAMA_API_KEY: "fixture-ollama-key",
  };
  const go = [
    {
      id: "gpt-6-luna",
      canonical_id: "openai/gpt-6-luna",
      type: "chat",
      api: { responses: {} },
      limit: { context: 1050000, output: 128000 },
      modalities: { input: ["text", "image/png"], output: ["text"] },
      capabilities: {
        tools: { supported: true },
        reasoning: { supported: true, effort: ["max", "high", "low", "unrecognized"] },
        temperature: false,
      },
    },
    ...Array.from({ length: 31 }, (_, index) => ({ id: `go-chat-${index}`, type: "chat" })),
    { id: "embed-example", type: "embedding" },
    { id: "decision-example", type: "decision" },
  ];
  const ollama = Array.from({ length: 29 }, (_, index) => ({ id: `cloud-chat:${index}` }));
  const models = await discoverModels(env, {
    fetchModels: async (url, options) => {
      assert.equal(options.redirect, "error");
      if (url.href === "https://opencode.ai/inference/go/v1/models") {
        assert.equal(options.headers.authorization, "Bearer fixture-go-key");
        return Response.json({ data: go });
      }
      assert.equal(url.href, "https://ollama.com/v1/models");
      assert.equal(options.headers.authorization, "Bearer fixture-ollama-key");
      return Response.json({ data: ollama });
    },
    warn: assert.fail,
  });
  assert.equal(models.length, 61);
  assert.deepEqual(new Set(models.filter(({ provider }) => provider === "opencode-go").map(({model}) => model)),
    new Set(go.filter(({type}) => type === "chat").map(({id}) => id)));
  const gpt = models.find(({ id }) => id === "opencode-go/gpt-6-luna");
  assert.equal(gpt.endpoint, "https://opencode.ai/inference/go/openai/v1/chat/completions");
  assert.equal(gpt.tokenField, "max_completion_tokens");
  assert.equal(gpt.canonicalModel, "openai/gpt-6-luna");
  assert.equal(gpt.contextWindow, 1050000);
  assert.equal(gpt.supportsTools, true);
  assert.equal(gpt.supportsImages, true);
  assert.equal(gpt.supportsTemperature, false);
  assert.deepEqual(gpt.effortLevels, ["low", "high", "max"]);
  assert.equal(existsSync(modelsDirectory(env)), false);
});

test("custom catalog pages use the configured origin and preserve saved aliases", async (t) => {
  const env = { ...environment(t), OPENROUTER_API_KEY: "", CUSTOM_API_KEY: "fixture-custom" };
  const entry = installModel({
    provider: "custom",
    model: "vendor:first",
    id: "custom-first",
    baseUrl: "https://example.test/tenant/v1",
    keyEnv: "CUSTOM_API_KEY",
    maxOutput: 1200,
    effortLevels: ["max", "low"],
  }, { env });
  const called = [];
  const found = await discoverModels(env, {
    fetchModels: async (url, options) => {
      assert.equal(options.headers.authorization, "Bearer fixture-custom");
      called.push(url.href);
      if (url.searchParams.get("after") === "vendor:first") {
        return Response.json({ data: [{ id: "vendor:second", capabilities: { tools: { supported: false } } }] });
      }
      return Response.json({
        data: [{ id: "vendor:first", context_window: 16000, capabilities: { reasoning: { effort: ["high"] } } }],
        has_more: true,
      });
    },
    warn: assert.fail,
  });
  assert.deepEqual(called, ["https://example.test/tenant/v1/models", "https://example.test/tenant/v1/models?after=vendor%3Afirst"]);
  assert.deepEqual(found.find(({ id }) => id === entry.id), { ...entry, contextWindow: 16000 });
  assert.deepEqual(entry.effortLevels, ["low", "max"]);
  const second = found.find(({ model }) => model === "vendor:second");
  assert.match(second.id, /^custom\/[a-f0-9]{12}\/vendor:second$/);
  assert.equal(second.supportsTools, false);
  assert.equal(second.endpoint, entry.endpoint);
  assert.deepEqual(listModels(env), [entry]);
});

test("failed catalog discovery leaves local routes and fallback models usable", async (t) => {
  const env = { ...environment(t), OPENROUTER_API_KEY: "", OPENCODE_GO_API_KEY: "fixture-go-key" };
  installModel({ provider: "ollama", model: "local-example" }, { env });
  const warnings = [];
  const models = await discoverModels(env, {
    fetchModels: async () => Response.json({}, { status: 503 }),
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(new Set(models.map(({ id }) => id)), new Set([
    "ollama/local-example", "opencode-go/deepseek-v4.1-flash", "opencode-go/deepseek-v4-pro",
  ]));
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((message) => message.includes("HTTP 503")));
});
