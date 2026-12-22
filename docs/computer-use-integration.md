# Computer use & browser use in Seira

Decision doc, 2026-08-12. How bots in Seira get local computer use and
browser use. macOS, Windows x64 and packaged Ubuntu x64 builds use an out-of-the-box,
release-pinned provider; source/dev Ubuntu may use a separately installed provider. Based
on a survey of OSS chat-app MCP hosts, macOS control servers,
browser-automation stacks, and the local `cua` / `axstream` code on this
machine.

## TL;DR architecture

```text
Electron main process
├── CUA host  ──spawns──▶  cua-driver (bundled on macOS, Windows x64 and packaged Ubuntu x64)
│     platform permission boundary               │ private Unix socket / Windows named pipe
├── WebContentsView pool (embedded browser, persist: partitions per bot)
│     driven via webContents.debugger (CDP) — zero-install browser use
└── server/ harness (drivers spawn agent CLIs with --mcp-config)
      ├── computer-proxy-local.ts  ──▶ forwards MCP tool calls to driver socket
      └── computer-proxy.ts (existing) ──▶ remote/cloud (VPS) computer
```

- **Plugins = MCP servers over stdio.** The Plugins panel toggles which MCP
  servers get injected into each bot's `--mcp-config`. Same pattern as Claude
  Desktop / Cherry Studio / LibreChat.
- **Local desktop use = `cua-driver`**. macOS packages the Rust Mach-O in app
  Resources; Windows x64 packages `cua-driver.exe`, its background helper and the
  matching UniFFI SDK outside ASAR; Ubuntu x64 packages the certified 0.41.3 ELF
  plus its cursor-theme sidecar outside ASAR. Each remains paired with the
  application release. The Linux support applies to the Ubuntu 24.04 GNOME/Xorg
  beta and guarded GNOME/Wayland beta;
  remote/cloud (VPS) computers and the isolated Local VM remain separate providers.
  NOT Swift — the Swift file everyone remembers
  (`examples/embedded-host-macos/ExampleAgentHarness.swift`) is a 165-line
  reference host showing the embedding pattern, not the driver.
- **Browser use = the app's own Chromium first.** Electron *is* Chromium;
  embed pages in `WebContentsView` and drive them via the built-in
  `webContents.debugger` CDP transport. No Chrome dependency, no 281MB
  Playwright download, and the user watches the bot browse inside the chat.

Windows supports **This computer** through the app-owned embedded
CUA host. It uses a private named pipe and does not adopt a separately running
Cua driver. The Windows packager checks the SHA-256 of newly downloaded upstream
ZIPs and checks executable versions against the SDK before staging. Cached,
native-package and `CUA_DRIVER_PATH` executables receive the version check,
without that ZIP checksum check. See
[`scripts/prepare-cua-win.mjs`](../scripts/prepare-cua-win.mjs) and the Windows
`extraResources` in [`electron-builder.yml`](../electron-builder.yml). The
Windows CUA host smoke job in [CI](../.github/workflows/ci.yml) exercises the
staged host and read-only lending. Preview-only screen capture is a separate
capability and is currently unavailable on Windows.

## Local desktop use: CUA only — Electron owns the driver lifecycle

**Decision (Milind, 2026-08-12): CUA is the ONLY local desktop-control provider.
No cliclick, no robotjs/nut.js, no Python computer-server, no fallbacks.**
All local desktop-control and input actions go through the validated
`cua-driver` binary. Linux screen preview uses the supported Xorg or
user-initiated XDG portal capture path and is not a control provider. This rule
does not replace remote/cloud computers or the isolated Local VM provider. Local
alternatives evaluated and rejected:

