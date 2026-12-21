import { RequestError } from "./http.mjs";

const INTEGER_BOUNDS = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "minContains", "maxContains"];
const NUMBER_BOUNDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"];
const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
const NESTED_SCHEMAS = [
  "items", "prefixItems", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties",
  "propertyNames", "contains", "anyOf", "allOf", "oneOf", "not", "if", "then", "else",
];
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function contentText(parts) {
  if (parts.every((part) => part.type === "text")) return parts.map(({ text }) => text).join("");
  return parts;
}

function jsonSchema(schema) {
  if (Array.isArray(schema)) return schema.map(jsonSchema);
  if (!schema || typeof schema !== "object") return schema;
  const result = { ...schema };
  if (typeof result.type === "string") result.type = result.type.toLowerCase();

  // Gemini's protobuf JSON represents integer schema constraints as strings.
  // Limit conversion to schema keywords. Enum values, defaults, examples and
  // property names keep their original types.
  for (const fields of [INTEGER_BOUNDS, NUMBER_BOUNDS]) {
    for (const field of fields) {
      const value = result[field];
      if (typeof value !== "string" || !JSON_NUMBER.test(value)) continue;
      const number = Number(value);
      if (fields === INTEGER_BOUNDS ? Number.isSafeInteger(number) : Number.isFinite(number)) result[field] = number;
    }
  }
  for (const field of SCHEMA_MAPS) {
    if (result[field] && typeof result[field] === "object" && !Array.isArray(result[field])) {
      result[field] = Object.fromEntries(Object.entries(result[field]).map(([name, child]) => [name, jsonSchema(child)]));
    }
  }
  for (const field of NESTED_SCHEMAS) {
    if (Object.hasOwn(result, field)) result[field] = jsonSchema(result[field]);
  }
  return result;
}

export function chatRequest(input, stream) {
  if (!Array.isArray(input?.contents)) throw new RequestError(400, "Provide Gemini conversation contents.");
  if (input.cachedContent) throw new RequestError(400, "External models require the conversation contents in the request.");
  const messages = [];
  const pendingCalls = [];
  let nextCall = 0;
  const instructions = input.systemInstruction?.parts?.map(({ text }) => text || "").join("\n");
  if (instructions) messages.push({ role: "system", content: instructions });
  for (const content of input.contents) {
    if (!content || !Array.isArray(content.parts)) throw new RequestError(400, "Each Gemini message needs parts.");
    const assistant = content.role === "model";
    const parts = [];
    const calls = [];
    for (const part of content.parts) {
      if (!part || typeof part !== "object") throw new RequestError(400, "Each Gemini message part needs an object.");
      if (part.thought) continue;
      if (part.functionCall) {
        if (!assistant) throw new RequestError(400, "Function calls must come from the model.");
        const { name, args, id = `call_agy_${++nextCall}` } = part.functionCall;
        pendingCalls.push({ id, name });
        calls.push({ id, type: "function", function: { name, arguments: JSON.stringify(args ?? {}) } });
      } else if (part.functionResponse) {
        const { name, id, response } = part.functionResponse;
        const index = pendingCalls.findIndex((call) => id ? call.id === id : call.name === name);
        if (index === -1) throw new RequestError(400, "A function result has no matching call.");
        const [call] = pendingCalls.splice(index, 1);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(response ?? {}) });
      } else if (typeof part.text === "string") {
        parts.push({ type: "text", text: part.text });
      } else if (part.inlineData?.mimeType?.startsWith("image/")) {
        const { mimeType, data } = part.inlineData;
        parts.push({ type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } });
      } else if (Object.keys(part).some((field) => field !== "thoughtSignature" && field !== "thought_signature")) {
        throw new RequestError(400, "This attachment type is unavailable for external models.");
      }
    }
    if (parts.length || calls.length) {
      messages.push({
        role: assistant ? "assistant" : "user",
        content: parts.length ? contentText(parts) : null,
        ...(calls.length && { tool_calls: calls }),
      });
    }
  }

  const config = input.generationConfig || {};
  const request = { messages, stream };
  if (config.temperature !== undefined) request.temperature = config.temperature;
  if (config.topP !== undefined) request.top_p = config.topP;
  if (config.maxOutputTokens !== undefined) request.max_tokens = config.maxOutputTokens;
  if (config.stopSequences?.length) request.stop = config.stopSequences;
  if (config.responseMimeType === "application/json") request.response_format = { type: "json_object" };
  const calling = input.toolConfig?.functionCallingConfig;
  const allowed = calling?.allowedFunctionNames;
  const declarations = (input.tools || []).flatMap((tool) => tool.functionDeclarations || []);
  const tools = declarations.filter(({ name }) => !allowed?.length || allowed.includes(name))
    .map(({ name, description, parameters, parametersJsonSchema }) => ({
      type: "function",
      function: { name, description, parameters: jsonSchema(parametersJsonSchema ?? parameters ?? { type: "object" }) },
    }));
  if (tools.length) {
    request.tools = tools;
    if (calling?.mode === "ANY") request.tool_choice = "required";
    if (calling?.mode === "NONE") request.tool_choice = "none";
  }
  return request;
}

