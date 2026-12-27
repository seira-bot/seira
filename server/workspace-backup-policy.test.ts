import { describe, expect, it } from "vitest";
import { ephemeralWorkspaceTokenPath, excludedWorkspaceAuthPath, liveDataEnginePath, omittedFromWorkspaceBackup, portableWorkspaceConfig, redownloadedOrgLibraryPath, restoredWorkspaceConfig, signInPeoplePath } from "./workspace-backup-policy.ts";

describe("workspace backup data boundary", () => {
  it("exports ordinary settings only and retains destination connection sections unchanged", () => {
    const connections = {
      xai: { key: "xai-secret", url: "https://source.example" },
      anthropic: { key: "claude-secret", url: "https://claude.example" },
      openaiCompat: { key: "api-secret", url: "https://api.example", model: "model", provider: "provider" },
      composio: { apiKey: "composio-secret", userId: "source-account", sessionId: "source-session" },
      box: { token: "boat-secret" }, opencodeGo: { apiKey: "go-secret" },
      tts: { key: "voice-secret", fishKey: "fish-secret", voice: "source-voice", provider: "fish" },
      imageGen: { key: "image-secret", customApiKey: "custom-secret", customUrl: "https://images.example/v1", provider: "custom" },
      instances: { source: { driver: "claudeAgent", environment: { ORDINARY_NAME: "env-secret" }, config: { unknown: "driver-secret" } } },
      mcpServers: { source: { command: "mcp", args: ["arg-secret"], env: { ORDINARY: "env-secret" }, headers: { Authorization: "Bearer header-secret" } } },
      futureConnection: { unrecognizedField: "future-secret" }, apiKey: "legacy-secret",
      defaultModelSelection: { instanceId: "source", model: "source" },
      signIn: { admins: ["source@example.com"] }, customDomain: "source.example", vps: { sshAlias: "source" },
      cliStartup: { access: "public-url", publicUrl: "https://source.example" },
    };
    const portable = portableWorkspaceConfig({ ...connections, language: "ja", features: { browser: true }, profile: { name: "Example" } });
    expect(portable).toEqual({ profile: { name: "Example" }, language: "ja", features: { browser: true } });
    const restored = restoredWorkspaceConfig(portable, { ...connections, language: "en", budgets: { monthlyUsd: 12 } });
    expect(restored).toEqual({ ...connections, ...portable });
    expect(restored.instances).toBe(connections.instances);
  });

  it("leaves the helper model with the destination: a restored backup never names one and never clears the destination's", () => {
    // it names one of this machine's provider instances, and switching it on sends bots' text to that provider
    const portable = portableWorkspaceConfig({ helper: { instanceId: "claude" }, language: "ja" });
    expect(portable).toEqual({ language: "ja" });
    expect(restoredWorkspaceConfig(portable, {})).not.toHaveProperty("helper");
    expect(restoredWorkspaceConfig(portable, { helper: { instanceId: "openrouter" } }).helper).toEqual({ instanceId: "openrouter" });
  });

  it("never brings the automatic cleanup back on, which would remove what was just restored", () => {
    const portable = portableWorkspaceConfig({ threads: { maxConcurrentPerBot: 4, cleanupDays: 30 } });
    expect(restoredWorkspaceConfig(portable, { threads: { maxConcurrentPerBot: 2, cleanupDays: 90 } }).threads).toEqual({ maxConcurrentPerBot: 4 });
  });

  it("keeps the destination's own computer-sharing switch, whatever the backup says", () => {
    const portable = portableWorkspaceConfig({ features: { browser: true, sharedComputers: true } });
    expect(restoredWorkspaceConfig(portable, { features: { sharedComputers: false } }).features).toEqual({ browser: true, sharedComputers: false });
    expect(restoredWorkspaceConfig(portable, {}).features).toEqual({ browser: true });
    expect(restoredWorkspaceConfig(portableWorkspaceConfig({ features: { sharedComputers: true } }), {})).not.toHaveProperty("features");
    expect(restoredWorkspaceConfig({}, { features: { sharedComputers: true, browser: true } }).features).toEqual({ sharedComputers: true });
  });

  it.each([
    "providers/account/.credentials.json", "providers/antigravity/profile/antigravity-acp/acp_token.json",
    "workspace-credentials.json", "browser-engine-key", "caddy/data/certificates/private.key",
    "external-runtimes.json", "external-runtimes.json.123.tmp",
    "whatsapp-agents.json.enc", "whatsapp-agent-key", "whatsapp-agents.json.enc.123.05a7b3e0-1234.tmp",
    "email.json.enc", "email-key", "email.json.enc.123.05a7b3e0-1234.tmp", "email-key.123.05a7b3e0-1234.tmp",
    "whatsapp-agent-grants", "whatsapp-agent-grants/c0ffee00000000000000000000000000.0123456789abcdef0123456789abcdef",
    "command-allowlist.json", "command-allowlist.json.123.05a7b3e0-1234.tmp",
    "chrome-profile/Default/Cookies", ".agent-browser/auth/site.json",
    "vm-home/.browser-profiles/chrome/Cookies", "vm-homes/abc123/.browser-profiles/chromium/Local State",
    "config.json.123.tmp", "config.json.123.05a7b3e0-1234.tmp", "sessions.json.456.tmp",
    "sessions.json.damaged-1700000000000", "sessions.json.damaged-1700000000000.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp",
    "webhooks.json.123.05a7b3e0-1234.tmp", "browser-engine-key.12.05a7b3e0-1234.tmp",
  ])("excludes known owned authentication path %s", (path) => {
    expect(excludedWorkspaceAuthPath(path)).toBe(true);
  });

  it("keeps the signed clock record and its init marker on the computer they belong to, and only those names", () => {
    for (const path of ["cloud-signed-clock.json", "cloud-signed-clock.init", "cloud-signed-clock.json.123.05a7b3e0-1234-4abc-8def-0123456789ab.tmp",
      "cloud-signed-clock.init.123.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["cloud-signed-clock.json.md", "cloud-signed-clock.init.bak", "cloud-signed-clock", "workspaces/bot/cloud-signed-clock.json",
      "workspaces/bot/cloud-signed-clock.init"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("keeps the copy of a damaged sessions file on the computer it was taken on, and only that name", () => {
    for (const path of ["sessions.json.damaged-1700000000000", "sessions.json.damaged-1.77.05a7b3e0-1234.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["sessions.json.damaged-", "sessions.json.damaged-abc", "sessions.json.damaged-1.md", "workspaces/bot/sessions.json.damaged-1"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores saved website logins or their key, or the key sealing webhook secrets", () => {
    for (const path of ["logins.json.enc", "member-secrets.json.enc", "member-secrets.json.enc.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "logins-key", "logins.json.enc.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "logins-key.12.05a7b3e0-1234.tmp", "webhook-key", "webhook-key.12.05a7b3e0-1234.tmp"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["logins.json", "logins.md", "workspaces/bot/logins.json.enc", "attachments/logins-key"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores a Cloud home's connected-apps installation", () => {
    for (const path of ["connected-apps-installation.json", "connected-apps-installation.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    for (const path of ["connected-apps-installation.json.md", "workspaces/bot/connected-apps-installation.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("leaves the Estates a server serves itself where they are, so a restore brings back none that was taken down", () => {
    for (const path of ["estates", `estates/${"a".repeat(40)}.estate`]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["estates.md", "workspaces/bot/estates/index.html"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores the Estates connection", () => {
    for (const path of ["estate-connection.json", "estate-target.json", "estate-connection.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["estate-connection.json.md", "workspaces/bot/estate-connection.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores which documents guests can edit now", () => {
    for (const path of ["document-guests.json", "document-guests.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["document-guests.json.md", "workspaces/bot/document-guests.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores the owner hand-off's key, owner record and choices", () => {
    for (const path of ["owner-handoff-key.json", "owner-handoff.json", "owner-handoff-key.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["owner-handoff.md", "workspaces/bot/owner-handoff-key.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores passkeys and who was removed, and does not refuse an older backup that has them", () => {
    for (const path of ["passkeys.json", "Passkeys.json", "passkeys.json.damaged-1766500000000", "sign-in-people.json", "sign-in-removed.json", "sign-in-removed.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "passkeys.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) {
      expect(signInPeoplePath(path), path).toBe(true);
      expect(omittedFromWorkspaceBackup(path), path).toBe(true);
      expect(excludedWorkspaceAuthPath(path), path).toBe(false);
    }
    for (const path of ["passkeys.json.md", "sign-in-people.md", "workspaces/bot/passkeys.json"]) expect(omittedFromWorkspaceBackup(path), path).toBe(false);
  });

  it("never exports or restores the record of a clone to another server", () => {
    for (const path of ["clone-move.json", "clone-move.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["clone-move.json.md", "workspaces/bot/clone-move.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports or restores MCP sign-in tokens", () => {
    for (const path of ["mcp-oauth.json", "mcp-oauth.json.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp"]) expect(excludedWorkspaceAuthPath(path)).toBe(true);
    for (const path of ["mcp-oauth.json.md", "workspaces/bot/mcp-oauth.json"]) expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });

  it("never exports the per-turn hook token directory, and only that directory", () => {
    for (const path of ["hook-tokens", "hook-tokens/0123456789abcdef01234567.token", "sessions.json.open"]) expect(ephemeralWorkspaceTokenPath(path)).toBe(true);
    for (const path of ["hook-tokens.md", "workspaces/bot/hook-tokens/notes.md", "attachments/api.token", "sessions.json.opened", "workspaces/bot/sessions.json.open"]) expect(ephemeralWorkspaceTokenPath(path)).toBe(false);
  });

  it("leaves out only the Organization library files Electron main downloads again", () => {
    for (const path of ["org-library/catalog.json", "org-library/catalog.json.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "org-library/blobs",
      `org-library/blobs/${"a".repeat(64)}.json`, `org-library/blobs/${"a".repeat(64)}.json.05a7b3e0-1234-4abc-8def-0123456789ab.tmp`]) {
      expect(redownloadedOrgLibraryPath(path)).toBe(true);
    }
    for (const path of ["org-library", "org-library/state.json", "org-library/presets.json", "org-library/catalog.json.bak", "org-library/blobs.md",
      "workspaces/bot/org-library/catalog.json", "attachments/org-library/blobs/x.json", "catalog.json", "blobs/x.json"]) {
      expect(redownloadedOrgLibraryPath(path)).toBe(false);
    }
  });

  it("leaves out a bot's live DuckDB database, WAL and spill directory, and nothing else in its folder", () => {
    for (const path of ["bots/b1/data.duckdb", "bots/b1/data.duckdb.wal", "bots/b1/data-tmp", "bots/b1/data-tmp/duckdb_temp_storage-0.tmp"]) {
      expect(liveDataEnginePath(path)).toBe(true);
    }
    for (const path of ["bots/b1/SOUL.md", "bots/b1/sheet.json", "bots/b1/data.duckdb.bak", "bots/b1/data-tmp.zip", "bots/data.duckdb", "data.duckdb",
      "workspaces/bot/data.duckdb", "bots/b1/exports/data.duckdb", "attachments/data-tmp/x"]) {
      expect(liveDataEnginePath(path)).toBe(false);
    }
  });

  it.each(["attachments/key.txt", "workspaces/bot/notes.md", "workspaces/bot/external-runtimes.json", "vm-home/project/config.json", "config.json", "webhooks.json"])("does not redact arbitrary user file %s", (path) => {
    expect(excludedWorkspaceAuthPath(path)).toBe(false);
  });
});

describe("Google connection files", () => {
  it("leaves out the whole folder, whatever a file in it is called", () => {
    for (const path of ["google-connection", "google-connection/tokens.enc", "google-connection/seal-key", "google-connection/accounts.json",
      "google-connection/policy.json", "google-connection/tokens.enc.123.05a7b3e0-1234.tmp", "google-connection/corrupt/anything"]) {
      expect(excludedWorkspaceAuthPath(path), path).toBe(true);
    }
  });

  it("keeps a person's own files with a similar name", () => {
    for (const path of ["google-connection.md", "google-connections/notes.md", "attachments/google-connection/x", "workspaces/bot/google-connection/notes.md"]) {
      expect(excludedWorkspaceAuthPath(path), path).toBe(false);
    }
  });
});

describe("department access in a restore", () => {
  it("keeps the destination's grants: the file and its temporary copies are never taken from a backup", () => {
    expect(excludedWorkspaceAuthPath("department-access.json")).toBe(true);
    expect(excludedWorkspaceAuthPath("department-access.json.123.aa-bb.tmp")).toBe(true);
    expect(excludedWorkspaceAuthPath("department-folders.json")).toBe(false);
  });
});
