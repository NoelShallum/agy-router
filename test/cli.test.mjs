import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const entry = fileURLToPath(new URL("../bin/agy-router.mjs", import.meta.url));

function fixture(t, agy = process.execPath) {
  const home = mkdtempSync(path.join(os.tmpdir(), "agy-router-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    AGY_ROUTER_BIN_DIR: path.join(home, "bin directory"),
    AGY_ROUTER_CONFIG_DIR: path.join(home, "config"),
    AGY_ROUTER_AGY_BIN: agy,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1",
  };
  return {
    home, env,
    cli: (...args) => run(process.execPath, [entry, ...args], { cwd: home, env, timeout: 22000 }),
  };
}

test("the per-user launcher installs and lists routes from an isolated configuration", async (t) => {
  const { cli, env } = fixture(t);
  const launcher = path.join(env.AGY_ROUTER_BIN_DIR, process.platform === "win32" ? "agy-router.cmd" : "agy-router");
  assert.match((await cli("install", "--help")).stdout, /Usage: agy-router install/);
  assert.throws(() => readFileSync(launcher), { code: "ENOENT" });
  const installed = await cli("install");
  assert.ok(installed.stdout.includes(launcher));
  assert.match(readFileSync(launcher, "utf8"), /agy-router managed launcher/);
  await cli("add", "ollama", "qwen3");
  assert.match((await cli("routes")).stdout, /ollama\/qwen3.*ready/);
  if (process.platform !== "win32") {
    assert.match((await run(launcher, ["routes"], { env })).stdout, /ollama\/qwen3.*ready/);
  }
  assert.match((await cli("doctor")).stdout, /Antigravity CLI v\d+/);
  assert.match((await cli("uninstall", "--help")).stdout, /Usage: agy-router uninstall/);
  assert.match(readFileSync(launcher, "utf8"), /agy-router managed launcher/);
  await cli("uninstall");
  assert.throws(() => readFileSync(launcher), { code: "ENOENT" });
  assert.match((await cli("routes")).stdout, /ollama\/qwen3/);
  writeFileSync(launcher, "another program\n");
  await assert.rejects(cli("install"), /A different launcher already exists/);
  assert.equal(readFileSync(launcher, "utf8"), "another program\n");
});

test("launcher supplies only the session credential and retains the model routes", async (t) => {
  const { cli, home, env } = fixture(t);
  env.FIXTURE_PROVIDER_KEY = "fixture-provider-secret";
  env.AGY_LLM_GATEWAY_MODELS = "different-gateway";
  await cli("add", "custom", "provider-model", "--as", "fixture", "--base-url", "http://127.0.0.1:1", "--key-env", "FIXTURE_PROVIDER_KEY");
  const program = path.join(home, "inspect-env.mjs");
  writeFileSync(program, `
    import assert from "node:assert/strict";
    assert.equal(process.env.FIXTURE_PROVIDER_KEY, undefined);
    assert.equal(process.env.AGY_LLM_GATEWAY_MODELS, undefined);
    assert.equal(process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, "openai");
    const response = await fetch(process.env.AGY_LLM_GATEWAY_URL + "/v1/models", {
      headers: { authorization: "Bearer " + process.env.AGY_LLM_GATEWAY_API_KEY },
    });
    assert.equal(response.status, 200);
    console.log((await response.json()).data[0].id);
  `);
  assert.equal((await cli("--", program)).stdout.trim(), "fixture");
});

test("official Antigravity discovers a route and completes a tool turn", {
  skip: !process.env.AGY_ROUTER_TEST_BIN,
  timeout: 55000,
}, async (t) => {
  const { cli, home } = fixture(t, process.env.AGY_ROUTER_TEST_BIN);
  const log = [];
  const filename = path.join(home, "note.txt");
  const marker = "AGY_LOCAL_FILE_CONTENT";
  writeFileSync(filename, marker);
  const mock = createServer(async (request, response) => {
    let input = "";
    for await (const chunk of request) input += chunk;
    const body = JSON.parse(input);
    log.push(body);
    const result = body.messages.find((message) => message.role === "tool");
    const delta = result ? { content: "AGY_STANDALONE_OK" } : {
      role: "assistant",
      tool_calls: [{
        index: 0,
        id: "call_local_fixture",
        type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ Path: filename }) },
      }],
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [part, ending] of [[delta, null], [{}, result ? "stop" : "tool_calls"]]) {
      response.write(`data: ${JSON.stringify({
        id: "chatcmpl-local-fixture",
        created: 0,
        model: body.model,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: part, finish_reason: ending }],
      })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => new Promise((resolve) => {
    mock.close(resolve);
    mock.closeAllConnections();
  }));
  await cli("add", "custom", "fixture-upstream", "--as", "local/fixture", "--base-url", `http://127.0.0.1:${mock.address().port}/v1`);
  assert.match((await cli("models")).stdout, /local\/fixture/);
  const turn = await cli("--mode", "plan", "--model", "local/fixture", "--print-timeout", "12s", "-p", "Read the local note.");
  assert.match(turn.stdout, /AGY_STANDALONE_OK/);
  assert.equal(log[0].model, "fixture-upstream");
  assert.equal(log[0].max_tokens, 8192);
  assert.ok(log[0].tools.some((tool) => tool.function?.name === "read_file"));
  const outcome = log.at(-1).messages.find((message) => message.role === "tool");
  const invocation = log.at(-1).messages.find((message) => message.tool_calls?.length);
  assert.equal(outcome.tool_call_id, invocation.tool_calls[0].id);
  assert.match(JSON.stringify(outcome.content), new RegExp(marker));
});
