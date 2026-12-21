#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { antigravityLifecycle, antigravityVersion, launchAntigravity } from "../src/antigravity.mjs";
import { discoverModels, modelDiscovery } from "../src/discovery.mjs";
import { installLauncher, uninstallLauncher, updateRouterCheckout } from "../src/launcher.mjs";
import { installModel, listModels, modelKey, modelsDirectory, PROVIDERS, removeModel } from "../src/models.mjs";

const HELP = `AGY Router adds external and local models to Antigravity CLI.

  agy-router providers                 List provider presets
  agy-router add PROVIDER MODEL        Add a model
  agy-router routes                    List connected provider models and key status
  agy-router remove ID                 Remove a model alias
  agy-router config                    Show the model configuration directory
  agy-router doctor                    Check the CLI and model configuration
  agy-router update                    Update the router checkout and Antigravity CLI
  agy-router [agy arguments]           Start Antigravity with your routed models
  agy-router --gateway-only [args]     Start with external and local models only
  agy-router --provider ID [args]       Show one external provider in this session
  agy-router --trace-file FILE [args]  Record external requests and provider errors
  agy-router -- [agy arguments]        Forward a command directly to Antigravity
  agy-router install | uninstall       Manage the per-user launcher

Add options:
  --as ID                              Choose the model ID shown in Antigravity
  --base-url URL                       Set the endpoint for the custom provider
  --key-env NAME                       Read the API key from this variable
  --max-output N                       Cap output tokens (default 8192)
  --token-field NAME                   Select max_tokens or max_completion_tokens
  --effort-levels LIST                 Publish the provider's supported reasoning levels
  --replace                            Update an existing alias

Examples:
  agy-router add ollama qwen3
  agy-router add openrouter anthropic/claude-sonnet-4.6 --as sonnet
  agy-router models
  agy-router --model sonnet`;

function addModel(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      as: { type: "string" },
      "base-url": { type: "string" },
      "key-env": { type: "string" },
      "max-output": { type: "string" },
      "token-field": { type: "string" },
      "effort-levels": { type: "string" },
      replace: { type: "boolean" },
    },
  });
  if (positionals.length !== 2) throw new Error("Usage: agy-router add PROVIDER MODEL");
  const [provider, model] = positionals;
  const route = installModel({
    provider,
    model,
    id: values.as,
    baseUrl: values["base-url"],
    keyEnv: values["key-env"],
    maxOutput: values["max-output"] === undefined ? undefined : Number(values["max-output"]),
    tokenField: values["token-field"],
    effortLevels: values["effort-levels"]?.split(",").map((level) => level.trim()),
  }, { replace: values.replace });
  console.log(`Added ${route.id}`);
  if (route.keyEnv && !modelKey(route)) console.log(`Set ${route.keyEnv} before launching this model.`);
}

function showRoutes(models) {
  if (models.length === 0) {
    console.log("Add a model with agy-router add PROVIDER MODEL.");
    return;
  }
  for (const model of models) {
    const credentials = !model.keyEnv || modelKey(model) ? "ready" : `set ${model.keyEnv}`;
    console.log(`${model.id}\t${model.endpoint}\t${credentials}`);
  }
}

function launchOptions(args) {
  const options = {};
  let index = 0;
  while (index < args.length) {
    if (args[index] === "--gateway-only") {
      options.gatewayOnly = true;
    } else if (args[index] === "--provider") {
      const provider = args[++index];
      if (provider !== "custom" && !Object.hasOwn(PROVIDERS, provider)) {
        throw new Error("Pass a provider from agy-router providers after --provider.");
      }
      options.provider = provider;
    } else if (args[index] === "--trace-file") {
      const filename = args[++index];
      if (!filename || filename.startsWith("-")) throw new Error("Pass a filename after --trace-file.");
      options.traceFile = filename;
    } else {
      break;
    }
    index++;
  }
  if (args[index] === "--") index++;
  return { args: args.slice(index), options };
}

async function main([command, ...args]) {
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
  } else if (command === "--version") {
    console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  } else if (command === "providers") {
    for (const [provider, preset] of Object.entries(PROVIDERS)) {
      console.log(`${provider}\t${preset.baseUrl}\t${preset.keyEnv || "local"}`);
    }
    console.log("custom\t--base-url URL\t--key-env NAME (optional)");
  } else if (command === "add") {
    addModel(args);
  } else if (command === "remove") {
    if (args.length !== 1) throw new Error("Usage: agy-router remove ID");
    console.log(`Removed ${removeModel(args[0])}`);
  } else if (command === "config") {
    console.log(modelsDirectory());
  } else if (command === "update" && args.length === 0) {
    updateRouterCheckout();
    process.exitCode = await launchAntigravity(["update"], listModels());
  } else if (command === "routes") {
    showRoutes(await discoverModels());
  } else if (command === "doctor") {
    const models = await discoverModels();
    const version = antigravityVersion(models);
    console.log(version ? `Antigravity CLI ${version}` : "Install Antigravity CLI or set AGY_ROUTER_AGY_BIN.");
    showRoutes(models);
    if (!version || !models.some((model) => !model.keyEnv || modelKey(model))) process.exitCode = 1;
  } else if (command === "install" || command === "uninstall") {
    if (args.length === 1 && args[0] === "--help") {
      console.log(`Usage: agy-router ${command}\nManages the per-user AGY Router launcher.`);
      return;
    }
    if (args.length) throw new Error(`Usage: agy-router ${command}`);
    if (command === "install") console.log(`Installed ${installLauncher()}`);
    else console.log(`Removed ${uninstallLauncher()}`);
  } else {
    const forwarded = launchOptions(command === undefined ? args : [command, ...args]);
    const refreshModels = antigravityLifecycle(forwarded.args) ? undefined : modelDiscovery();
    const models = refreshModels ? await refreshModels() : listModels();
    forwarded.options.refreshModels = refreshModels;
    process.exitCode = await launchAntigravity(forwarded.args, models, forwarded.options);
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`agy-router: ${error.message}`);
  process.exitCode = 1;
});
