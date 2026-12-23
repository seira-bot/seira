import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { clearPreviousOwner } from "./owner-handoff-new-owner.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const undo: Array<() => unknown> = [];
afterEach(async () => { for (const step of undo.splice(0).reverse()) await step(); });

function world({ fixed = false, forgets = true, clears = true, empty = false, ends = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-new-owner-"));
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => ["admin", "client"] });
  undo.push(() => removeTempDir(dir), () => sessions.close());
  sessions.issue({ label: "browser", email: "ada@example.test", scopes: ["admin", "client"] });
  const paired = sessions.exchange({ code: sessions.openPairing().code, label: "phone", source: "x" });
  const token = sessions.exchange({ code: sessions.openPairing({ tokenTtlMs: 60_000 }).code, label: "script", source: "x" });
  const open = sessions.openPairing().code;
  let passkeys = ["ada@example.test"], list = ["ada@example.test"];
  const cleared = vi.fn(), log = vi.fn(), endApproved = vi.fn(() => { if (!ends) throw new Error("disk full"); });
  const run = () => clearPreviousOwner({
    sessions, passkeys: { owners: () => passkeys, forget: () => { if (forgets) passkeys = []; } }, endApproved, cleared, log,
    signInList: { fixed: () => fixed, empty: () => empty || list.length === 0, clear: () => { if (!clears) throw new Error("disk full"); list = []; } },
  });
  return { file: join(dir, "sessions.json"), sessions, paired, token, open, run, endApproved, cleared, log };
}

it("ends every sign-in, paired device, access token, open code and passkey of the previous owner", () => {
  const { sessions, paired, token, open, run, endApproved, cleared } = world(), ended = vi.fn();
  expect([paired.ok, token.ok]).toEqual([true, true]);
  sessions.onSessionRevoked(ended);
  expect(run()).toBe("cleared");
  expect(sessions.list()).toEqual([]);
  expect(ended).toHaveBeenCalledTimes(3);
  expect(endApproved).toHaveBeenCalledTimes(1);
  expect(sessions.exchange({ code: open, label: "", source: "x" }).ok).toBe(false);
  expect(cleared).toHaveBeenCalledTimes(1);
});

it("changes nothing when the environment decides who can sign in", () => {
  const { sessions, run, endApproved, cleared } = world({ fixed: true });
  expect(run()).toBe("fixed-list");
  expect(sessions.list()).toHaveLength(3);
  expect(endApproved).not.toHaveBeenCalled();
  expect(cleared).not.toHaveBeenCalled();
});

it("does not say that it is done when something stayed", () => {
  for (const broken of [{ forgets: false }, { clears: false }, { clears: false, empty: true }, { ends: false }]) {
    const { run, cleared } = world(broken);
    expect(run()).toBe("failed");
    expect(cleared).not.toHaveBeenCalled();
  }
});

it("writes the ended sessions again after a write that failed", () => {
  const { sessions, run, file } = world(), kept = `${file}.kept`;
  renameSync(file, kept); mkdirSync(file);
  expect(run()).toBe("failed");
  rmdirSync(file); renameSync(kept, file);
  expect(sessions.list()).toEqual([]);
  expect(run()).toBe("cleared");
  expect(JSON.parse(readFileSync(file, "utf8")).sessions).toEqual([]);
});
