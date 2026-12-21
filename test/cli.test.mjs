import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { launchAntigravity } from "../src/antigravity.mjs";
import { cloudCodeModelId } from "../src/cloud-code.mjs";
import { chatRequest, geminiStream } from "../src/gemini-wire.mjs";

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

test("update fast-forwards the router checkout and runs the installed CLI updater", {
  skip: process.platform === "win32",
}, async (t) => {
  const { home, env } = fixture(t);
  const upstream = path.join(home, "upstream");
  const checkout = path.join(home, "checkout");
  const git = (...args) => run("git", args, { cwd: home, env });
  const commit = (message) => git("-C", upstream, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "commit", "-m", message);
  await git("init", "--initial-branch=main", upstream);
  const source = fileURLToPath(new URL("../", import.meta.url));
  for (const name of ["bin", "src", "package.json"]) {
    cpSync(path.join(source, name), path.join(upstream, name), { recursive: true });
  }
  await git("-C", upstream, "add", ".");
  await commit("initial fixture");
  await git("clone", upstream, checkout);
  writeFileSync(path.join(upstream, "updated.txt"), "new router revision");
  await git("-C", upstream, "add", "updated.txt");
  await commit("update fixture");

  const program = path.join(home, "fake-agy");
  writeFileSync(program, "#!/usr/bin/env node\nconsole.log('agy ' + process.argv[2]);\n", { mode: 0o700 });
  env.AGY_ROUTER_AGY_BIN = program;
  const router = path.join(checkout, "bin", "agy-router.mjs");
  const update = () => run(process.execPath, [router, "update"], { cwd: home, env, timeout: 10000 });
  writeFileSync(path.join(checkout, "dirty.txt"), "local work");
  await assert.rejects(update(), /Commit or stash changes/);
  assert.throws(() => readFileSync(path.join(checkout, "updated.txt")), { code: "ENOENT" });
  rmSync(path.join(checkout, "dirty.txt"));
  assert.match((await update()).stdout, /agy update/);
  assert.equal(readFileSync(path.join(checkout, "updated.txt"), "utf8"), "new router revision");
});

test("launcher supplies only the session credential and retains the model routes", async (t) => {
  const { cli, home, env } = fixture(t);
  env.FIXTURE_PROVIDER_KEY = "fixture-provider-secret";
  env.AGY_LLM_GATEWAY_MODELS = "different-gateway";
  env.AGY_LLM_GATEWAY_TIER_PRO = "fixture";
  await cli("add", "custom", "provider-model", "--as", "fixture", "--base-url", "http://127.0.0.1:1", "--key-env", "FIXTURE_PROVIDER_KEY");
  const program = path.join(home, "inspect-env.mjs");
  writeFileSync(program, `
    import assert from "node:assert/strict";
    assert.equal(process.env.FIXTURE_PROVIDER_KEY, undefined);
    assert.equal(process.env.AGY_LLM_GATEWAY_MODELS, undefined);
    assert.equal(process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, "openai");
    assert.equal(process.env.AGY_LLM_GATEWAY_TIER_PRO, "openai/fixture");
    const response = await fetch(process.env.AGY_LLM_GATEWAY_URL + "/v1/models", {
      headers: { authorization: "Bearer " + process.env.AGY_LLM_GATEWAY_API_KEY },
    });
    assert.equal(response.status, 200);
    console.log((await response.json()).data[0].id);
  `);
  assert.equal((await cli("--", program)).stdout.trim(), "openai/fixture");
});