function callPart({ id, function: call }) {
  const args = JSON.parse(call.arguments || "{}");
  if (!call.name || !args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("The provider returned an invalid function call.");
  }
  return { functionCall: { name: call.name, args, ...(id && { id }) } };
}

function usageMetadata(usage) {
  return {
    promptTokenCount: usage.prompt_tokens || 0,
    candidatesTokenCount: usage.completion_tokens || 0,
    totalTokenCount: usage.total_tokens || 0,
  };
}

function candidate(index, parts, finish) {
  const finishReason = { stop: "STOP", tool_calls: "STOP", length: "MAX_TOKENS", content_filter: "SAFETY" }[finish];
  return {
    index,
    ...(parts.length && { content: { role: "model", parts } }),
    ...(finish && { finishReason: finishReason || "OTHER" }),
  };
}

export function geminiResponse(reply) {
  if (!Array.isArray(reply.choices)) throw new Error("The provider returned an invalid completion.");
  return {
    candidates: reply.choices.map(({ message, finish_reason, index }) => {
      const parts = message?.content ? [{ text: message.content }] : [];
      for (const call of message?.tool_calls || []) parts.push(callPart(call));
      return candidate(index ?? 0, parts, finish_reason);
    }),
    ...(reply.usage && { usageMetadata: usageMetadata(reply.usage) }),
  };
}

function eventData(event) {
  return event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart()).join("\n");
}

async function* completionEvents(body) {
  let buffer = "";
  for await (const text of body.pipeThrough(new TextDecoderStream())) {
    buffer += text;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const event = eventData(buffer.slice(0, boundary.index));
      buffer = buffer.slice(boundary.index + boundary[0].length);
      if (event === "[DONE]") return;
      if (event) yield JSON.parse(event);
    }
  }
  const event = eventData(buffer);
  if (event && event !== "[DONE]") yield JSON.parse(event);
}

export async function* geminiStream(body) {
  const callsByChoice = new Map();
  for await (const chunk of completionEvents(body)) {
    if (chunk.error) throw new Error("The provider interrupted the completion.");
    const candidates = [];
    for (const { index = 0, delta, finish_reason } of chunk.choices || []) {
      const parts = [];
      if (delta?.content) parts.push({ text: delta.content });
      const calls = callsByChoice.get(index) || new Map();
      for (const update of delta?.tool_calls || []) {
        const position = update.index ?? 0;
        const call = calls.get(position) || { function: { name: "", arguments: "" } };
        if (update.id) call.id = update.id;
        call.function.name += update.function?.name || "";
        call.function.arguments += update.function?.arguments || "";
        calls.set(position, call);
      }
      if (finish_reason) {
        for (const call of calls.values()) parts.push(callPart(call));
        callsByChoice.delete(index);
      } else if (calls.size) {
        callsByChoice.set(index, calls);
      }
      if (parts.length || finish_reason) candidates.push(candidate(index, parts, finish_reason));
    }
    if (candidates.length || chunk.usage) {
      const response = {
        ...(candidates.length && { candidates }),
        ...(chunk.usage && { usageMetadata: usageMetadata(chunk.usage) }),
      };
      yield `data: ${JSON.stringify({ response })}\n\n`;
    }
  }
}
