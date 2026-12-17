# Seira Desktop for the Mac App Store

Seira Desktop uses the bundle ID `bot.seira.desktop`.
It requires a separate App Store Connect record, version and app container.
The [Store workflow](../.github/workflows/mas-desktop.yml) leaves the direct download and Seira Companion unchanged.

## What the Store edition supports

The app starts a local server in an Electron utility process.
The app window loads the interface and saved conversations from this server.
The server sends live chat updates through Server-Sent Events.
It listens on `127.0.0.1` at the first available [Store port](../electron/desktop-ports.mjs) (`38799`, `48799` or `58799`).
The sandbox requires `com.apple.security.network.server` to accept these incoming connections.
The app stores conversations in its container.
The Mac App Store handles app updates.

Phone pairing is optional.
When you enable **Same Wi-Fi**, Bonjour lets your phone find this Mac through `_seira._tcp`.

The app includes the official OpenCode SDK for free chat models.
Read the data sharing notice before you select **Allow sharing with OpenCode**.
These models need no account or API key.
Some providers can keep messages or use them for training.
Keep personal and confidential information out of these chats.
Model availability and usage limits can change.
Seira cannot switch from a free model to a paid model automatically.

You can also use your own key with OpenAI, OpenRouter or an OpenAI-compatible chat API.
The model runs at the selected provider.
A second Seira installation is unnecessary.

1. Open **Settings → AI**.
2. For a custom provider, enter its base URL first.
3. Check the provider address and the data it will receive.
4. Select **Allow sharing** only if you agree.
5. Enter the provider key.

Consent covers the models at that address.
Remote providers require HTTPS.
Only a local provider on the Mac can use HTTP.
Select **Stop sharing** in **Settings → AI** to revoke consent.
Remove the saved key before you change a custom provider address.
Review the new address before you allow sharing again.

The Store edition excludes external AI installers, computer control, the built-in browser and MCP servers.
It also disables the separate updater, crash reports, live calls, speech services and image generation.
Hosted account sign-in, email subscriptions and public issue reports are unavailable in this edition.
See the [Store build configuration](../electron-builder.mas.cjs) for the packaged resources.

## Check a change

Use Node.js 24 and the pnpm version in [package.json](../package.json).
Run these commands from the repository root in an isolated build environment.

```sh
pnpm install --frozen-lockfile --child-concurrency=4
pnpm test:electron
pnpm exec vitest run --maxWorkers=4 server/mac-app-store.test.ts server/mac-app-store.e2e.test.ts
pnpm exec vitest run --maxWorkers=4 server/drivers/acp/store-opencode.test.ts
pnpm exec vitest run --maxWorkers=4 electron/updater.test.mjs electron/cua-launch.test.mjs electron/speech.test.mjs
pnpm exec vitest run --maxWorkers=4 src/components/onboarding/ConnectAi.test.ts src/components/settings/settings-index.test.ts
```

The [server test](../server/mac-app-store.e2e.test.ts) uses an isolated fixture and a simulated provider.
It checks consent, a bot reply and conversation history after a restart.
These tests cannot verify a Mac signature or an Apple distribution profile.
See [Verification](verification/README.md) for the fixture rules.

## Check the OpenCode worker

The Store build bundles [`@opencode/sdk` 2.5.1](../scripts/mas-sdk/package.json) in `Contents/Resources/ai/opencode.mjs`.
It excludes the native OpenCode CLI.
The [driver](../server/drivers/acp/store-opencode.ts) starts a JavaScript worker with a temporary home for each request.
The SDK uses an in-memory database.
The worker permits text inference only and disables tools and integrations.

The worker reads the embedded model list.
It accepts only active models from the `opencode` provider with a `-free` suffix and zero prices in every tier.
It excludes Nemotron models.
A model in the list can still reach its provider's usage limit.

Run these commands to build and check the worker separately.

```sh
npm ci --prefix scripts/mas-sdk --ignore-scripts --no-audit --no-fund --maxsockets=4
node scripts/mas-opencode.mjs
node --experimental-strip-types scripts/verify-mas-opencode.ts
```

The [worker check](../scripts/verify-mas-opencode.ts) uses an isolated fixture.
It checks the model list before consent, after consent and after you revoke consent.
It sends no chat messages.

## Prepare listing images

Use Chrome and a new output directory outside the repository.
Set `SEIRA_CDP_CHROME` if Chrome is outside the default location.

```sh
pnpm build
output_dir="$(mktemp -d)"
node --experimental-strip-types scripts/mas-gallery.ts "$output_dir/raw"
```

The [gallery script](../scripts/mas-gallery.ts) captures sample conversations with a simulated provider in a browser fixture.
Both sets use the English interface and the Mac keyboard layout in Chrome.
Inspect the English and Indonesian conversations before you use the images.
Verify the same views in the signed development app.