test("a large gateway picker keeps distinct executor models available across providers", async (t) => {
  const { home, env } = fixture(t);
  const program = path.join(home, "read-picker.mjs");
  const catalog = path.join(home, "picker.json");
  writeFileSync(program, `
    import { writeFileSync } from "node:fs";
    const response = await fetch(process.env.AGY_LLM_GATEWAY_URL + "/v1/models", {
      headers: { authorization: "Bearer " + process.env.AGY_LLM_GATEWAY_API_KEY },
    });
    writeFileSync(${JSON.stringify(catalog)}, await response.text());
  `);
  const levels = ["none", "low", "medium", "high", "xhigh", "max"];
  const models = [
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `opencode-go/model-${index}`, model: `model-${index}`, provider: "opencode-go",
      supportsTools: true, featured: index < 6, effortLevels: levels,
    })),
    { id: "opencode-go/kimi", model: "kimi", provider: "opencode-go", supportsTools: true },
    { id: "opencode-go/variant", model: "variant", canonicalModel: "model-0", provider: "opencode-go", featured: true, effortLevels: levels },
    ...Array.from({ length: 29 }, (_, index) => ({
      id: `ollama-cloud/model-${index}`, model: `model-${index}`, provider: "ollama-cloud",
    })),
  ];
  models[0].canonicalModel = "model-0";
  assert.equal(await launchAntigravity([program], models, { env, gatewayOnly: true }), 0);
  const ids = JSON.parse(readFileSync(catalog)).data.map(({ id }) => id);
  const picks = ids.slice(0, 32);
  assert.ok(picks.includes("openai/opencode-go/kimi"));
  assert.ok(picks.includes("openai/ollama-cloud/model-10"));
  assert.ok(picks.includes("openai/opencode-go/model-0-high"));
  assert.ok(ids.includes("openai/ollama-cloud/model-28"));
  assert.equal(new Set(ids).size, ids.length);
});

test("a signed-in launcher selects the local Cloud Code router with the requested external model", {
  skip: process.platform === "win32",
}, async (t) => {
  const { cli, home, env } = fixture(t);
  const program = path.join(home, "signed-in-agy.mjs");
  writeFileSync(program, `#!/usr/bin/env node
    import assert from "node:assert/strict";
    const args = process.argv.slice(2);
    if (args[0] === "--help") {
      console.log("  --no-server  Start an embedded Antigravity session");
    } else if (args[0] === "--version") {
      assert.fail("Routing must use CLI capabilities instead of the release number");
    } else if (args[0] === "login") {
      assert.equal(process.env.CLOUD_CODE_URL, undefined);
      assert.equal(process.env.FIXTURE_PROVIDER_KEY, undefined);
    } else {
      assert.equal(process.env.FIXTURE_PROVIDER_KEY, undefined);
      assert.equal(process.env.AGY_LLM_GATEWAY_URL, undefined);
      assert.ok(args.includes("--no-server"));
      assert.deepEqual(args.slice(1), ["--model", ${JSON.stringify(cloudCodeModelId("local/external"))}]);
      const url = new URL(process.env.CLOUD_CODE_URL);
      assert.equal(url.hostname, "127.0.0.1");
      assert.match(url.pathname, /^\\/session\\/[a-zA-Z0-9_-]+$/);
      const denial = await fetch(url.href + "/v1internal:fetchAvailableModels", { method: "POST" });
      assert.equal(denial.status, 401);
      console.log("signed-in routing selected");
    }
  `, { mode: 0o700 });
  env.AGY_ROUTER_AGY_BIN = program;
  delete env.CLOUD_CODE_URL;
  env.FIXTURE_PROVIDER_KEY = "fixture-external-key";
  await cli("add", "custom", "fixture", "--as", "local/external", "--base-url", "http://127.0.0.1:1", "--key-env", "FIXTURE_PROVIDER_KEY");
  assert.match((await cli("--model", "local/external")).stdout, /signed-in routing selected/);
  assert.equal((await cli("login", "--status")).stdout, "");
});

