import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { agyGatewayKey, callerBaseUrl, geminiBaseUrl } from "../src/caller-auth.mjs";
import { waitForRouterHealth } from "../src/router-health.mjs";
import { spawnableCommand } from "../src/spawnable-command.mjs";
import { openPort } from "./port-pool.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);
const callerKey = "test-agy-caller-key-with-sufficient-length";
const internalKey = "test-agy-gateway-key-with-sufficient-length";
const slug = "local/agy-fixture:latest";
const gatewayModel = "local-agy-fixture";

function fixture(t, binary = process.execPath) {
  const home = mkdtempSync(path.join(os.tmpdir(), "agy-router-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, "state");
  const launcher = path.join(home, process.platform === "win32" ? "agy-router.cmd" : "agy-router");
  mkdirSync(state);
  writeFileSync(path.join(state, "caller-secret"), `${callerKey}\n`, { mode: 0o600 });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, ".codex"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    MODEL_ROUTER_STATE_DIR: state,
    MODEL_ROUTER_AGY_LAUNCHER: launcher,
    MODEL_ROUTER_TARGET: "agy",
    MODEL_ROUTER_SKIP_SERVICE_MANAGER: "1",
    CODEX_ROUTER_CALLER_KEY: "",
    AGY_BIN: binary,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  const node = (script, ...args) => execFileSync(
    process.execPath,
    [path.join(root, "src", script), ...args],
    { cwd: home, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const launch = (...args) => {
    const command = spawnableCommand(launcher, args);
    const shellEnv = { ...env };
    for (const name of ["MODEL_ROUTER_AGY_LAUNCHER", "MODEL_ROUTER_STATE_DIR", "MODEL_ROUTER_PORT"]) {
      delete shellEnv[name];
    }
    return run(command.command, command.args, {
      cwd: home,
      env: shellEnv,
      ...command.options,
      timeout: 25_000,
    });
  };
  return { home, state, launcher, env, node, launch };
}

test("launcher install and removal are scoped and preserve a foreign launcher", async (t) => {
  const { home, launcher, env, node, launch } = fixture(t);
  const settings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
  const contents = '{ "theme": "test" }\n';
  mkdirSync(path.dirname(settings), { recursive: true });
  writeFileSync(settings, contents);
  env.AGY_LLM_GATEWAY_URL = "https://unrelated.example.test";
  env.AGY_LLM_GATEWAY_MODELS = "other-model";
  env.CODEX_ROUTER_CALLER_KEY = callerKey;
  env.NO_PROXY = "example.test";
  env.MODEL_ROUTER_PORT = "4567";

  const status = JSON.parse(node("agy-integration.mjs", "install"));
  assert.equal(status.installed, true);
  assert.equal(status.baseUrl, "http://127.0.0.1:4567/agy");
  assert.equal(node("target-integration.mjs", "installed-targets").trim(), "agy");
  const original = readFileSync(launcher, "utf8");
  assert.ok(!original.includes(callerKey));
  node("agy-integration.mjs", "install");
  assert.equal(readFileSync(launcher, "utf8"), original);
  if (process.platform !== "win32") assert.equal(statSync(launcher).mode & 0o777, 0o700);

  // Node serves as a fake agy binary and prints the environment and arguments
  // it received from the generated launcher.
  const script = path.join(home, "argv.cjs");
  writeFileSync(script, `console.log(JSON.stringify({
    url: process.env.AGY_LLM_GATEWAY_URL, key: process.env.AGY_LLM_GATEWAY_API_KEY,
    protocol: process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, models: process.env.AGY_LLM_GATEWAY_MODELS,
    parentCaller: process.env.CODEX_ROUTER_CALLER_KEY,
    bypass: process.env.NO_PROXY, args: process.argv.slice(2)
  }))`);
  const received = JSON.parse((await launch(script, "-p", "a prompt with spaces")).stdout);
  assert.deepEqual(received, {
    url: status.baseUrl,
    key: agyGatewayKey(callerKey),
    protocol: "genai",
    bypass: "example.test,localhost,127.0.0.1,::1",
    args: ["-p", "a prompt with spaces"],
  });
  assert.notEqual(received.key, callerKey);

  node("agy-integration.mjs", "uninstall");
  assert.equal(node("target-integration.mjs", "installed-targets").trim(), "");
  assert.equal(readFileSync(settings, "utf8"), contents);
  writeFileSync(launcher, "foreign launcher\n");
  assert.throws(() => node("agy-integration.mjs", "install"), /not a router-owned launcher/);
  assert.throws(() => node("agy-integration.mjs", "uninstall"), /not a router-owned launcher/);
  assert.equal(readFileSync(launcher, "utf8"), "foreign launcher\n");
});

test("scoped gateway discovery and streaming reach the shared provider path", { timeout: 60_000 }, async (t) => {
  const agy = process.env.AGY_ROUTER_TEST_BIN;
  const { home, state, env, node, launch } = fixture(t, agy);
  const fixtureFile = path.join(home, "read-fixture.txt");
  writeFileSync(fixtureFile, "AGY_FILE_READ_OK\n");
  const requestLog = [];
  const gateway = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requestLog.push({ authorization: request.headers.authorization, body });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const callReadTool = body.tools?.some((tool) => tool.name === "read_file") &&
      !body.input.some((item) => item.type === "function_call_output");
    const call = {
      type: "function_call", id: "fc_1", call_id: "call_fixture", name: "read_file",
      arguments: JSON.stringify({ Path: fixtureFile }), status: "completed",
    };
    const events = callReadTool ? [
      { type: "response.output_item.done", output_index: 0, item: call },
    ] : [
      { type: "response.output_text.delta", delta: "AGY_" },
      { type: "response.output_text.delta", delta: "ROUTED" },
    ];
    events.push({ type: "response.completed", response: {
      status: "completed", output: callReadTool ? [call] : [],
      usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
    } });
    for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => new Promise((resolve) => gateway.close(resolve)));

  const modelFile = path.join(state, "user-models.json");
  const selection = path.join(state, "enabled-providers.json");
  writeFileSync(modelFile, JSON.stringify({
    version: 1,
    models: [{
      slug, gatewayModel, upstreamModel: "agy-fixture:latest", provider: "local",
      listed: true, displayName: "AGY Fixture", description: "Local test fixture.", priority: 500,
      reasoningLevels: [{ effort: "high", description: "High effort" }], defaultEffort: "high",
      contextWindow: 32768, autoCompact: 28000, inputModalities: ["text"],
      compHash: "agy-fixture-v1",
    }],
  }));
  writeFileSync(selection, '{"version":1,"providers":["local"]}\n');
  const gatewayBase = `http://127.0.0.1:${gateway.address().port}`;
  const port = await openPort();
  Object.assign(env, {
    MODEL_ROUTER_PORT: String(port),
    CODEX_ROUTER_PORT: String(port),
    MODEL_ROUTER_USER_MODELS: modelFile,
    CODEX_ROUTER_CALLER_KEY: callerKey,
    CODEX_ROUTER_INTERNAL_KEY: internalKey,
    CODEX_ROUTER_GATEWAY_BASE_URL: `${gatewayBase}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `${gatewayBase}/health`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `${gatewayBase}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `${gatewayBase}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `${gatewayBase}/health`,
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "localhost,127.0.0.1",
  });
  const router = spawn(process.execPath, [path.join(root, "src", "router.mjs")], {
    cwd: home,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  router.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (router.exitCode === null && router.signalCode === null) {
      router.kill();
      await once(router, "exit");
    }
  });

  const origin = `http://127.0.0.1:${port}`;
  const health = await waitForRouterHealth({ target: "agy", url: `${origin}/health`, timeoutMs: 8_000 });
  assert.equal(health.ok, true, `${health.error}\n${stderr}`);
  const url = `${origin}/agy/v1beta/models`;
  const key = agyGatewayKey(callerKey);
  const authorized = { authorization: `Bearer ${key}` };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${callerKey}` } })).status, 401);
  const pathAuthUrl = callerBaseUrl(port, callerKey).replace(/\/v1$/, "/agy/v1beta/models");
  assert.equal((await fetch(pathAuthUrl)).status, 401);
  assert.equal((await fetch(`${origin}/v1/models`, { headers: authorized })).status, 401);
  assert.equal((await fetch(`${origin}/gemini/v1beta/models`, { headers: authorized })).status, 401);
  const { models } = await (await fetch(url, { headers: authorized })).json();
  assert.deepEqual(models.map((model) => model.name), [`models/${slug}`]);
  assert.equal(models[0].inputTokenLimit, 32768);
  assert.ok(models[0].outputTokenLimit > 0 && models[0].outputTokenLimit < models[0].inputTokenLimit);
  const legacy = await fetch(`${geminiBaseUrl(port, callerKey)}/v1beta/models`);
  assert.equal(legacy.status, 200);
  assert.deepEqual((await legacy.json()).models, []);

  const streamUrl = `${url}/${slug}:streamGenerateContent?alt=sse`;
  const body = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: "hello from AGY" }] }],
    tools: [{ functionDeclarations: [{
      name: "read_fixture", parameters: {
        type: "OBJECT",
        properties: { files: { type: "ARRAY", items: { type: "STRING", nullable: true } } },
      },
    }] }],
  });
  const headers = { ...authorized, "content-type": "application/json" };
  assert.equal((await fetch(streamUrl, { method: "POST", headers: { ...headers, origin: "https://example.test" }, body })).status, 403);
  const response = await fetch(streamUrl, { method: "POST", headers, body });
  assert.equal(response.status, 200, stderr);
  assert.match(await response.text(), /"text":"AGY_"[\s\S]*"text":"ROUTED"[\s\S]*"finishReason":"STOP"/);
  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0].authorization, `Bearer ${internalKey}`);
  assert.equal(requestLog[0].body.model, gatewayModel);
  assert.deepEqual(requestLog[0].body.tools[0].parameters, {
    type: "object",
    properties: { files: { type: "array", items: { type: ["string", "null"] } } },
  });

  if (agy) {
    const client = path.join(root, "bin", "model-router");
    const linux = process.platform === "linux";
    if (linux) await run(client, ["agy", "enable"], { cwd: home, env, timeout: 25_000 });
    else node("agy-integration.mjs", "install");
    const listed = await launch("models");
    assert.ok(listed.stdout.includes(slug), listed.stdout);
    const turn = await launch("--mode", "plan", "--print-timeout", "10s", "-p", "Read the fixture file.");
    assert.match(turn.stdout, /AGY_ROUTED/);
    const toolRequest = requestLog[1].body;
    assert.equal(toolRequest.model, gatewayModel);
    const parameters = toolRequest.tools.find((tool) => tool.name === "read_file").parameters;
    assert.equal(parameters.properties.Path.type, "string");
    const replayed = requestLog.at(-1).body.input;
    const invocation = replayed.find((item) => item.type === "function_call" && item.name === "read_file");
    const result = replayed.find((item) => item.type === "function_call_output");
    assert.ok(invocation, "agy replayed the request for the built-in tool");
    assert.ok(result, "agy returned the built-in file read result to the model");
    assert.equal(result.call_id, invocation.call_id);
    assert.match(result.output, /AGY_FILE_READ_OK/);
    if (linux) {
      const unit = path.join(env.XDG_CONFIG_HOME, "systemd", "user", "codex-router.service");
      writeFileSync(path.join(state, "dsh-models.json"), "{}\n");
      const disabled = await run(client, ["agy", "disable"], { cwd: home, env, timeout: 25_000 });
      assert.match(disabled.stdout, /shared|background service is still running for: dsh/i);
      assert.ok(statSync(unit).isFile());
      assert.equal(node("target-integration.mjs", "installed-targets").trim(), "dsh");
    }
  }
  writeFileSync(selection, '{"version":1,"providers":[]}\n');
  const after = await (await fetch(url, { headers: authorized })).json();
  assert.deepEqual(after.models, [], "discovery follows provider changes without republishing or restarting");
});
