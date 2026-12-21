import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { createCloudCodeHandler } from "./cloud-code.mjs";
import { json, parseJson, readBody, RequestError } from "./http.mjs";
import { openUpstreamTrace, redactCredentials } from "./upstream-trace.mjs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function authorized(value, expected) {
  if (typeof value !== "string") return false;
  const received = Buffer.from(value);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function readTurn(request) {
  const mediaType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") throw new RequestError(415, "Use application/json.");
  const body = parseJson(await readBody(request));
  if (typeof body?.model !== "string" || !Array.isArray(body.messages)) {
    throw new RequestError(400, "Provide a model and messages.");
  }
  return body;
}

function providerPayload(body, model) {
  const { max_completion_tokens, max_tokens, ...payload } = body;
  const requested = max_completion_tokens ?? max_tokens;
  payload.model = model.model;
  payload[model.tokenField] = Number.isSafeInteger(requested) && requested > 0
    ? Math.min(model.maxOutput, requested)
    : model.maxOutput;
  if (model.supportsTemperature === false) delete payload.temperature;
  if (model.supportsTopP === false) delete payload.top_p;
  if (model.supportsTools === false) {
    delete payload.tools;
    delete payload.tool_choice;
    delete payload.parallel_tool_calls;
  }
  if (model.provider === "deepseek" ||
      (model.provider === "opencode-go" && model.model.startsWith("deepseek-"))) {
    // DeepSeek thinking mode requires replaying provider-specific reasoning
    // across tool turns. Ordinary Chat Completions messages are sufficient in
    // its non-thinking mode.
    payload.thinking = { type: "disabled" };
    delete payload.reasoning_effort;
  }
  return payload;
}

async function readProviderError(response) {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const limit = 16 * 1024;
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, limit - bytes));
      bytes += value.byteLength;
      if (bytes >= limit) {
        truncated = true;
        break;
      }
    }
  } catch {
    truncated = true;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { body: Buffer.concat(chunks).toString("utf8"), truncated };
}

function validationDetail(upstream, errorBody, key) {
  if (errorBody.truncated || ![400, 422].includes(upstream.status)) return "";
  try {
    const error = JSON.parse(errorBody.body);
    const message = error?.error?.message ?? error?.message;
    if (typeof message !== "string") return "";
    return redactCredentials(message, [key]).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 500);
  } catch {
    return "";
  }
}

async function complete(body, model, sessionId, signal, trace) {
  const serialized = JSON.stringify(providerPayload(body, model));
  const id = trace && randomUUID();
  const route = model.id;
  trace?.write({ event: "request", id, route, endpoint: model.endpoint, body: serialized });
  let upstream;
  try {
    upstream = await fetch(model.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: body.stream ? "text/event-stream" : "application/json",
        ...(model.key && { authorization: `Bearer ${model.key}` }),
        ...(model.provider === "opencode-go" && {
          "user-agent": `agy-router/${version}`,
          "x-opencode-session": sessionId,
        }),
      },
      body: serialized,
      redirect: "error",
      signal,
    });
  } catch {
    signal.throwIfAborted();
    trace?.write({ event: "response", id, route, status: 502 });
    throw new RequestError(502, `Could not reach the endpoint for ${model.id}.`);
  }
  if (!upstream.ok) {
    const failure = await readProviderError(upstream);
    trace?.write({ event: "response", id, route, status: upstream.status, ...failure });
    const detail = validationDetail(upstream, failure, model.key);
    const summary = `The provider for ${model.id} returned HTTP ${upstream.status}.`;
    const error = new RequestError(upstream.status, detail ? `${summary} ${detail}` : summary);
    error.retryAfter = upstream.headers.get("retry-after");
    throw error;
  }
  trace?.write({ event: "response", id, route, status: upstream.status });
  return upstream;
}

async function relay(response, body, model, sessionId, trace) {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  response.once("close", disconnect);
  try {
    const upstream = await complete(body, model, sessionId, controller.signal, trace);
    response.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "cache-control": "no-store",
    });
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
    else response.end();
  } finally {
    response.off("close", disconnect);
  }
}

export async function startGateway(models, { cloudCodeOrigin, fetchGoogle, traceFile } = {}) {
  const routes = new Map(models.map((model) => [model.id, model]));
  for (const model of models) {
    if (model.gatewayId) routes.set(model.gatewayId, model);
  }
  const key = randomBytes(32).toString("base64url");
  const sessionId = randomUUID();
  const authorization = Buffer.from(`Bearer ${key}`);
  const prefix = `/session/${key}`;
  const handleCloudCode = cloudCodeOrigin && createCloudCodeHandler(models, {
    origin: cloudCodeOrigin,
    fetchGoogle,
    complete: (body, model, signal) => complete(body, model, sessionId, signal, trace),
  });
  const trace = traceFile ? openUpstreamTrace(traceFile, models) : undefined;
  const server = createServer(async (request, response) => {
    const cloudCode = handleCloudCode && request.url.startsWith(`${prefix}/`);
    try {
      if (request.headers.origin || request.headers["sec-fetch-site"]) {
        throw new RequestError(403, "The local gateway accepts requests from the CLI.");
      }
      if (cloudCode) {
        if (request.headers.host !== `127.0.0.1:${server.address().port}`) {
          throw new RequestError(403, "Use the local gateway address.");
        }
        await handleCloudCode(request, response, request.url.slice(prefix.length));
        return;
      }
      if (!authorized(request.headers.authorization, authorization)) {
        throw new RequestError(401, "A gateway bearer token is required.");
      }
      if (request.method === "GET" && request.url === "/v1/models") {
        json(response, 200, {
          object: "list",
          data: models.map(({ id, gatewayId, provider }) => ({ id: gatewayId || id, object: "model", owned_by: provider })),
        });
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        throw new RequestError(404, "Unknown gateway endpoint.");
      }
      const body = await readTurn(request);
      const model = routes.get(body.model);
      if (!model) throw new RequestError(404, "Choose a configured model from agy-router models.");
      await relay(response, body, model, sessionId, trace);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof RequestError ? error.status : 502;
      if (status === 413) response.setHeader("connection", "close");
      if (error.retryAfter) response.setHeader("retry-after", error.retryAfter);
      json(response, status, {
        error: {
          ...(cloudCode ? { code: status } : { type: status >= 500 ? "server_error" : "invalid_request_error" }),
          message: error instanceof RequestError ? error.message : "The gateway could not complete the request.",
        },
      });
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    trace?.close();
    throw error;
  }
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    key,
    ...(handleCloudCode && { cloudCodeUrl: `http://127.0.0.1:${server.address().port}${prefix}` }),
    close: () => new Promise((resolve) => {
      server.close(() => {
        trace?.close();
        resolve();
      });
      server.closeAllConnections();
    }),
  };
}
