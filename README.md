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

## Sign in to use your Google models

Use Antigravity CLI 1.6 or newer and sign in once with `agy login`. Over SSH,
use `agy login --no-browser`. Model availability follows your Google account.
[Antigravity sign-in](https://antigravity.google/docs/install/?tab=cli)

Once you add a provider key, `agy-router models` shows Google and external
models together. Start `agy-router` and use `/model` to switch within the
conversation. Signed-in routing uses Antigravity's Cloud Code endpoint
override and is experimental. For an external-only session, use
`agy-router --gateway-only`. This mode also works with older CLI versions
and while signed out.

## Add models

AGY Router loads the chat catalog from each connected provider's model-list
endpoint at startup. Set a preset's API key to connect it. An existing custom
route also connects its endpoint and discovers the other chat models there.
Run `agy-router routes` to see the full catalog and any saved model aliases.
Saved routes are available when a provider's catalog is temporarily unreachable.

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
The DeepSeek preset sets thinking to disabled for tool compatibility. [DeepSeek thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/)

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

Start an OpenCode Go gateway session with `agy-router --gateway-only --provider opencode-go`
and open `/model`. Highlight **Orchestrator**, use the arrow
keys to choose a planner, then press **Tab** to choose an executor. Antigravity
shows the gateway's provider-qualified model IDs in the picker. AGY Router
accepts the shorter aliases from `agy-router routes` with `--model`.
Signed-in sessions add tool-capable external models to the Orchestrator roles
available to the account. [Antigravity model selection](https://antigravity.google/docs/models/#orchestrator)

Antigravity's enterprise gateway picker supports up to 32 custom models.
Use `--provider ID` for a provider-specific picker or use `--model ID` to
launch directly with any ready route. [Antigravity gateway model configuration](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/deploy-enterprise-gateway#configure_models)

To preselect both roles, pass route IDs in inline `--settings`. These
choices stay available in the picker even when multiple providers are connected.

```bash
agy-router --gateway-only --model Orchestrator \
  --settings '{"orchestrator":{"planner":"opencode-go/gpt-6-luna","executor":"opencode-go/kimi-k3"}}'
```

In an external-only session, select a model for a subagent tier with
Antigravity's gateway settings. This example uses GPT-6 Luna as the main
agent and GLM-5.3 Flash for `pro` subagents.
[Antigravity gateway model tiers](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)

```bash
AGY_LLM_GATEWAY_TIER_PRO=opencode-go/glm-5.3-flash \
  agy-router --gateway-only --provider opencode-go --model opencode-go/gpt-6-luna
```

## Inspect a provider error

Run the failing prompt in a session with a trace file.

```bash
agy-router --trace-file ./agy-upstream.jsonl --model opencode-go/deepseek-v4.1-flash
```

The trace records the external Chat Completions JSON sent by the router and
the matching HTTP status and error body. It creates a new file and redacts
configured provider keys. Keep it private because request bodies include
conversation text and tool results.

## Development

```sh
npm test
AGY_ROUTER_TEST_BIN="$(command -v agy)" npm test
```

The tests verify signed-in catalog merging, native passthrough, and external
tool turns with mock responses. The optional CLI check exercises model
discovery, streaming, and a built-in tool call against a local mock provider.