test("official Antigravity selects external effort and completes a tool turn with reasoning replay", {
  skip: !process.env.AGY_ROUTER_TEST_BIN,
  timeout: 55000,
}, async (t) => {
  const { cli, home } = fixture(t, process.env.AGY_ROUTER_TEST_BIN);
  const log = [];
  const filename = path.join(home, "note.txt");
  const marker = "AGY_LOCAL_FILE_CONTENT";
  writeFileSync(filename, marker);
  const mock = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        data: [{
          id: "fixture-upstream",
          capabilities: { reasoning: { supported: true, effort: ["low", "high"] } },
          api: { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } },
        }],
      }));
      return;
    }
    let input = "";
    for await (const chunk of request) input += chunk;
    const body = JSON.parse(input);
    log.push(body);
    const result = body.messages.find((message) => message.role === "tool");
    const delta = result ? { content: "AGY_STANDALONE_OK" } : {
      role: "assistant",
      reasoning_content: "fixture reasoning to replay",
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
  const chosen = ["--model", "local/fixture", "--effort", "high"];
  const effort = await cli(...chosen, "-p", "/effort", "--output-format", "json");
  assert.deepEqual(JSON.parse(effort.stdout).command.data, {
    adjustable: true, current: "high", available: ["low", "high"],
  });
  const turn = await cli("--mode", "plan", ...chosen, "--print-timeout", "12s", "-p", "Read the local note.");
  assert.match(turn.stdout, /AGY_STANDALONE_OK/);
  assert.equal(log[0].model, "fixture-upstream");
  assert.ok(log.every(({ reasoning_effort }) => reasoning_effort === "high"));
  assert.equal(log[0].max_tokens, 8192);
  assert.ok(log[0].tools.some((tool) => tool.function?.name === "read_file"));
  const outcome = log.at(-1).messages.find((message) => message.role === "tool");
  const invocation = log.at(-1).messages.find((message) => message.tool_calls?.length);
  assert.equal(outcome.tool_call_id, invocation.tool_calls[0].id);
  assert.equal(invocation.reasoning_content, "fixture reasoning to replay");
  assert.match(JSON.stringify(outcome.content), new RegExp(marker));
});

test("official Antigravity completes a tool turn through the Gemini wire adapter", {
  skip: !process.env.AGY_ROUTER_TEST_BIN,
  timeout: 35000,
}, async (t) => {
  const { home, env } = fixture(t, process.env.AGY_ROUTER_TEST_BIN);
  const model = "gemini-wire-fixture";
  const note = path.join(home, "note.txt");
  writeFileSync(note, "GEMINI_WIRE_NOTE");
  const calls = [];
  const mock = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{
        name: "models/" + model,
        displayName: model,
        inputTokenLimit: 131072,
        outputTokenLimit: 8192,
        supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
      }] }));
      return;
    }
    if (request.url.includes(":countTokens")) {
      response.end('{"totalTokens":100}');
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    const chat = chatRequest(input.request ?? input, true);
    calls.push(chat);
    const outcome = chat.messages.find((message) => message.role === "tool");
    const delta = outcome ? { content: "GEMINI_WIRE_OK" } : {
      tool_calls: [{ index: 0, id: "call_wire_fixture", function: {
        name: "read_file", arguments: JSON.stringify({ Path: note }),
      } }],
    };
    const event = { choices: [{ delta, finish_reason: outcome ? "stop" : "tool_calls" }] };
    const upstream = new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    for await (const chunk of geminiStream(upstream.body)) {
      // The enterprise GenAI gateway carries the same Gemini message shape
      // without the Cloud Code response envelope.
      response.write(`data: ${JSON.stringify(JSON.parse(chunk.slice(6)).response)}\n\n`);
    }
    response.end();
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => new Promise((resolve) => {
    mock.close(resolve);
    mock.closeAllConnections();
  }));
  const turn = await run(process.env.AGY_ROUTER_TEST_BIN, [
    "--mode", "plan", "--model", model, "--print-timeout", "15s", "-p", "Read the local note.",
  ], {
    cwd: home,
    env: {
      ...env,
      AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${mock.address().port}`,
      AGY_LLM_GATEWAY_API_KEY: "fixture-key",
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
    },
    timeout: 22000,
  });
  assert.match(turn.stdout, /GEMINI_WIRE_OK/);
  assert.ok(calls[0].tools.some((tool) => tool.function.name === "read_file"));
  assert.match(calls.at(-1).messages.find((message) => message.role === "tool").content, /GEMINI_WIRE_NOTE/);
});
