# Bring your own engine

Two zero-code ways to run Seira bots on an engine the app doesn't ship.
Both live in `~/.seira/config.json` under `"instances"`; restart the app
after editing (instance entries are read at boot).

## Provider icons

Each instance shows its driver's mark. An OpenAI-compatible server shows the
mark of whoever runs it, read from the host in its address: `api.deepseek.com`
shows DeepSeek, `<resource>.openai.azure.com` Microsoft Azure,
`dashscope-intl.aliyuncs.com` or `<workspace>.<region>.maas.aliyuncs.com` Qwen,
`openrouter.ai` OpenRouter, and so on
(the list is `SERVER_HOSTS` in `server/provider-icon.ts`). A server without a
mark of its own, such as Groq, Together, Ollama or LM Studio, keeps the default.

An icon stored on the instance still wins: add
`"icon": { "kind": "preset", "preset": "azure" }` alongside `driver` and
`displayName`. The presets are OpenAI, Anthropic, Google Gemini, Microsoft
Azure, Amazon Bedrock (AWS), xAI, DeepSeek, Meta, Mistral AI, Qwen, Moonshot
AI, Cohere and OpenRouter. Custom images saved before v0.1.102 keep rendering;
the app never fetches remote icon URLs.

## Any ACP agent (a CLI you spawn)

