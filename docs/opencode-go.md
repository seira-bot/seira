# OpenCode

OpenCode is an optional Seira engine. Seira runs the maintained
OpenCode CLI through its ACP stdio interface, so sessions, streaming, coding
tools, permission requests, MCP integrations, resume, and cancellation use the
same runtime as the other ACP engines.

## Setup

1. Install the official CLI using the
   [OpenCode installation guide](https://opencode.ai/docs/).
2. Connect providers in the OpenCode app or run `opencode auth login`.
   To save a provider key in Seira, search Settings for **Keys for other OpenCode providers**.
   Use this option on a Seira Cloud, which has no terminal.
3. Restart Seira. It reuses OpenCode's existing connections and model
   configuration automatically.

When no other AI is ready at first start, Seira installs OpenCode by itself, one time. Its free models then work as a backup. Set `SEIRA_FREE_ENGINE=0` to turn this off. Seira never replaces an OpenCode CLI that is already installed.

For OpenRouter, Fireworks AI, DeepSeek, Cline or your own provider, see
[Other model providers](../apps/docs/content/docs/providers/model-providers.mdx).

OpenCode includes anonymous free models. A Zen, Go, OpenRouter, or other
provider connection expands the catalog according to the installed CLI. To
save an optional key, search Settings for **OpenCode API key**. It is
write-only and injected as `OPENCODE_API_KEY` only into the OpenCode child
process; it is not sent to the renderer, logs, analytics, snapshots, error
messages, or command arguments.

Keys for OpenCode's other providers go under **Keys for other OpenCode
providers** in the same place, each under the environment name OpenCode reads
it from: `VENICE_API_KEY` for Venice, `GROQ_API_KEY` for Groq, and so on. This
works on the desktop and on My Cloud, where there is no terminal to export
them in. Each key is write-only (Settings shows its name, never the key), is
kept in the server's own config, and is passed only to the OpenCode process;
saving one reloads the engines, so OpenCode lists that provider's models
straight away. On a Cloud, a hosted team or an organization's desktop,
OpenCode still never reads provider keys from the server's own environment;
the keys saved here are the exception. Names Seira keeps for itself
(`OPENCODE_*`, `SEIRA_*`, and the keys it saves for other engines, such as
`XAI_API_KEY`) are refused, and up to 20 keys can be saved.

Seira does not copy or rewrite `auth.json`. The OpenCode CLI remains the
owner of provider authentication, and the same Zen or Go connection used by
the OpenCode desktop/TUI is used by Seira.

## Models

The model picker runs `opencode models --verbose` against the configured binary
and preserves every exact `provider/model` ID returned by the CLI. This can
include Zen (`opencode/*`), Go (`opencode-go/*`), third-party providers, custom
configuration, and local endpoints. If discovery temporarily fails, the last
successful catalog is used, followed by a small anonymous-model fallback.

Before every prompt, ACP receives `session/set_config_option` with
`configId: "model"` and the exact selected provider-qualified model ID.

A model OpenCode hides through a `whitelist` (or `blacklist`) under its
provider in `opencode.json` is missing from the picker too; add its id to
that list to see it.

Some models take a limited number of tools per request (OpenCode Zen's free
models refuse more than 128). When a model refuses a turn for that,
Seira retries it once with each MCP server listing only its share of
what OpenCode's own tools leave, keeps doing so for that model until it
restarts, and logs how many tools each server left out.

## Usage limits

Zen's free models have an allowance of their own, apart from any Go
subscription on the same login. A free model that reaches it ("Free usage
limit reached…") holds that login's free models, never the account: new turns
can still run on its paid models, Go's included. A Go limit holds the Go models,
and Zen's models on the same login still work. A limit on the account's own
allowance (a monthly one, or a provider's quota) holds the whole account until
its window resets, as with the other engines.

OpenCode 2 names each refusal, and Seira goes by that name:

| Name from OpenCode | What was refused | What Seira does |
|---|---|---|
| `provider.free-limit`, `provider.go-active` | Zen's free allowance | Holds that login's free models |
| `provider.go-limit` | Go's rolling, weekly or monthly allowance | Holds the Go models |
| `provider.model-budget-limit` | A spend limit for this model, set in OpenCode Console | Holds this model |
| `provider.budget-limit` | The workspace's spend limit, set in OpenCode Console | Holds Zen's paid models. A model of another provider holds the account |
| `provider.quota` | The provider's quota, or its credit | Holds the account; for credit, asks to add some |
| `provider.chatgpt-limit`, `provider.chatgpt-workspace-limit` | A ChatGPT sign-in's allowance | Holds the account |
| `provider.go-access` | Go ended, is paused, waits for its renewal, or was never bought | Holds the Go models, and asks for an active Go subscription |

"Holds" means that new turns go to a backup AI until the limit resets. When
OpenCode names no reset, the hold ends after an hour or when a turn works again.

The limit card and the plan panel read Go's rolling, weekly and monthly
windows from `opencode.ai/zen/go/v1/usage` with the key saved under Settings → AI → Other
services, or the login `opencode auth login` keeps in `auth.json`. An OpenCode
2 install keeps its logins in its own database instead, so saving the key in
Seira is what makes those windows readable there.

## Testing

Normal unit and ACP protocol tests do not require a subscription. Live tests
must be explicitly enabled and must never print credentials or upload native
protocol logs from a credentialed run.
