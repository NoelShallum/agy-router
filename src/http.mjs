import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function json(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

export async function readBody(stream, contentLength = stream.headers?.["content-length"]) {
  if (Number(contentLength) > MAX_BODY_BYTES) {
    throw new RequestError(413, "This request exceeds the 16 MiB limit.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      throw new RequestError(413, "This request exceeds the 16 MiB limit.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function parseJson(body, encoding = "identity") {
  try {
    const options = { maxOutputLength: MAX_BODY_BYTES };
    switch (encoding.toLowerCase()) {
      case "gzip":
        body = gunzipSync(body, options);
        break;
      case "deflate":
        body = inflateSync(body, options);
        break;
      case "br":
        body = brotliDecompressSync(body, options);
        break;
      case "identity":
        break;
      default:
        throw new RequestError(415, "Unsupported request encoding.");
    }
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if (error.code === "ERR_BUFFER_TOO_LARGE") throw new RequestError(413, "This request exceeds the 16 MiB limit.");
    throw new RequestError(400, "Enter valid JSON.");
  }
}
