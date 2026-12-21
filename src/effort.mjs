export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

export function reasoningEfforts(levels) {
  return EFFORT_LEVELS.filter((level) => Array.isArray(levels) && levels.includes(level));
}

export function isDeepSeek({ provider, model }) {
  return provider === "deepseek" || (provider === "opencode-go" && model.startsWith("deepseek-"));
}

export function deepSeekEfforts(provider, model) {
  if (provider !== "deepseek") return undefined;
  if (/^deepseek-(?:flash|v4(?:\.1)?-flash(?:-vision-exp)?(?:-1214)?)$/.test(model)) {
    return ["none", "low", "high", "max"];
  }
  if (model === "deepseek-v4-pro") return ["none", "high", "max"];
}