The Ubuntu GNOME beta uses the same official CUA provider with the Phase 5
supply-chain contract tracked in [upstream issue #113](https://github.com/milind-soni/OpenMausBot/issues/113): pinned archive
and inner hashes, exact archive allowlist, outside-ASAR resources, full notices/SBOM, no runtime download/update,
and fail-closed packaged discovery. Electron still owns a private embedded daemon/socket, and the harness only
receives the validated MCP proxy contract. Xorg is tracked in [upstream issue #79](https://github.com/milind-soni/OpenMausBot/issues/79);
GNOME/Wayland additionally requires WinRects v8 plus the exact Cua health-report contract tracked in
[upstream issue #109](https://github.com/milind-soni/OpenMausBot/issues/109).

| Option | Verdict |
| --- | --- |
| cua `computer-server` (Python/FastAPI) | ✗ 200MB+ frozen Python, second TCC prompt under wrong identity |
| axstream / cliclick / robotjs-class | ✗ rejected — CUA-only policy |
| **cua-driver binary, embedded mode** | ✓ THE provider: one contract, 20+ tools, its own stdio MCP proxy + socket daemon + TS SDK (`@trycua/cua-driver`), agent-cursor overlay, permission tooling |

### This PC on GNOME Wayland

This access contract is a design for the embedded driver. It does not certify a
GNOME release. A screen preview alone never authorizes control.

#### Start and stop access

When the person selects **This PC**, explain that the bot can see the shared
screen, move the pointer, click and type. Input can affect the focused app even
outside the shared view. Ask the person to close sensitive windows first.

The driver opens one [RemoteDesktop session](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html).
Use `CreateSession`, then `SelectDevices` for the keyboard and pointer. Call
[ScreenCast.SelectSources](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html)
on that session before `RemoteDesktop.Start`. The person chooses the screen and
approves control in the system dialog. Check the returned devices and streams.
Use `ScreenCast.OpenPipeWireRemote` for the approved stream. Do not request
clipboard access, touch input or persistent access. Do not save a restore token.

| Access | How to allow it | How to stop it |
| --- | --- | --- |
| Screen contents | Select the screen to share in the system dialog. | Stop sharing in GNOME or select **Stop control** in Seira. |
| Pointer and keyboard | Allow both devices in the system dialog. | Stop sharing in GNOME or select **Stop control** in Seira. This releases both devices and the stream. |
| Accessible app controls and window positions | The driver needs the AT-SPI bus and the WinRects v8 extension. Explain this before start. These are separate from the portal grant. | Stop control to disconnect the driver from AT-SPI. Disable WinRects in GNOME Extensions to remove its window access. |

On **Stop control**, close the portal session with `Session.Close`. On that
action, a portal `Closed` signal, or loss of a required capability, reject new
actions, discard queued input, close the stream and stop the driver. Do not wait
for the next periodic check. Require a new user action before another prompt.

#### Decide whether control is available

Use the existing [Wayland report validator](../electron/cua-linux-runtime.cjs).
The driver returns `health_report` with schema version `"1"`, platform `linux`,
the expected driver version and one entry per check. Each entry has a unique
name, a status and a message. Include a recovery hint for each failure.

| Required check | Report a failure when |
| --- | --- |
| `ax_capability` | The driver cannot reach AT-SPI. |
| `screen_capture_capability` | The person refused capture or the selected stream is unusable. |
| `wayland_backend` | Either input device is missing, the portal closed, or WinRects cannot activate the target. |

Report `degraded` for partial access and `failed` for refusal of all access.
Use `skip` for checks that could not run. Only `overall: ok` with all three
checks set to `pass` permits control. Treat a missing or invalid report as
unavailable. If the person cancels before a report exists, close the session.

For example, if the screen is available but the pointer is missing, report
`wayland_backend` as `fail`, close the stream and show “This PC needs mouse
and keyboard access. Select This PC to try again.” After cancellation, show
“Sharing stopped.” If a required component is missing, show “This PC is
unavailable. Choose another computer.” Keep driver messages out of the chat.
Never switch computers automatically.

### The rules (from `cua/libs/cua-driver/rust/Skills/cua-driver/EMBEDDING.md` — read it end to end)

1. **Spawn from the Electron main process, never from the server/gateway
   layer.** macOS TCC attributes a spawned child to its "responsible process".
   Spawned from Electron main → the grant is Seira's, users see ONE
   prompt named Seira, and the bundled driver inherits it. Spawned from
   a Node gateway/daemon → the identity silently becomes the gateway's and
   `check_permissions` cannot detect the misattribution. The harness must ask
   Electron main for the driver socket path over IPC, not spawn the driver.
2. Use `EmbeddedCuaDriverHost` from `@trycua/cua-driver`
   (`libs/cua-driver/typescript/src/embedded.ts`, Electron helpers in
   `src/electron.ts`: `requestMacOSPermissions`, `hasRequiredMacOSPermissions`,
   `openMacOSScreenRecordingSettings`). Working reference:
   `typescript/test/electron-main-fixture.mjs`.
3. Env: `CUA_DRIVER_EMBEDDED=1` (exact value) + `CUA_DRIVER_HOST_BUNDLE_ID`.
   Permission mode `standard`.
4. Lifecycle: defer `before-quit` until `await embedded.stop()`; after a TCC
   grant change, destroy clients → `restart()` → reconnect (macOS caches TCC
   per process).

### macOS packaging target

- Ship the binary at `Seira.app/Contents/Resources/cua-driver`,
  **outside the ASAR**, executable bit preserved (electron-builder
  `extraResources`).
- **Re-sign it with our Team ID** before signing + notarizing the app (the
  installed copy is signed by trycua `YCK386LBJ7`). Biggest new build step.
- Info.plist: `NSAccessibilityUsageDescription`,
  `NSScreenCaptureUsageDescription` (mirror `/Applications/CuaDriver.app`'s
  strings).
- Onboarding: check → explain in-app → deep-link Settings panes
  (`x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`
  and `?Privacy_ScreenCapture`). Expect macOS 15's ~monthly screen-recording
  re-prompt; the `persistent-content-capture` entitlement is Apple-gated and
  not realistically available to us.

### MCP exposure: the official `cua-driver mcp` proxy (no custom proxy)

Do NOT hand-roll a socket proxy. The driver ships its own stdio MCP proxy:

```
cua-driver mcp                              # standalone (attaches to running daemon)
cua-driver mcp --embedded --socket <path>   # embedded (host-owned daemon)
```

It speaks line-delimited JSON-RPC 2.0 on stdin/stdout, executes nothing
itself, and forwards to the host-owned daemon. Verified round-trip against the
installed `CuaDriver.app` binary:
`tools/call get_screen_size` → `{"width":1512,"height":982,"scale_factor":1}`.

So the harness just adds one entry to a bot's `--mcp-config`:

```jsonc
{ "mcpServers": { "computer": {
    "command": "<cua-driver binary>",
    "args": ["mcp", "--embedded", "--socket", "<socketPath>"],
    "env": { "CUA_DRIVER_EMBEDDED": "1", "CUA_DRIVER_HOST_BUNDLE_ID": "com.opengrokbot.app" }
} } }
```

Electron main keeps that descriptor in `<userData>/cua-connection.json` (see
`electron/cua.mjs`), but no server reads it from there: the app hands it to the
one server it launched over that child's private utility-process port
(`electron/local-computer-grant.mjs` → `server/desktop-computer.ts`), and sends
it again on every change. Only that server injects the block, so a second
Seira server on the same computer (a copy run from source, a demo) never
finds this computer. Before a bot's first action on the person's own computer
in a request, unless the person picked this computer as the place, the person
is asked once in plain words (`server/your-computer-consent.ts`), at every
approval level. The driver's own non-idempotent-action safety and
the `ax → ax_fg → cgevent → cgevent_fg → cgevent_hid` delivery ladder
(background pid-addressed input first — does not steal the user's cursor) are
handled inside the binary; the host adds nothing.

Driver tool surface (per `cua-driver list-tools`): start_session, click,
double_click, right_click, drag, scroll, type_text, press_key, hotkey,
move_cursor, get_window_state, get_desktop_state, get_accessibility_tree,
list_windows, list_apps, launch_app, bring_to_front, check_permissions,
get_screen_size, zoom, screenshot. AX element paths are preferred over pixel
coordinates and work on backgrounded/hidden windows.

### Policy: CUA is the only computer-use path

No axstream, no cliclick, no robotjs/nut.js, no Python computer-server. If a
capability is missing (e.g. OCR-anchored clicking), it is added to cua-driver
upstream or requested as a driver tool — never bolted on beside it. This keeps
one TCC identity, one binary to sign/notarize, and one behavior contract.

Saved steps repeat a
bot's earlier run on this computer by re-issuing the driver's own recorded tool
calls through the same gated bridge (`server/local-computer-proxy.ts`), each
target looked up fresh by app, window title and accessibility label, never by
pixel: it adds no input route, binary or permission identity beside cua-driver.
It replays only at Full access where the person picked this computer as the
place, so a replay never skips the one-time question above.

### Facts about this computer need no screen

A question such as "check this computer's specs" is not computer use. In a bot's own chat, when Seira starts the engine's
own CLI on the person's computer (`server/engine-shell.ts`), the prompt tells the bot that its shell runs there and that
read-only commands answer such a question, also when screen control is not available. Its approval level still applies,
and the prompt tells it to keep to its folders.

In every other case the prompt says that Seira cannot tell where the bot's shell runs, so the bot names that limit and
does not report another machine's facts: an API engine, a custom ACP agent, Hermes (its settings can send commands
elsewhere), a CLI path that is not the engine's own program (`ssh host codex`, a wrapper script), and a bot or instance
whose own tools are narrowed. A wrapper that has the same name as the engine's program is not recognized. Group rooms get
neither text.

## Browser use: three tiers

1. **Default, zero setup: embedded browser.** `WebContentsView` inside the
   chat UI, `persist:bot-<id>` session partitions (logins survive restarts,
   per-bot isolation), normalized Chrome UA. Drive via `webContents.debugger`
   (built-in CDP: `Input.*`, `Runtime.*`, `Page.*`,
   `Accessibility.getFullAXTree` for playwright-mcp-style snapshot refs) +
   `capturePage()` for vision. User can grab the mouse mid-task for logins /
   CAPTCHAs, then hand back. Known limit: Google OAuth blocks embedded
   webviews — route Google-account flows to tier 2/3.
2. **Opt-in "use my real Chrome": extension bridge.** Chrome 136+ killed
   `--remote-debugging-port` on the default profile (do NOT build the old
   CDP-relaunch flow). The surviving path is playwright-mcp `--extension`
   mode (or Browser MCP) + the Web Store "Playwright Extension" — drives the
   user's logged-in tabs via `chrome.debugger`. Requires an extension install,
   so opt-in only.
3. **Opt-in power tier: bundled `@playwright/mcp`** launching system Chrome
   (`--browser chrome`, its default — no download when Chrome exists),
   persistent profile dir so logins stick. Optionally chrome-devtools-mcp for
   perf/Lighthouse/network tasks.

Skip browser-use (Python; wants to own the agent loop; even their own desktop
app doesn't embed it).

## Rollout order

1. `computer-proxy-local.ts` + spawn `cua-driver mcp` directly from Electron
   main in dev (unsigned dev builds inherit the terminal/Electron grant).
2. Permission onboarding UI (Plugins panel → "Computer" plugin card: status,
   grant buttons, deep links).
3. Embedded browser pane + a minimal CDP toolset (navigate / snapshot /
   click-ref / type / screenshot) exposed as the "Browser" plugin.
4. Packaging: extraResources + re-sign + notarize; wire
   `EmbeddedCuaDriverHost` for production.
5. Later: extension bridge, playwright-mcp tier. (Macro record/replay shipped
   as saved steps.)
