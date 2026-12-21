import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { cloudCodeModelId } from "../src/cloud-code.mjs";
import { startGateway } from "../src/gateway.mjs";

const nativeModel = "gemini-4-neon";
const externalModel = "opencode-go/deepseek-v4.1-flash";
const externalPro = "opencode-go/deepseek-v4-pro";
const upstreamGoogle = "https://daily-cloudcode-pa.googleapis.com";

test("one signed-in catalog routes native, external, and tool turns with separate credentials", async (t) => {
  const calls = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push({ headers: request.headers, body });
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "DeepSeek reply" }, finish_reason: "stop" }] }));
      return;
    }
    const events = [
      { choices: [{ delta: { content: "Checking " } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: '{"Path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"note.txt"}' } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 13, completion_tokens: 6, total_tokens: 19 } },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise((resolve) => {
    provider.close(resolve);
    provider.closeAllConnections();
  }));

  const catalog = {
    models: { [nativeModel]: { model: "MODEL_PLACEHOLDER_M408", displayName: "Gemini Neon", quotaInfo: { remainingFraction: 0.5 } } },
    tieredModelIds: { pro: nativeModel },
    agentModelSorts: [{ groups: [{ modelIds: [nativeModel] }] }],
  };
  const experiments = {
    flags: [
      { name: "keep-native-setting", boolValue: true },
      {
        name: "orchestrator-model-roles",
        stringValue: JSON.stringify({ orchestrators: [nativeModel], executors: ["gemini-4-helium"], extra: "keep" }),
      },
    ],
  };
  const googleCalls = [];
  const googleReply = 'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Gemini reply"}]}}]}}\n\n';
  const flash = {
    id: externalModel,
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    key: "fixture-go-key",
    endpoint: `http://127.0.0.1:${provider.address().port}/v1/chat/completions`,
    maxOutput: 8192,
    tokenField: "max_tokens",
  };
  const gateway = await startGateway([flash, {
    ...flash,
    id: externalPro,
    model: "deepseek-v4-pro",
    key: "fixture-pro-key",
  }], {
    cloudCodeOrigin: upstreamGoogle,
    fetchGoogle: async (url, options) => {
      googleCalls.push({ url, ...options });
      if (url.endsWith(":fetchAvailableModels")) return Response.json(catalog);
      if (url.endsWith(":listExperiments")) return Response.json(experiments);
      return new Response(googleReply, { headers: { "content-type": "text/event-stream" } });
    },
  });
  t.after(() => gateway.close());
  const headers = { authorization: "Bearer fixture-google-oauth", "content-type": "application/json", "x-goog-user-project": "mock-project" };
  function call(method, body, additionalHeaders = {}) {
    return fetch(`${gateway.cloudCodeUrl}/v1internal:${method}`, {
      method: "POST",
      headers: { ...headers, ...additionalHeaders },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  }

  const listed = await (await call("fetchAvailableModels", {})).json();
  const id = cloudCodeModelId(externalModel);
  const proId = cloudCodeModelId(externalPro);
  assert.deepEqual(listed.models[nativeModel], catalog.models[nativeModel]);
  assert.deepEqual(listed.tieredModelIds, catalog.tieredModelIds);
  assert.deepEqual(listed.agentModelSorts[0].groups[0].modelIds, [nativeModel, id, proId]);
  assert.match(listed.models[id].model, /^MODEL_PLACEHOLDER_M\d+$/);
  assert.notEqual(listed.models[id].model, listed.models[nativeModel].model);
  assert.equal(listed.models[id].displayName, externalModel);
  const roles = await (await call("listExperiments", {})).json();
  assert.deepEqual(roles.flags[0], experiments.flags[0]);
  assert.deepEqual(JSON.parse(roles.flags[1].stringValue), {
    orchestrators: [nativeModel, id, proId],
    executors: ["gemini-4-helium", id, proId],
    extra: "keep",
  });

  const history = [{ role: "user", parts: [{ text: "Read the note." }] }];
  const nativeBody = gzipSync(JSON.stringify({
    model: `projects/mock-project/locations/global/publishers/google/models/${nativeModel}`,
    request: { contents: history },
  }));
  const native = await call("streamGenerateContent?alt=sse", nativeBody, { "content-encoding": "gzip" });
  assert.equal(await native.text(), googleReply);
  assert.equal(googleCalls[2].url, upstreamGoogle + "/v1internal:streamGenerateContent?alt=sse");
  assert.equal(googleCalls[2].headers.get("authorization"), headers.authorization);
  assert.deepEqual(googleCalls[2].body, nativeBody);

  const envelope = {
    model: `projects/mock-project/locations/global/publishers/google/models/${id}`,
    project: "mock-project",
    request: {
      contents: history,
      tools: [{ functionDeclarations: [
        { name: "read_file", parameters: { type: "OBJECT", properties: { Path: { type: "STRING", minLength: "1" } } } },
        { name: "update_steps", parametersJsonSchema: {
          type: "object",
          properties: {
            steps: { type: "array", maxItems: "12", items: {
              type: "object",
              properties: {
                label: { anyOf: [{ type: "string", minLength: "1", enum: ["12"], default: "12" }, { type: "null" }] },
              },
            } },
          },
          additionalProperties: false,
        } },
      ] }],
    },
  };
  const external = await call("streamGenerateContent?alt=sse", envelope);
  const events = (await external.text()).split("\n").filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)).response);
  assert.equal(events[0].candidates[0].content.parts[0].text, "Checking ");
  const functionCall = events[1].candidates[0].content.parts[0].functionCall;
  assert.deepEqual(functionCall, { name: "read_file", args: { Path: "note.txt" }, id: "call_1" });
  assert.equal(events[2].usageMetadata.totalTokenCount, 19);
  assert.equal(calls[0].headers.authorization, "Bearer fixture-go-key");
  assert.equal(calls[0].headers["x-goog-user-project"], undefined);
  assert.equal(calls[0].body.project, undefined);
  assert.equal(calls[0].body.model, "deepseek-v4.1-flash");
  assert.deepEqual(calls[0].body.tools[0].function.parameters.properties.Path, { type: "string", minLength: 1 });
  const steps = calls[0].body.tools[1].function.parameters.properties.steps;
  assert.equal(steps.maxItems, 12);
  assert.deepEqual(steps.items.properties.label.anyOf[0], { type: "string", minLength: 1, enum: ["12"], default: "12" });

  history.push(
    { role: "model", parts: [{ functionCall }] },
    { role: "user", parts: [{ functionResponse: { name: "read_file", response: { content: "fixture note" } } }] },
  );
  const followup = await call("generateContent", envelope);
  assert.equal((await followup.json()).response.candidates[0].content.parts[0].text, "DeepSeek reply");
  assert.equal(calls[1].body.messages.at(-1).tool_call_id, "call_1");
  assert.match(calls[1].body.messages.at(-1).content, /fixture note/);
  const proReply = await call("generateContent", { ...envelope, model: proId });
  assert.equal(proReply.status, 200);
  assert.equal(calls[2].headers.authorization, "Bearer fixture-pro-key");
  assert.equal(calls[2].body.model, "deepseek-v4-pro");

  assert.equal((await call("generateContent", { model: "agy-router-unknown" })).status, 404);
  assert.equal((await call("generateContent", envelope, { authorization: "" })).status, 401);
  assert.equal((await call("generateContent", envelope, { origin: "https://example.com" })).status, 403);
  assert.equal(calls[1].body.tools[1].function.parameters.properties.steps.maxItems, 12);
  assert.equal(googleCalls.length, 3);
  assert.equal(calls.length, 3);
});