If an agent CLI speaks [ACP](https://agentclientprotocol.com) over stdio —
`fx acp`, a Zed-style agent server, your own wrapper — point a `customAcp`
instance at it:

```json
{
  "instances": {
    "my-agent": {
      "driver": "customAcp",
      "displayName": "My Agent",
      "environment": { "MY_AGENT_TOKEN": "…" },
      "config": { "cli": "my-agent acp" }
    }
  }
}
```

- **`config.cli`** is the whole command, args included (`"npx -y some-agent acp"`
  works). You can also set it from the app: Settings → AI → Providers, then *Set CLI…* on
  the instance's row. An instance without a command shows up with exactly that
  hint instead of failing at first message.
- **Sign in first.** The driver has no auth flow of its own — run the CLI once
  in a terminal and log in there; Seira spawns it with your login intact.
- **Choose models per bot.** Open the bot's model picker and use **Refresh models**
  to load the models advertised by the agent. Select a model and, when offered,
  its thinking level. Bot defaults and individual conversation overrides are
  saved independently. **Agent default** leaves the native session's model
  unchanged. An agent that does not advertise models still has this option.
- **Choices come from the agent.** Discovery starts a temporary ACP session
  without sending a prompt. Only confirmed, model-specific thinking options
  are shown; a failed refresh keeps the last successful catalog. ZCode,
  CodeBuddy, Qoder and other custom ACP engines use the same mechanism.
- **`environment`** is passed to the CLI child. Foreign provider keys
  (XAI_API_KEY, OPENAI_COMPAT_API_KEY, …) are deliberately stripped so a
  custom CLI can never bill against another engine's login.
- **Permissions** ride ACP's own `session/request_permission` — if your agent
  asks, the request becomes a normal approval card in chat.
- Multiple instances are fine — one per agent.

### Example: Mistral Vibe

[Mistral Vibe](https://github.com/mistralai/mistral-vibe) ships an ACP entry
point, `vibe-acp`, so it runs as a custom ACP engine with your Mistral account's
own sign-in, not a Mistral API key saved in Seira.

1. Install it: `uv tool install mistral-vibe` (or `pipx install mistral-vibe`).
   This puts `vibe` and `vibe-acp` in `~/.local/bin`.
2. Sign in once from a terminal: run `vibe --setup` and sign in with your
   Mistral account (Vibe offers a browser sign-in through Mistral AI Studio, or
   an API key). Vibe uses the first credential it finds in the shell
   environment, `~/.vibe/.env`, or the OS keyring, and `vibe-acp` uses it too.
3. Add the instance and restart Seira:

   ```json
   {
     "instances": {
       "mistral-vibe": {
         "driver": "customAcp",
         "displayName": "Mistral Vibe",
         "icon": { "kind": "preset", "preset": "mistral" },
         "config": { "cli": "/home/you/.local/bin/vibe-acp" }
       }
     }
   }
   ```

   Use the full path when `~/.local/bin` is not on the app's `PATH` (a desktop
   app started from the dock often doesn't have it).
4. Pick **Mistral Vibe** for a bot. Its model menu shows **Agent default**,
   which runs the model Vibe itself uses by default.

Seira never passes its own `MISTRAL_API_KEY` to the CLI, so turns use the
Vibe sign-in from step 2. Without it, the chat shows `Missing API key for
mistral provider`: sign in again from a terminal (step 2).

### Example: Command Code

[Command Code](https://commandcode.ai) has an ACP mode, `cmd acp`, so it runs as
a custom ACP engine with your own Command Code sign-in. (Checked with
`command-code` 1.88.2.)

1. Install it: `npm install -g command-code`. This puts `cmd` on your `PATH`;
   on Windows the command is `cmdc`, because `cmd` is the Windows command
   prompt.
2. Sign in once from a terminal: run `cmd login` (`cmdc login` on Windows).
   On a server without a browser, create an API key in Command Code Studio
   instead and put it in the instance's `environment` as
   `COMMAND_CODE_API_KEY`; Seira passes it to the CLI.
3. Add the instance and restart Seira:

   ```json
   {
     "instances": {
       "command-code": {
         "driver": "customAcp",
         "displayName": "Command Code",
         "config": { "cli": "cmd acp" }
       }
     }
   }
   ```

   Use `"cmdc acp"` on Windows, and the full path when the npm global folder
   is not on the app's `PATH`: `which cmd` on macOS or Linux, or
   `where.exe cmdc` on Windows.
4. Pick **Command Code** for a bot. Its model menu shows **Agent default**,
   which runs Command Code's own default model; **Refresh models** lists the models
   it advertises once you're signed in.

Without a sign-in the chat shows ``Not authenticated. Run `cmd login` in a
terminal first.``: sign in from a terminal (step 2). A wrong
`COMMAND_CODE_API_KEY` shows `401 error: Invalid 'Authorization' header or
token.`

#### The built-in Command Code engine and its accounts

Seira also has Command Code as a built-in engine. It uses the login of
`cmd login`, or `COMMAND_CODE_API_KEY` when that is set, and never changes
either.

- A conversation stays with the account its first message ran on. When the login
  or the key changes, an earlier conversation sends nothing more: choose
  **Start fresh** in it, or start a new conversation. This also holds for
  conversations from before Seira kept track of the account.
- A fork, a new chat that continues the conversation, and a chat that took in its
  routine reports stay with that account too. On another account, search, recall
  and memory notes leave the conversation out. A routine that carries its last
  report starts without one, and a workflow step that gets the output of a step
  on the other account does not run. A chat stays with its account
  after you delete it, for the reports and outputs that outlive it. What a bot
  already wrote into its memory, told a teammate or put on the Board is not part
  of this.
- A server can hold more Command Code accounts, each with its own name, API key
  and home folder below `<data dir>/providers/command-code/`. Each is an AI of
  its own in the model menus. The owner or an admin adds one in **Settings → AI →
  Providers**: open Command Code, choose **Add another Command Code account**,
  then paste a key from Command Code Studio. The API does the same with
  `POST /api/instances/command-code-accounts` and `{"displayName": "Work"}`, then
  `auth/start` and `auth/complete` of the new instance.
- Seira reads each account's 5-hour and weekly usage from `api.commandcode.ai`
  with that account's own key, for the usage display and the AI pool. It reads
  none when `COMMANDCODE_API_ENV`, `COMMANDCODE_API_URL` or
  `COMMANDCODE_SANDBOX` points the CLI elsewhere.
- As with Claude and ChatGPT accounts, one Command Code account at a time can be
  in the AI pool, and at a usage limit a conversation moves from one account to
  another only after you turn on **Rotate accounts at the usage limit**.
- Added accounts work only where every bot runs in
  [the bot box](bot-box.md): on Seira Cloud, or on Linux with
  `SEIRA_BOT_BOX=1`. Elsewhere a bot's commands could read the other accounts'
  keys, so Seira refuses to add or run them.
- An added account's bots don't have the Git settings, SSH keys and other files
  that programs look for in `~`, because their home folder is the account's own.
  On a team's Seira Cloud it is the home folder Seira keeps for the people the
  bot works with.
- Signing out deletes the key from this server. It does not revoke the key: do
  that in Command Code Studio.

### Example: CodeBuddy

[CodeBuddy CLI](https://www.codebuddy.ai/docs/cli/installation) (Tencent) has an
ACP mode, `codebuddy --acp`, so it runs as a custom ACP engine with your own
CodeBuddy sign-in. These steps come from the vendor documentation. No Seira test
runs the real CLI.

1. Install it: `npm install -g @tencent-ai/codebuddy-code` (Node.js 18.20 or
   newer). The vendor also offers Homebrew (`brew install
   Tencent-CodeBuddy/tap/codebuddy-code`) and a native installer. Run
   `codebuddy --version` to check that `codebuddy` is on your `PATH`.
2. Sign in once from a terminal: run `codebuddy` and follow its sign-in
   prompt. On a server without a browser, create an API key on the vendor site
   for your region and put it in the instance's `environment` as
   `CODEBUDDY_API_KEY`. Seira passes it to the CLI. The vendor also accepts
   `CODEBUDDY_AUTH_TOKEN` (an OAuth bearer token), and it takes priority over
   `CODEBUDDY_API_KEY` when both are set.
3. Set the region. The international build is the default: leave
   `CODEBUDDY_INTERNET_ENVIRONMENT` unset. For the mainland China build, set it
   to `internal`. The package and the `codebuddy` command are the same for both
   builds. Only the region value and the sign-in or key site are different.
4. Add the instance and restart Seira:

   ```json
   {
     "instances": {
       "codebuddy": {
         "driver": "customAcp",
         "displayName": "CodeBuddy",
         "environment": { "CODEBUDDY_INTERNET_ENVIRONMENT": "internal" },
         "config": { "cli": "codebuddy --acp" }
       }
     }
   }
   ```

   Remove the `environment` line for the international build. Use the full
   path when the npm global folder is not on the app's `PATH`: `which
   codebuddy` on macOS or Linux, or `where.exe codebuddy` on Windows.
5. Pick **CodeBuddy** for a bot. Its model menu shows **Agent default**;
   **Refresh models** lists the models the CLI advertises once you are signed in.

For two accounts or two regions, add one instance for each (for example
`codebuddy` and `codebuddy-cn`), each with its own `environment`. The China
build needs no special code in Seira: one `customAcp` instance and the region
variable are enough. Other CodeBuddy variants (`ioa`, `cloudhosted`,
`selfhosted`) are for enterprise setups and need an extra `endpoint` setting in
the CLI's own `settings.json`. See the vendor documentation.

## Antigravity runtimes (`config.cli`)

By default, Seira manages Google's standalone ACP server. Select **Install
official Antigravity** in the model picker. Select **Sign in with Google**.
Each managed instance has its own Google profile.

If Seira says that the account still stores a token from a Google sign-in nobody
accepted, open **Settings → AI → Providers**, choose **Sign out** in the **⋯** menu
of **Google Gemini (Antigravity)**, and then select **Sign in with Google** again.

### Use an installed Antigravity CLI

Select this option only if you trust the current CLI account and its local rules.
The [Google CLI](https://antigravity.google/docs/cli/acp/) shares its login with other CLI sessions on the host.
A change of account in the terminal can affect chat in Seira.

1. Run `agy acp --help` on the computer that runs Seira.
2. Sign in there with `agy acp --login` if necessary.
3. Open **Settings → AI → Providers**.
4. Under **Google Gemini (Antigravity)**, expand **CLI path and updates**.
5. Select **Set CLI…**.
6. Enter `agy acp` in the manual field.
7. Save the setting.
8. Select **Sign in with Google** on that computer to authorize this instance.
9. Refresh the model picker.

If the executable is outside `PATH`, enter the full path followed by a space and `acp`.
For example, use `/opt/antigravity/agy acp`. On Windows, use the path to `agy.exe` followed by ` acp`.
Seira passes one argument directly to the executable. Do not add shell quotes, options, or a wrapper.

You can also edit the existing instance in `config.json`. Restart Seira after a file edit.

```json
{
  "instances": {
    "antigravity": {
      "driver": "antigravityAgent",
      "config": { "cli": "agy acp" }
    }
  }
}
```

Seira does not copy CLI credentials or show the managed account's quota for this instance.
Signing out in Seira disconnects the instance. The CLI retains its login.
For separate Google accounts, use managed instances. Adding an account from a CLI instance starts a managed instance.

Seira checks the session's [approval modes](approval-levels.md#antigravity-ask-edits-or-auto-full-access).
A turn stops if the session cannot confirm the selected level.
Use **Reset** to return to the managed server.

### Use a separate ACP server

A plain `agy` value keeps the default server selection.
To supply your own server, set `instances.<id>.config.cli` to its full executable path.
Keep the companion file in the same folder.

| System | Server | Companion |
| --- | --- | --- |
| Linux, macOS | `agy_acp_server.par` | `localharness_external` |
| Windows | `agy_acp_server.exe` | `localharness_external.exe` |

## Any OpenAI-compatible endpoint (no process at all)

The built-in `openai-compat` driver supports multiple instances, so a local
vLLM/LM Studio/Ollama-openai endpoint or any hosted compatible API is one
entry:

```json
{
  "instances": {
    "my-endpoint": {
      "driver": "openai-compat",
      "displayName": "My Endpoint",
      "environment": { "MY_ENDPOINT_KEY": "sk-…" },
      "config": {
        "url": "http://127.0.0.1:1234/v1",
        "apiKeyEnv": "MY_ENDPOINT_KEY",
        "model": "my-model"
      }
    }
  }
}
```

- `apiKeyEnv` names which `environment` value carries the key, so several
  instances can hold different keys without colliding.
- The driver lists the endpoint's `/models` when it can and keeps your
  `model` as a custom option either way.
- OpenAI-compatible instances support structured tools and image input. With a
  model that accepts both, the harness can mount the approved host, Local VM,
  VPS or built-in browser tools and return their screenshots to the model.
  The existing platform, computer-selection and approval checks still apply.
  Cloud (VPS) turns retain the selected API model in direct chats, rooms and
  routines, as they do for every engine with computer tools.
- Set `config.tools` to `false` for a model without tool support. Image support
  also depends on the chosen model; the driver cannot add vision to a text-only
  model. See [tool verification](verification/openai-tools.md) for scope and tests.

### Example: Alibaba Cloud Model Studio (Qwen)

Use the `openai-compat` instance above with your Model Studio API key and a
model ID enabled for your account. Set `config.url` to the base URL from
your Model Studio workspace, including `/compatible-mode/v1`:

| Region | Base URL |
|---|---|
| Beijing | `https://<workspace-id>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` |
| Virginia | `https://<workspace-id>.us-east-1.maas.aliyuncs.com/compatible-mode/v1` |
| Singapore | `https://<workspace-id>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` |
| Tokyo | `https://<workspace-id>.ap-northeast-1.maas.aliyuncs.com/compatible-mode/v1` |

Replace `<workspace-id>` with your workspace ID. The API key must come from
the same region as the endpoint; a mismatch can return HTTP 401 even when
the key is valid. The older `dashscope.aliyuncs.com` and
`dashscope-intl.aliyuncs.com` addresses still work. Both address formats show
the Qwen mark; the mark identifies the service, not the selected model's
capabilities or account access.

See [Alibaba Cloud's OpenAI-compatible API guide](https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope)
for current addresses, model availability and region requirements.

### Example: GLM through Z.ai or Zhipu BigModel

Open **Settings → AI → Providers**.
Select **Add provider**.
Choose **Z.ai GLM Coding Plan**.
Enter the plan key.
Seira runs Claude Code with a separate profile at `https://api.z.ai/api/anthropic`.
You can also select **Z.AI Coding Plan** in `opencode auth login`.
Choose a `zai-coding-plan/` model in OpenCode.
See the [supported tools](https://docs.z.ai/devpack/tool/others) and
[key types](https://docs.z.ai/devpack/notice/api-key-management).

The addresses below are for the general API. A Standard API key can incur separate charges.

Use the `openai-compat` instance above with a general API key from your
chosen service. Set `config.url` to its OpenAI-compatible base URL:

| Service | Base URL |
|---|---|
| Z.ai (international) | `https://api.z.ai/api/paas/v4` |
| Zhipu BigModel (mainland China) | `https://open.bigmodel.cn/api/paas/v4` |

Set `environment.MY_ENDPOINT_KEY` to that service's API key and keep
`config.apiKeyEnv` as `MY_ENDPOINT_KEY`. Set `config.model` to an exact model
ID available to your account, such as `glm-5.3`. The driver appends
`/chat/completions` to the base URL and attempts `/models` discovery; a
manually configured model stays selectable if discovery is unavailable.

Both services document this general API setup and their current model IDs
in their OpenAI compatibility guides. See the [Z.ai guide](https://docs.z.ai/guides/develop/openai/python)
and the [Zhipu BigModel guide](https://docs.bigmodel.cn/cn/guide/develop/openai/introduction).

### A model through an API engine has no shell of its own

An OpenAI-compatible instance is a chat engine inside Seira: no process, no shell. It runs a command only on a computer
Seira lends it (This computer, a Local VM or a Cloud VPS), with the same computer selection, approval level and folder
limits as for any other engine. On a server with no display, This computer is not available, so a bot you move to such an
instance can no longer run a script, read a file outside its turn folder or render an image, until you set up a Local VM
or lend a computer. The model section of the bot's settings shows a note when that may be the case, and the bot's own error says why.
See [bot-box](bot-box.md) and [folder-access](folder-access.md).

### DeepSeek Harness with your own gateway

To keep a shell with the same model and key, run the model through a CLI engine such as DeepSeek Harness (`dsh`). Choose
that engine for the bot yourself, in the bot's model settings: Seira does not switch it, and the engine's permissions,
approval level and folder limits still apply. A gateway that speaks the Anthropic Messages API can serve `dsh`. As
reported for `@deepseek-ai/dsh` 0.2.2-rc.1 (not covered by Seira's tests, so check against the `dsh` docs for your
version):

- Set `baseURL` for the provider in `$DSH_HOME/cordis.patch.yml`, with your gateway address in place of
  `<gateway-url>`. `dsh` refuses `DEEPSEEK_BASE_URL` in `$DSH_HOME/.env`.
- Keep the key in `DEEPSEEK_API_KEY` or in `dsh`'s own `$DSH_HOME/.credentials.yaml`. Never put it in the YAML file or in a bot's instructions.
- A custom model needs its own `models` entry in `dsh`'s configuration to appear in Seira's model picker.

## Notes

- `config.json` is written with mode 0600; values in `environment` are stored
  as plaintext in that file. Prefer keys scoped to the one engine.
- A typo'd `driver` or invalid `config` never breaks the app: the instance
  shows as unavailable with the reason, and the rest of the fleet loads.
