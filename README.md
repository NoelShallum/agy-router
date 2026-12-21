# AGY Router

Use your Google Antigravity models alongside external and local models in
the Antigravity CLI (`agy`). AGY Router selects the provider for each request
using the model ID and carries streaming responses and tool calls back to
the same session.

## Install

You need Node.js 22 or newer and Google Antigravity CLI on your PATH. Hosted
models use an API key from their provider. Local models use an endpoint
running on your machine. [Antigravity CLI installation](https://antigravity.google/docs/install/?tab=cli)

Run these commands on macOS or Linux.

```sh
git clone https://github.com/NoelShallum/agy-router.git
cd agy-router
./install.sh
```

The launcher is installed in `~/.local/bin`. On Windows, use PowerShell.

```powershell
git clone https://github.com/NoelShallum/agy-router.git
cd agy-router
.\install.ps1
$agyRouter = Join-Path $env:LOCALAPPDATA 'agy-router\bin\agy-router.cmd'
& $agyRouter providers
```

Use `& $agyRouter` in place of `agy-router` for the examples below. You can also
run `node bin/agy-router.mjs` directly from the checkout.

## Update

Run `agy-router update` to fast-forward the router's Git checkout and run
Antigravity's official updater. The launcher uses the installed `agy` and
checks its capabilities on each launch. CI downloads and tests the current
stable Antigravity CLI daily. [Antigravity CLI reference](https://antigravity.google/docs/cli/reference/#command-line-subcommands)

## Sign in to use your Google models

Sign in once with `agy login`. Over SSH, use `agy login --no-browser`.
Antigravity fetches the current catalog from Google using your account.
[Antigravity sign-in](https://antigravity.google/docs/install/?tab=cli)

Once you add a provider key, `agy-router models` shows Google and external
models together. Start `agy-router` and use `/model` to switch within the
conversation. Signed-in routing uses Antigravity's experimental Cloud Code
endpoint override and the CLI's embedded session support. Start
`agy-router --gateway-only` to use the gateway catalog while signed out.

## Add models

AGY Router fetches each connected provider's chat catalog at startup.
When Antigravity requests the list again, the router refreshes provider
catalogs at most once per minute. Temporary discovery failures use the
last successful response in the session. Run `agy-router routes` for a
fresh list of external models and saved aliases.

Set a preset's API key to connect it. An existing custom route connects
its endpoint and discovers the other chat models there. Set
`GEMINI_API_KEY` to discover the Gemini API catalog as an external provider,
including in gateway sessions. [Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai#list-models)

### OpenCode Go quick start

Create an API key in your OpenCode Go workspace and set `OPENCODE_GO_API_KEY`
in your shell. AGY Router loads the chat models available to that key.
[OpenCode Go setup and API](https://opencode.ai/docs/console/go/)

```bash
read -rsp 'OpenCode Go API key: ' OPENCODE_GO_API_KEY
export OPENCODE_GO_API_KEY
printf '\n'
agy-router routes
agy-router --model opencode-go/gpt-6-luna
```

Use `/model` to switch to another available model during the session.
Use `agy-router add opencode-go MODEL_ID --as ALIAS` to give a model a
custom alias.

### DeepSeek API

Set `DEEPSEEK_API_KEY` in your terminal. [DeepSeek API documentation](https://api-docs.deepseek.com/)

```sh
agy-router routes
agy-router --model deepseek/deepseek-v4-pro
```

Use `/model` inside the Antigravity session to switch between your configured
models. For a single prompt, use `agy-router --model MODEL_ID -p "Your prompt"`.

### Local models and custom endpoints

Add a model already running in Ollama. [Ollama API documentation](https://docs.ollama.com/api/openai-chat-completions)

```sh
agy-router add ollama qwen3
agy-router --model ollama/qwen3
```

For another OpenAI-compatible server, enter its base URL and model ID. Use
`--key-env` to name the API key variable when the server requires one.

```sh
agy-router add custom my-model --as lab --base-url http://127.0.0.1:8000/v1
agy-router --model lab
```

| Provider | Environment variable |
| --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `gemini` | `GEMINI_API_KEY` |
| `kimi` | `MOONSHOT_API_KEY` |
| `ollama` | Optional for local Ollama |
| `ollama-cloud` | `OLLAMA_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `opencode-go` | `OPENCODE_GO_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |

Run `agy-router providers` for the endpoint URLs and `agy-router help` for
all options. An alias can be updated with `add --replace`. The default output
budget is 8,192 tokens per request and can be set per model with `--max-output`.

## Set reasoning effort

Open `/model`, highlight an external model with an **Effort** control, and
use **Left** or **Right** to change its level. Use `/effort` to change the
level for the active model. The choices come from the provider's catalog.
[Antigravity effort controls](https://antigravity.google/docs/cli/commands/effort/)

```bash
agy-router --gateway-only --model opencode-go/gpt-6-luna --effort high
```

For a custom endpoint whose catalog omits reasoning levels, specify the
levels supported by that endpoint's Chat Completions API with
`agy-router add custom MODEL --base-url URL --effort-levels low,high`.
For DeepSeek, the router replays reasoning state from earlier tool turns
within the current session. [DeepSeek thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/)

## Manage your setup

```sh
agy-router routes
agy-router doctor
agy-router config
agy-router remove lab
agy-router uninstall
```

`doctor` checks your installed CLI, model routes, and key availability.
The configuration directory stores model IDs, endpoints, and environment
variable names. The launcher runs a private loopback router for each session.
Google requests use the CLI's existing sign-in and go to Google. External
requests use the configured provider's endpoint and API key. Closing the
session stops its router. Model availability and billing follow your provider
account. [Antigravity gateway protocol](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/deploy-enterprise-gateway#supported-wire-protocols)

## Choose planner, executor, and subagent models

Start `agy-router --gateway-only --model Orchestrator` and open `/model`.
Highlight **Orchestrator** and use **Tab** to move between the planner,
executor, and their effort controls. Use **Left** or **Right** to change
the focused selection, then press **Enter** to confirm. Antigravity
shows the gateway's provider-qualified model IDs in the picker. AGY Router
accepts the shorter aliases from `agy-router routes` with `--model`.
The Google-signed-in CLI uses the account's native Orchestrator roles.
Use a gateway session to select external planners and executors interactively.
[Antigravity model selection](https://antigravity.google/docs/models/#orchestrator)

Antigravity's enterprise gateway picker currently supports up to 32 custom
model IDs, including effort variants. AGY Router sends the catalog in an
order that puts different models from connected providers near the front.
Use `--provider ID` to scope the picker or `--model ID` to keep that model
and its effort choices available. `agy-router routes` still lists the full
catalog. [Antigravity gateway model configuration](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/deploy-enterprise-gateway#configure_models)

To preselect both roles, pass route IDs in inline `--settings`. These
choices stay available in the picker even when multiple providers are connected.

```bash
agy-router --gateway-only --model Orchestrator \
  --settings '{"orchestrator":{"planner":"opencode-go/gpt-6-luna-low","executor":"opencode-go/deepseek-v4.1-flash-high"}}'
```

In an external-only session, select a model for a subagent tier with
Antigravity's gateway settings. This example uses GPT-6 Luna as the main
agent and DeepSeek V4.1 Flash at Low effort for `pro` subagents.
[Antigravity gateway model tiers](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)

```bash
AGY_LLM_GATEWAY_TIER_PRO=opencode-go/deepseek-v4.1-flash-low \
  agy-router --gateway-only --provider opencode-go --model opencode-go/gpt-6-luna
```

## Inspect a provider error

Run the failing prompt in a session with a trace file.

```bash
agy-router --trace-file ./agy-upstream.jsonl --model opencode-go/deepseek-v4.1-flash
```

The trace records the external Chat Completions JSON sent by the router and
the matching HTTP status and error body. It creates a new file and redacts
configured provider keys. Keep it private because request bodies can include
conversation text, tool results, and provider reasoning state.

## Development

```sh
npm test
AGY_ROUTER_TEST_BIN="$(command -v agy)" npm test
```

The tests verify signed-in catalog merging, native passthrough, and external
tool turns with mock responses. The optional CLI check exercises model
discovery, streaming, and a built-in tool call against a local mock provider.
