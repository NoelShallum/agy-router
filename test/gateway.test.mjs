import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startGateway } from "../src/gateway.mjs";

async function mockProvider(t, handler) {
  const calls = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const call = { headers: request.headers, path: request.url, body: JSON.parse(body) };
    calls.push(call);
    handler(response, call);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { calls, endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions` };
}

function post(gateway, body, headers = {}) {
  return fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${gateway.key}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("gateway discovers aliases and routes each model with its own credential", async (t) => {
  const respond = (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"choices":[{"message":{"role":"assistant","content":"ok"}}]}');
  };
  const first = await mockProvider(t, respond);
  const second = await mockProvider(t, respond);
  const gateway = await startGateway([
    { id: "one", model: "upstream-one", provider: "custom", endpoint: first.endpoint, key: "provider-one", maxOutput: 8192, tokenField: "max_tokens" },
    { id: "two", model: "upstream-two", provider: "openai", endpoint: second.endpoint, key: "provider-two", maxOutput: 2000, tokenField: "max_completion_tokens" },
  ]);
  t.after(gateway.close);

  const headers = { authorization: `Bearer ${gateway.key}` };
  assert.equal((await fetch(`${gateway.url}/v1/models`)).status, 401);
  const catalog = await (await fetch(`${gateway.url}/v1/models`, { headers })).json();
  assert.deepEqual(catalog.data.map(({ id }) => id), ["one", "two"]);
  const messages = [{ role: "user", content: "test" }];
  assert.equal((await post(gateway, { model: "unknown", messages })).status, 404);
  assert.equal((await post(gateway, { model: "one", messages }, { origin: "https://example.test" })).status, 403);
  assert.equal((await post(gateway, { model: "one", messages }, { authorization: "Bearer other" })).status, 401);
  assert.equal(first.calls.length + second.calls.length, 0);

  const tools = [{ type: "function", function: { name: "read_file" } }];
  const firstResponse = await post(gateway, { model: "one", messages, tools, max_completion_tokens: 65535 });
  assert.equal((await firstResponse.json()).choices[0].message.content, "ok");
  assert.deepEqual(first.calls[0].body, { model: "upstream-one", messages, tools, max_tokens: 8192 });
  assert.equal(first.calls[0].headers.authorization, "Bearer provider-one");

  const secondResponse = await post(gateway, { model: "two", messages, max_tokens: 900 });
  await secondResponse.text();
  assert.deepEqual(second.calls[0].body, { model: "upstream-two", messages, max_completion_tokens: 900 });
  assert.equal(second.calls[0].headers.authorization, "Bearer provider-two");
});

test("a gateway refresh serves new provider models without rebinding existing aliases", async (t) => {
  const provider = await mockProvider(t, (response) => {
    response.writeHead(200, { "content-type": "application/json" }).end('{"choices":[]}');
  });
  const route = {
    id: "original", model: "provider-original", provider: "custom",
    endpoint: provider.endpoint, maxOutput: 8192, tokenField: "max_tokens",
  };
  let snapshot = { models: [route] };
  const gateway = await startGateway(snapshot.models, { refreshCatalog: async () => snapshot });
  t.after(gateway.close);
  const headers = { authorization: `Bearer ${gateway.key}` };
  const list = async () => (await (await fetch(`${gateway.url}/v1/models`, { headers })).json()).data;
  assert.deepEqual((await list()).map(({ id }) => id), ["original"]);
  snapshot = { models: [
    { ...route, model: "unexpected-replacement" },
    { ...route, id: "new-model", model: "provider-new" },
  ] };
  assert.deepEqual((await list()).map(({ id }) => id), ["new-model"]);
  assert.equal((await post(gateway, { model: "original", messages: [] })).status, 404);
  const answer = await post(gateway, { model: "new-model", messages: [] });
  assert.equal(answer.status, 200);
  await answer.json();
  assert.equal(provider.calls[0].body.model, "provider-new");
});

test("gateway streams responses before the provider finishes", { timeout: 10000 }, async (t) => {
  let finish;
  const provider = await mockProvider(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"delta":"first"}\n\n');
    finish = () => response.end("data: [DONE]\n\n");
  });
  const gateway = await startGateway([{
    id: "local", model: "model", provider: "custom", endpoint: provider.endpoint,
    maxOutput: 8192, tokenField: "max_tokens",
  }]);
  t.after(gateway.close);
  const response = await post(gateway, { model: "local", messages: [], stream: true });
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.match(decoder.decode(first.value), /"first"/);
  finish();
  let remaining = "";
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    remaining += decoder.decode(next.value, { stream: true });
  }
  assert.match(remaining, /\[DONE\]/);
  assert.equal(provider.calls[0].headers.authorization, undefined);
});

test("gateway preserves provider status and protects credentials from echoed errors", async (t) => {
  const provider = await mockProvider(t, (response) => {
    response.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
    response.end('{"error":{"message":"echoed-provider-key"}}');
  });
  const gateway = await startGateway([{
    id: "remote", model: "model", provider: "deepseek", endpoint: provider.endpoint,
    key: "echoed-provider-key", maxOutput: 8192, tokenField: "max_tokens",
  }]);
  t.after(gateway.close);
  const response = await post(gateway, { model: "remote", messages: [], reasoning_effort: "high" });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "30");
  assert.doesNotMatch(await response.text(), /echoed-provider-key/);
  assert.deepEqual(provider.calls[0].body.thinking, { type: "disabled" });
  assert.equal(provider.calls[0].body.reasoning_effort, undefined);
});

test("OpenCode Go gets the router identity and a stable session ID", async (t) => {
  const provider = await mockProvider(t, (response) => {
    response.writeHead(200, { "content-type": "application/json" }).end('{"choices":[]}');
  });
  const gateway = await startGateway([{
    id: "flash", model: "deepseek-v4.1-flash", provider: "opencode-go",
    endpoint: provider.endpoint, key: "test-go-key", maxOutput: 8192, tokenField: "max_tokens",
  }]);
  t.after(gateway.close);
  for (const messages of [[{ role: "user", content: "hello" }], [{ role: "user", content: "follow up" }]]) {
    const response = await post(gateway, { model: "flash", messages });
    assert.equal(response.status, 200);
    await response.text();
  }
  const [first, second] = provider.calls;
  assert.match(first.headers["user-agent"], /^agy-router\//);
  assert.ok(first.headers["x-opencode-session"]);
  assert.equal(second.headers["x-opencode-session"], first.headers["x-opencode-session"]);
  assert.equal(first.headers.authorization, "Bearer test-go-key");
  assert.deepEqual(second.body.thinking, { type: "disabled" });
});

test("DeepSeek effort variants select thinking and replay previous assistant reasoning", async (t) => {
  const provider = await mockProvider(t, (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{
      message: { role: "assistant", content: "first answer", reasoning_content: "fixture reasoning" },
    }] }));
  });
  const model = {
    id: "flash", model: "deepseek-v4.1-flash", provider: "opencode-go",
    endpoint: provider.endpoint, maxOutput: 8192, tokenField: "max_tokens", effortLevels: ["low", "max"],
  };
  const gateway = await startGateway([model, { ...model, gatewayId: "openai/flash-low", effort: "low" }]);
  t.after(gateway.close);

  const first = { role: "user", content: "first question" };
  const answer = { role: "assistant", content: "first answer" };
  const next = { role: "user", content: "follow up" };
  const complete = async (modelId, messages) => {
    const response = await post(gateway, { model: modelId, messages });
    assert.equal(response.status, 200);
    await response.json();
  };
  await complete("openai/flash-low", [first]);
  await complete("openai/flash-low", [first, answer, next]);
  await complete("flash", [first, answer, next]);

  assert.equal(provider.calls[1].body.reasoning_effort, "low");
  assert.deepEqual(provider.calls[1].body.thinking, { type: "enabled" });
  assert.equal(provider.calls[1].body.messages[1].reasoning_content, "fixture reasoning");
  assert.deepEqual(provider.calls[2].body.thinking, { type: "disabled" });
  assert.equal(provider.calls[2].body.messages[1].reasoning_content, undefined);
});

test("a private trace records the exact external JSON and the redacted provider validation failure", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "agy-router-trace-"));
  let gateway;
  t.after(async () => {
    await gateway?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const traceFile = join(directory, "upstream.jsonl");
  const key = "private-fixture-provider-key";
  const provider = await mockProvider(t, (response) => {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Invalid schema: maxItems must be an integer. " + key } }));
  });
  gateway = await startGateway([{
    id: "trace-model", model: "fixture-upstream", endpoint: provider.endpoint,
    provider: "custom", key, maxOutput: 8192, tokenField: "max_tokens",
  }], { traceFile });
  const response = await post(gateway, { model: "trace-model", messages: [{ role: "user", content: "test" }] });
  assert.equal(response.status, 400);
  const message = (await response.json()).error.message;
  assert.match(message, /maxItems must be an integer/);
  assert.doesNotMatch(message, /private-fixture-provider-key/);
  const contents = readFileSync(traceFile, "utf8");
  assert.doesNotMatch(contents, /private-fixture-provider-key|authorization/);
  const [sent, received] = contents.trim().split("\n").map(JSON.parse);
  assert.equal(sent.event, "request");
  assert.equal(sent.body, JSON.stringify(provider.calls[0].body));
  assert.equal(received.id, sent.id);
  assert.equal(received.status, 400);
  assert.match(received.body, /maxItems must be an integer/);
  if (process.platform !== "win32") assert.equal(statSync(traceFile).mode & 0o777, 0o600);
});
