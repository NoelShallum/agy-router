import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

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
  assert.ok(models.every((model) => model.endpoint === "https://opencode.ai/inference/go/v1/chat/completions"));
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
