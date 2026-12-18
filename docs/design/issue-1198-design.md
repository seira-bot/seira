# Issue 1198 — Native Shell evaluation

This is a written evaluation for #1198. It is not approval to build. It
changes no code.

## Recommendation

Keep the Electron shell. Do not start a migration to a native shell now.

A native shell would remove the bundled Chromium from the app window. It would
not remove the large parts of each installer, and it would break or put at
risk four things that ship today: the Windows Store package, the update path
of installed users, the server that runs on Electron's own Node, and the
Linux rendering fixes. The maintenance problem is real, but a smaller change
handles most of it (see [What to do instead](#what-to-do-instead)).

Look at this again only if one of these becomes true:

- a measurement shows that the Electron runtime is most of the installer size
  (see [The measurable benefit](#the-measurable-benefit)), or
- Electron drops a platform or store that Seira needs.

## What "native shell" means

The issue names no framework. The proposal fits two mature projects that draw
the app window with the operating system's own web view instead of a bundled
Chromium:

| Framework | Backend language | Web view per OS | Upstream docs |
| --- | --- | --- | --- |
| Tauri 2 | Rust | WebView2 (Chromium-based Edge) on Windows, WKWebView on macOS, WebKitGTK on Linux | [Webview versions](https://v2.tauri.app/reference/webview-versions/), [Process model](https://v2.tauri.app/concept/process-model/) |
| Wails 3 | Go | the platform's native web view | [Wails v3 docs](https://v3.wails.io/), [releases](https://github.com/wailsapp/wails/releases) |

Writing our own shell per OS (Swift with WKWebView, C# with WebView2, GTK with
WebKitGTK) is a third option. It would triple the shell code, so this note does
not consider it further.

Tauri 2 is the realistic candidate. Wails 3 spent a long time in alpha and
beta, and search results conflict on whether a stable 3.0.0 has shipped
(unverified). Its release notes also list one security advisory as only partly
fixed.

## The current shell

Facts from `main` at the time of writing:

- `package.json` pins `electron` `^43.8.12`, `electron-builder` `^26.15.3` and
  `electron-updater` `^6.8.9`.
- `electron/` holds 287 modules that are not tests, about 48,000 lines, and
  299 test files.
- `electron/main.mjs` imports 22 Electron APIs, among them `WebContentsView`,
  `utilityProcess`, `safeStorage`, `desktopCapturer`, `globalShortcut`,
  `powerSaveBlocker`, `powerMonitor`, `systemPreferences` and `Tray`.
- The main process registers 226 `ipcMain` handlers outside tests, and
  `electron/preload.cjs` makes 331 `ipcRenderer` calls.
- The local server runs in `utilityProcess.fork` (`electron/main.mjs`, the
  server fork). Agent CLIs reuse the Electron binary as Node through
  `ELECTRON_RUN_AS_NODE` (`server/drivers/claude.ts`,
  `server/drivers/claude-keepwarm.ts`, `server/env-path.ts`). The
  `electron-builder.yml` comment says the app ships no `node_modules` and runs
  on Electron's own Node.
- The bots' browser does not use the app window's Chromium. Installers bundle
  their own Chromium Headless Shell and `agent-browser`
  ([Browser-ready desktop packages](../browser-packaging.md)).

## The maintenance problem it would solve

The cost that a native shell targets is Chromium and Electron churn:

- Electron ships a major version every 8 weeks and supports only the latest
  three ([Electron releases](https://www.electronjs.org/docs/latest/tutorial/electron-timelines)).
  Seira must move to a new major about every 6 months to stay supported.
- 21 modules in `electron/` carry a comment that works around a behavior of a
  specific Electron version ("Electron 43: ..."). Examples:
  `electron/boot.mjs` (the `ready` event and top-level await),
  `electron/app-frame-guard.mjs` (frame origin `"null"`),
  `electron/app-permissions.mjs` (`getDisplayMedia` routed through `media`),
  `electron/ask-prompt.mjs` (a synchronous message box on macOS) and
  `electron/cloud-sync-main.mjs` (a Documents folder that Windows cannot
  resolve). Each new major can change any of these.
- `electron/linux-gpu.mjs` keeps software rendering on NVIDIA because
  Chromium's GPU process crashed and left an invisible window over the app.

## The measurable benefit

The one benefit that can be measured is installer size. Release v0.1.201
ships these sizes (from the GitHub release assets):

| Asset | Size |
| --- | --- |
| Windows `setup.exe` | 269 MiB |
| Linux `.deb` | 279 MiB |
| Linux AppImage | 324 MiB |
| macOS arm64 `.dmg` | 324 MiB |
| macOS x64 `.dmg` | 343 MiB |

These installers also hold the server, the UI, the bundled Chromium Headless
Shell, DuckDB, cloudflared, Android platform tools and the computer use driver
(`electron-builder.yml`, `extraResources`). A native shell keeps all of these.
It must also add a Node runtime for the server (see the next section). The
share of each installer that the Electron runtime takes was not measured for
this note. Measure it before reopening the question: unpack one installer and
compare the Electron framework folder with the rest.

A native shell would not end the per-OS upgrade work. It moves the work to
three web engines that the app does not control: WebView2 updates itself on
Windows, WKWebView follows the macOS version, and WebKitGTK follows the
distribution. Tauri's own docs say that WebKitGTK versions vary by distribution
and are hard to track ([Webview versions](https://v2.tauri.app/reference/webview-versions/)).

## Migration risk

High. The main risks:

1. **The server needs Node.** Tauri and Wails ship no JavaScript runtime. The
   server would run as a Node binary next to the app
   ([Tauri: Node.js as a sidecar](https://v2.tauri.app/learn/sidecar-nodejs/),
   [Tauri: sidecar](https://v2.tauri.app/develop/sidecar/)). Every
   `ELECTRON_RUN_AS_NODE` path in `server/` and `electron/` must change, and
   the Node binary must be signed and notarized on macOS and allowed in the
   App Store sandbox.
2. **A rewrite of the main process.** The 48,000 lines in `electron/` are
   JavaScript that runs in Electron's main process. Tauri's core is Rust;
   Wails' core is Go. The 226 IPC handlers and the preload contract
   (`electron/bridge-contract.json`, `electron/preload.cjs`) must be redone as
   Tauri commands or Wails bindings, with their 299 test files.
3. **Three web engines instead of one.** The UI is tested on Chromium today.
   On macOS and Linux it would render in WebKit. CSS (for example the
   backdrop blur that `electron/linux-gpu.mjs` already turns off), media
   capture and clipboard behavior must be tested again on each engine.
4. **Linux graphics are not better.** Tauri documents blank or white windows
   on NVIDIA with WebKitGTK. The fix, `WEBKIT_DISABLE_DMABUF_RENDERER=1`,
   costs speed and can break `backdrop-filter`
   ([Tauri: Linux graphics issues](https://v2.tauri.app/develop/debug/linux-graphics/),
   [WebKit bug 303811](https://bugs.webkit.org/show_bug.cgi?id=303811)).
   This is the same trade-off as `electron/linux-gpu.mjs` today.
5. **Moving installed users.** Every installed copy updates with
   `electron-updater` (`electron/updater.mjs`). The last Electron release must
   install the new app, keep `userData`, keep the saved credentials that
   `safeStorage` encrypted, and keep the single-instance lock and the
   `seira://` protocol. A failure here strands users on an old version, as
   the `electron-builder.yml` comment on `latest.yml` warns.

## Compatibility with current features

| Feature | Today | With Tauri 2 |
| --- | --- | --- |
| Local server | `utilityProcess.fork` on Electron's Node | Node sidecar binary; supported but new to sign, package and supervise |
| Saved credentials | `safeStorage` (`electron/secure-credentials.mjs`, `electron/keyring-storage.mjs`) | Needs a keyring plugin or Rust crate; existing encrypted data must be migrated (unverified that it can be read outside Electron) |
| Tray, global shortcut, notifications, power events, open at login | Electron APIs in `electron/main.mjs` | Tauri plugins exist for most; each needs a port and new tests |
| Several web views in one window (rail, home, desktop viewer) | `WebContentsView` (`electron/chrome-rail.mjs`, `electron/main.mjs`) | Unverified whether Tauri 2 supports several web views per window on every OS; needs a prototype |
| Screen preview and screen share | `desktopCapturer`, `setDisplayMediaRequestHandler` | No direct equal; WebKitGTK display capture depends on its version (unverified per distribution) |
| Crash reports | `crashReporter` (Crashpad, `electron/crash-report.mjs`) | No built-in equal; needs a separate crash handler |
| Updates, macOS and Windows | `electron-updater`: Squirrel.Mac zip, NSIS, quiet install (`electron/updater.mjs`) | Tauri updater plugin with its own signed update files and key ([Tauri updater](https://v2.tauri.app/plugin/updater/)); a different feed format |
| Updates, Linux | Hands off to the package manager (`electron/package-install-command.mjs`) | Same hand-off would have to be rebuilt |
| Computer use | `cua-driver` binaries outside ASAR, started by `electron/cua.mjs` | The driver is shell-independent; the host code must be ported |
| Mac App Store | `electron-builder.mas.cjs`, `process.mas`, the server in a utility process ([Mac App Store](../mac-app-store.md)) | Tauri documents App Store builds ([Tauri: App Store](https://v2.tauri.app/distribute/app-store/)); the Node sidecar inside the sandbox is untested |
| Microsoft Store | `appx` target in `electron-builder.yml` | Tauri builds EXE and MSI only; the Store listing must link to the unpacked app, and there is no MSIX output ([Tauri: Microsoft Store](https://v2.tauri.app/distribute/microsoft-store/)). A regression for the current Store package |
| Linux packages | AppImage, deb, pacman, snap, Flatpak | Tauri bundles AppImage, deb and rpm; snap and Flatpak have distribution guides ([Tauri: distribute](https://v2.tauri.app/distribute/)); pacman needs its own packaging (unverified) |

## What to do instead

These reduce the Electron maintenance cost without a migration:

- Keep each Electron workaround in one module with a test, as today, and name
  the Electron version in the comment. An upgrade then means a search for
  "Electron 43" and a run of `pnpm test:electron`.
- Upgrade one major at a time, about every 6 months, inside the supported
  window, instead of skipping majors.
- Before any future decision, measure the size of the Electron framework in
  one unpacked installer.

## Sources and verification

Repository facts come from `main` and the v0.1.201 release assets. Upstream
facts come from web search results of the linked pages; the pages themselves
could not be opened from the environment that wrote this note. These points
are unverified and marked so above: whether Wails 3.0.0 is a stable release,
whether `safeStorage` data can be read outside Electron, several web views per
window across engines, WebKitGTK display capture per distribution, and pacman
packaging for Tauri.
