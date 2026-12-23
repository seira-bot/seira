import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";

import { ensureWorkspace } from "../workspace.ts";
import { inUse, type InUseDeps } from "./in-use.ts";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "clone-in-use-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

const first = { id: "b", threadId: "t", name: "Seira", title: "", description: "", soul: "", soulHash: "x", createdAt: 1, chiefOfStaff: true, hidden: false, defaultBot: {}, tasks: [{}], resumeCursors: {} };
function holds(more: { bots?: unknown[]; groups?: unknown[]; messages?: unknown[]; automations?: number } = {}) {
  const store = { bots: more.bots ?? [first], groups: more.groups ?? [], messagesFor: () => more.messages ?? [{ role: "bot" }] };
  return inUse({ dataDir, store: store as unknown as InUseDeps["store"], automations: () => more.automations ?? 0 });
}
const put = (path: string, text = "x") => { mkdirSync(dirname(join(dataDir, path)), { recursive: true }); writeFileSync(join(dataDir, path), text); };

it("takes a server for new only while its one bot is as it was made", () => {
  expect(holds()).toBeNull();
  expect(holds({ bots: [] })).toBeNull();
  expect(holds({ bots: [{ ...first, activity: "idle", busy: false }] }), "a restart makes it used").toBeNull();
  for (const more of [
    { bots: [first, { ...first, id: "c" }] }, { bots: [{ ...first, defaultBot: undefined }] }, { bots: [{ ...first, soul: "Be brief." }] }, { bots: [{ ...first, title: "Editor" }] },
    { bots: [{ ...first, cwd: "/srv/work" }] }, { groups: [{}] }, { bots: [{ ...first, tasks: [{}, { trashedAt: 1 }] }] }, { messages: [{ role: "user" }] }, { automations: 1 },
  ]) expect(holds(more), JSON.stringify(more)).not.toBeNull();
});

it("counts every file that a new server doesn't write by itself", () => {
  for (const path of ["bots.json", "default-bot.json", "usage/2026-12.jsonl", "bots/b/SOUL.md", "bots/b/history.ndjson", "config.json", "config.json.bak.20261223-114644", "sessions.json", "providers/auth.json", "engine-runs/a/server.json"]) put(path);
  put("brand.json", "{}");
  put("events/t.ndjson");
  put("workspaces/b/MEMORY.md", readFileSync(join(ensureWorkspace("b"), "MEMORY.md"), "utf8"));
  put("groups.json", "[]");
  mkdirSync(join(dataDir, "attachments"));
  mkdirSync(join(dataDir, ".backups"));
  mkdirSync(join(dataDir, "lost+found"));
  expect(holds()).toBeNull();
  for (const path of ["attachments/photo.png", "workspaces/b/notes.md", "bots/b/data.duckdb", ".backups/pending-restore.json", ".backups/safety-1/data/bots.json", ".hidden/file", "todos.json", "routines.json.copied", "notes"]) {
    put(path);
    expect(holds(), path).toBe(`the file ${path}`);
    rmSync(join(dataDir, path));
  }
  put("workspaces/b/MEMORY.md", "Likes tea.");
  expect(holds()).toBe("the file workspaces/b/MEMORY.md");
  rmSync(join(dataDir, "workspaces"), { recursive: true });
  put("brand.json", '{"name":"Mine"}');
  expect(holds()).toBe("the file brand.json");
});

it("doesn't take a folder that is a link to another place", () => {
  const elsewhere = mkdtempSync(join(tmpdir(), "clone-elsewhere-"));
  try {
    symlinkSync(elsewhere, join(dataDir, "workspaces"));
    expect(holds()).toBe("the file workspaces, a link to another place");
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

it("looks for work inside the databases, and counts one that it can't read", () => {
  const db = new DatabaseSync(join(dataDir, "whiteboards.db"));
  db.exec("CREATE TABLE boards (id TEXT)");
  expect(holds()).toBeNull();
  db.exec("INSERT INTO boards VALUES ('b')");
  expect(holds()).toBe("the file whiteboards.db");
  db.exec("DELETE FROM boards");
  db.close();
  expect(holds()).toBeNull();
  put("workflows.db", "not a database");
  expect(holds()).toBe("the file workflows.db");
});
