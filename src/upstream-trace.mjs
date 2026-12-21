import { closeSync, openSync, writeFileSync } from "node:fs";

export function redactCredentials(text, keys) {
  for (const key of keys) {
    if (!key) continue;
    text = text.replaceAll(key, "[redacted]");
    text = text.replaceAll(JSON.stringify(key).slice(1, -1), "[redacted]");
  }
  return text.replace(/\bBearer[ \t]+[a-z0-9._~+/=-]+/gi, "Bearer [redacted]");
}

export function openUpstreamTrace(filename, models) {
  let keys = [];
  function includeModels(catalog) {
    keys = [...new Set([...keys, ...catalog.map(({ key }) => key).filter(Boolean)])].sort((a, b) => b.length - a.length);
  }
  includeModels(models);
  let fd = openSync(filename, "wx", 0o600);
  return {
    includeModels,
    write(event) {
      if (fd === undefined) return;
      const { body, ...metadata } = event;
      writeFileSync(fd, JSON.stringify({
        time: new Date().toISOString(),
        ...metadata,
        ...(body !== undefined && { body: redactCredentials(body, keys) }),
      }) + "\n");
    },
    close() {
      if (fd === undefined) return;
      closeSync(fd);
      fd = undefined;
    },
  };
}
