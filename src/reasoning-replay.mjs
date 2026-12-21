import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { readBody } from "./http.mjs";

const MAX_HISTORY_BYTES = 32 * 1024 * 1024;
const MAX_TURN_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 1024;

function toolIds(message) {
  return Array.isArray(message.tool_calls)
    ? message.tool_calls.map((call) => call?.id).filter((id) => typeof id === "string" && id)
    : [];
}

function updateTranscript(hash, message) {
  if (!message || !["user", "assistant", "tool"].includes(message.role)) return;
  const content = Array.isArray(message.content) && message.content.every((part) => part?.type === "text")
    ? message.content.map((part) => part.text).join("")
    : message.content ?? "";
  hash.update(JSON.stringify([message.role, content, message.tool_call_id, toolIds(message)]) + "\n");
}

function transcriptKey(hash, message) {
  const turn = hash.copy();
  updateTranscript(turn, message);
  return turn.digest("base64url");
}

// The CLI may omit a provider's reasoning when it sends the conversation
// back. Keep that state in memory for the same upstream route and turn.
export function reasoningHistory() {
  const entries = new Map();
  let bytes = 0;
  function remember(key, reasoning) {
    const previous = entries.get(key);
    if (previous) bytes -= previous.bytes;
    entries.delete(key);
    const length = Buffer.byteLength(reasoning);
    if (length > MAX_TURN_BYTES) return;
    entries.set(key, { reasoning, bytes: length });
    bytes += length;
    while (bytes > MAX_HISTORY_BYTES || entries.size > MAX_ENTRIES) {
      const [oldest, entry] = entries.entries().next().value;
      entries.delete(oldest);
      bytes -= entry.bytes;
    }
  }

  return (payload, model, deepSeek) => {
    const scope = JSON.stringify([model.endpoint, model.keyEnv, model.model]);
    const hash = createHash("sha256").update(scope);
    const toolKey = (message) => {
      const ids = toolIds(message);
      return ids.length ? JSON.stringify([scope, ids]) : undefined;
    };
    payload.messages = payload.messages.map((message) => {
      const saved = message?.role === "assistant" && (
        entries.get(toolKey(message)) ?? entries.get(transcriptKey(hash, message))
      );
      updateTranscript(hash, message);
      if (message?.role !== "assistant" || typeof message.reasoning_content === "string") return message;
      if (saved) return { ...message, reasoning_content: saved.reasoning };
      // Assistant turns from a different provider have no DeepSeek state.
      return deepSeek ? { ...message, reasoning_content: "" } : message;
    });
    return (message) => {
      if (typeof message?.reasoning_content !== "string") return;
      const turn = { ...message, role: "assistant" };
      remember(transcriptKey(hash, turn), turn.reasoning_content);
      const key = toolKey(turn);
      if (key) remember(key, turn.reasoning_content);
    };
  };
}

function observeStream(remember) {
  const decoder = new TextDecoder();
  const choices = new Map();
  let buffer = "";
  function consume(event) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(chunk?.choices)) return;
    for (const { index = 0, delta, finish_reason } of chunk.choices.filter(Boolean)) {
      const choice = choices.get(index) ?? { tool_calls: [], content: "", reasoning_content: "" };
      if (!choice.overflow) {
        choice.content += typeof delta?.content === "string" ? delta.content : "";
        choice.reasoning_content += typeof delta?.reasoning_content === "string" ? delta.reasoning_content : "";
        const calls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
        for (const call of calls) {
          if (typeof call?.id === "string") choice.tool_calls.push({ id: call.id });
        }
        if (choice.reasoning_content.length + choice.content.length > MAX_TURN_BYTES) {
          choice.overflow = true;
          choice.content = choice.reasoning_content = "";
        }
      }
      if (finish_reason) {
        if (!choice.overflow && choice.reasoning_content) remember(choice);
        choices.delete(index);
      } else {
        choices.set(index, choice);
      }
    }
  }

  return new TransformStream({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        consume(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
      }
      if (buffer.length > MAX_TURN_BYTES) buffer = "";
      controller.enqueue(bytes);
    },
    flush() {
      consume(buffer + decoder.decode());
    },
  });
}

export async function observeReasoning(response, remember) {
  if (!response.body) return response;
  const metadata = { status: response.status, headers: response.headers };
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    return new Response(response.body.pipeThrough(observeStream(remember)), metadata);
  }
  const bytes = await readBody(Readable.fromWeb(response.body), response.headers.get("content-length"));
  try {
    for (const choice of JSON.parse(bytes)?.choices || []) remember(choice.message);
  } catch {
    // The existing response handling reports a malformed completion.
  }
  return new Response(bytes, metadata);
}