test("external role registration preserves missing and empty account roles", async (t) => {
  const experiments = {
    flags: [{ name: "orchestrator-model-roles", string_value: JSON.stringify({ orchestrators: [], executors: [] }) }],
  };
  const route = { id: externalModel };
  const gateway = await startGateway([route], {
    cloudCodeOrigin: upstreamGoogle,
    fetchGoogle: async () => Response.json(experiments),
  });
  t.after(() => gateway.close());
  const getExperiments = async () => (await fetch(gateway.cloudCodeUrl + "/v1internal:listExperiments", {
    method: "POST",
    headers: { authorization: "Bearer fixture-google-oauth" },
    body: "{}",
  })).json();
  assert.deepEqual(await getExperiments(), experiments);
  experiments.flags = [{ name: "another-experiment", boolValue: true }];
  assert.deepEqual(await getExperiments(), experiments);
});

test("signed-in discovery refreshes Google's catalog and its external routes", async (t) => {
  let current = { id: nativeModel, model: "MODEL_PLACEHOLDER_M667" };
  const external = { id: externalModel, maxOutput: 8192 };
  let snapshot = { models: [external] };
  const gateway = await startGateway(snapshot.models, {
    cloudCodeOrigin: upstreamGoogle,
    fetchGoogle: async () => Response.json({
      models: { [current.id]: { model: current.model, displayName: current.id } },
      defaultAgentModelId: current.id,
      tieredModelIds: { pro: current.id },
    }),
    refreshCatalog: async () => snapshot,
  });
  t.after(gateway.close);
  const list = async () => (await fetch(gateway.cloudCodeUrl + "/v1internal:fetchAvailableModels", {
    method: "POST",
    headers: { authorization: "Bearer fixture-google-oauth" },
    body: "{}",
  })).json();
  const first = await list();
  const firstSlot = first.models[cloudCodeModelId(externalModel)].model;
  assert.equal(first.defaultAgentModelId, nativeModel);
  current = { id: "google-current-model", model: "MODEL_PLACEHOLDER_M2400" };
  snapshot = { models: [{ ...external, id: "custom/new-external" }, external] };
  const second = await list();
  assert.equal(second.defaultAgentModelId, current.id);
  assert.deepEqual(second.tieredModelIds, { pro: current.id });
  assert.equal(second.models[current.id].model, current.model);
  assert.equal(second.models[cloudCodeModelId(externalModel)].model, firstSlot);
  assert.ok(second.models[cloudCodeModelId("custom/new-external")]);
});