For optional captions, supply two PNG backgrounds at `$output_dir/art/midnight.png` and `$output_dir/art/pearl.png`.
Then run the layout script.

```sh
node --experimental-strip-types scripts/mas-gallery-layout.ts "$output_dir"
```

The [layout script](../scripts/mas-gallery-layout.ts) writes the images with captions to `$output_dir/frames`.
Neither script publishes images.

## Prepare the signing identities

Use one Apple Developer team for the app ID, certificates and provisioning profiles.
Create the macOS app record in App Store Connect before package validation.
Use the [Electron signing guide](https://www.electronjs.org/docs/latest/tutorial/mac-app-store-submission-guide) to select the certificate types.
Include the [Intel runner UDID](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) in the development profile.

Configure the following secrets in the protected `release` environment.
Export each signing identity with its private key.
Keep credentials and provisioning profiles outside the repository.

| Secret | Value |
| --- | --- |
| `MAS_DEV_PROFILE` | Base64-encoded macOS development profile |
| `MAS_DEV_P12` | Base64-encoded Apple Development identity in PKCS#12 format |
| `MAS_STORE_PROFILE` | Base64-encoded Mac App Store distribution profile |
| `MAS_STORE_P12` | Base64-encoded Apple Distribution identity in PKCS#12 format |
| `MAS_INSTALLER_P12` | Base64-encoded Mac Installer Distribution identity in PKCS#12 format |
| `MAS_P12_PASSWORD` | Common password for the three PKCS#12 files |
| `APPLE_API_KEY_P8_BASE64` | Base64-encoded App Store Connect private key |
| `APPLE_API_KEY_ID` | App Store Connect key ID |
| `APPLE_API_ISSUER_ID` | Issuer ID for that key |

Give the API key access to validate and upload builds for this app.
Keep the `release-approval` environment and the [release gate](../scripts/release-gate.mjs) in place.

## Build and verify on macOS

The workflow uses Xcode on a clean Intel Mac runner.
It builds one universal app for Intel and Apple silicon.
It sets `MAS_APP_VERSION` from the version input and `MAS_BUILD_NUMBER` from the run number and attempt.
Each signing step sets `MAS_PROVISIONING_PROFILE` to the absolute path of its own profile.

| Command | Purpose |
| --- | --- |
| `pnpm package:mas:prepare` | Build the interface, server, Companion resources, SSH library and OpenCode worker. |
| `pnpm package:mas:dev` | Sign the development app and verify both architectures. |
| `node scripts/smoke-mas.mjs` | Start the development app twice on a clean GitHub Actions Mac. |
| `pnpm package:mas` | Create a signed distribution package with signature checks. |

The [launch check](../scripts/smoke-mas.mjs) stops if the Mac already has a Seira Desktop container.
Use a fresh runner if this check fails.
Keep existing user data intact.
The check requires a local renderer, the app's own server, container storage and Store updates.
On each launch, it checks the SDK version and the embedded list for a free model.
It exercises the Intel build on that runner.

The [package check](../scripts/verify-mas.mjs) verifies the signatures of both architectures.
It compares the packaged worker with the build output.
The [import check](../scripts/mas-imports.mjs) runs `nm` on each architecture in each Mach-O file.
A restricted ICU import stops the workflow before upload.

## Validate and upload

1. Select **Seira Desktop for the Mac App Store** in GitHub Actions.
2. Select `main`.
3. Enter the three-part Store version, such as `1.0.0`.
4. Leave `upload` off for a validation run.
5. Check the commit, signing results and Apple validation result.
6. Set `upload` on when the release is ready.
7. Enter the bundle ID and version in `upload_target`, for example `bot.seira.desktop@1.0.0`.
8. Start the upload run.

Each run builds a new package.
The workflow validates that run's package before upload and records its SHA-256 digest in the run summary.
It stops on a failed check.
The distribution package path is `release/mas-universal/Seira-Desktop-<version>-universal.pkg`.

An [upload](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) sends a build to App Store Connect for processing.
The workflow ends before review submission or public release.
Check the processing result in App Store Connect.
Select the correct build.
Complete the Store listing.
Explain the server entitlement in **App Review Information**.
Include the loopback ports and the following verification steps.

1. Open Seira Desktop.
2. Run `lsof -nP -iTCP:38799 -iTCP:48799 -iTCP:58799 -sTCP:LISTEN` in Terminal.
3. Find the Seira server on `127.0.0.1`.
4. Quit Seira Desktop.
5. Run the command again to confirm that the Seira server stopped.

These steps need no phone, account or API key.
Submit the version for review only after the required checks pass.
Verify the public Mac listing and version after release.