test("larger native catalogs allocate unique model profiles and register tool-capable routes", async (t) => {
  const models = Array.from({ length: 61 }, (_, index) => ({
    id: `custom/provider/chat-${index}`,
    contextWindow: 128000,
    maxOutput: 8192,
    supportsTools: index !== 4,
  }));
  models.push({ ...models[0], effort: "high" });
  const googleEntry = { model: "MODEL_PLACEHOLDER_M408", displayName: "Gemini Neon" };
  const gateway = await startGateway(models, {
    cloudCodeOrigin: upstreamGoogle,
    fetchGoogle: async (url) => {
      if (url.endsWith(":fetchAvailableModels")) return Response.json({ models: { [nativeModel]: googleEntry } });
      return Response.json({ flags: [{
        name: "orchestrator-model-roles",
        stringValue: JSON.stringify({ orchestrators: [nativeModel], executors: [nativeModel] }),
      }] });
    },
  });
  t.after(gateway.close);
  const request = async (method) => (await fetch(`${gateway.cloudCodeUrl}/v1internal:${method}`, {
    method: "POST",
    headers: { authorization: "Bearer fixture-google-oauth" },
    body: "{}",
  })).json();
  const catalog = await request("fetchAvailableModels");
  const ids = models.map(({ id, effort }) => cloudCodeModelId(id, effort));
  assert.deepEqual(Object.keys(catalog.models), [nativeModel, ...ids]);
  assert.equal(new Set(Object.values(catalog.models).map(({ model }) => model)).size, 63);
  assert.equal(catalog.models[ids[0]].maxTokens, 128000);
  assert.equal(catalog.models[ids.at(-1)].displayName, "custom/provider/chat-0 (High)");
  assert.deepEqual(catalog.models[nativeModel], googleEntry);
  const experiments = await request("listExperiments");
  const eligible = ids.filter((_, index) => index !== 4);
  assert.deepEqual(JSON.parse(experiments.flags[0].stringValue), {
    orchestrators: [nativeModel, ...eligible],
    executors: [nativeModel, ...eligible],
  });
});

test("Google authorization errors reach Antigravity and the native origin cannot be replaced by a provider", async (t) => {
  const fetchGoogle = async () => Response.json({ error: { code: 403, message: "Account access required." } }, { status: 403 });
  const gateway = await startGateway([], { cloudCodeOrigin: upstreamGoogle, fetchGoogle });
  t.after(() => gateway.close());
  const reply = await fetch(`${gateway.cloudCodeUrl}/v1internal:fetchAvailableModels`, {
    method: "POST",
    headers: { authorization: "Bearer fixture-google-oauth" },
    body: "{}",
  });
  assert.equal(reply.status, 403);
  assert.equal((await reply.json()).error.message, "Account access required.");
  await assert.rejects(startGateway([], { cloudCodeOrigin: "https://example.com" }), /Antigravity Google endpoint/);
});
