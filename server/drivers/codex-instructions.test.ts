import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { codexDeveloperInstructions, syncCodexInstructions } from "./codex-instructions.ts";

const receiptPath = (key: string, nativeThreadId: string) =>
  join(DATA_DIR, "codex-instructions", `${createHash("sha256").update(JSON.stringify([key, nativeThreadId])).digest("hex")}.sha256`);

describe("Codex effective developer instructions", () => {
  it("preserves native rules after bot rules, including when bot rules are removed", () => {
    const config = { developer_instructions: "Native rules." };
    expect(codexDeveloperInstructions(config, "Bot rules.")).toBe("Bot rules.\n\nNative rules.");
    expect(codexDeveloperInstructions(config, "")).toBe("No Seira bot-specific instructions remain.\n\nNative rules.");
    expect(codexDeveloperInstructions({}, "Bot rules.")).toBe("Bot rules.");
    expect(codexDeveloperInstructions({ developer_instructions: null }, "")).toBe("");
  });

  it.each([undefined, null, [], { developer_instructions: 42 }])("rejects unknown native configuration: %j", (config) => {
    expect(() => codexDeveloperInstructions(config, "Bot rules.")).toThrow("cannot safely update bot instructions");
  });
});

describe("Codex instruction receipts", () => {
  it("does not repeat unchanged rules, but persists edits and removal", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "old", [], false, request);
    await syncCodexInstructions(key, "native", "old", [], true, request);
    expect(request).not.toHaveBeenCalled();
    await syncCodexInstructions(key, "native", "new", [], true, request);
    await syncCodexInstructions(key, "native", "new", [], true, request);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].items[0]).toMatchObject({ role: "developer" });
    expect(request.mock.calls[0][1].items[0].content[0].text).toContain("new");
    await syncCodexInstructions(key, "native", "", [], true, request);
    await syncCodexInstructions(key, "native", "", [], true, request);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1].items[0].content[0].text).toContain("No Seira bot-specific instructions remain.");
  });

  it("adopts an existing native session once without replaying user history", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "pre-fix", "current rules", [], true, request);
    await syncCodexInstructions(key, "pre-fix", "current rules", [], true, request);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe("thread/inject_items");
    expect(request.mock.calls[0][1].threadId).toBe("pre-fix");
    expect(request.mock.calls[0][1].items).toHaveLength(1);
  });

  it("does not acknowledge an update that Codex rejected", async () => {
    const key = randomUUID();
    const rejected = vi.fn().mockRejectedValue(new Error("method not found"));
    await expect(syncCodexInstructions(key, "native", "rules", [], true, rejected)).rejects.toThrow("method not found");
    const accepted = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", [], true, accepted);
    await syncCodexInstructions(key, "native", "rules", [], true, accepted);
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it("keeps native sessions independent even for one Seira task", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "first", "rules", [], false, request);
    await syncCodexInstructions(key, "second", "rules", [], true, request);
    expect(request).toHaveBeenCalledTimes(1);
  });

  const whole = (text: string) => (text ? [{ id: "", label: "", text }] : []);
  const named = (memory: string, recent: string) => [
    { id: "memory", label: "Memory", text: memory },
    { id: "recent", label: "Recent activity", text: recent },
  ];

  it("delivers a changed volatile half without touching developer rules", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", whole("memory v1"), false, request);
    first.commitVolatile?.();
    expect(first.note).toContain("memory v1");
    const unchanged = await syncCodexInstructions(key, "native", "rules", whole("memory v1"), true, request);
    expect(unchanged.note).toBe("");
    const changed = await syncCodexInstructions(key, "native", "rules", whole("memory v2"), true, request);
    changed.commitVolatile?.();
    expect(changed.note).toContain("memory v2");
    expect(changed.note).not.toContain("memory v1");
    expect(request).not.toHaveBeenCalled();
    const cleared = await syncCodexInstructions(key, "native", "rules", [], true, request);
    cleared.commitVolatile?.();
    expect(cleared.note).toContain("have been cleared");
    expect((await syncCodexInstructions(key, "native", "rules", [], true, request)).note).toBe("");
  });

  it("sends only the named parts that changed, and names a part that is gone", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", named("likes quiet hours", "fixed the build"), false, request);
    first.commitVolatile?.();
    expect(first.note).toContain("[Memory]\nlikes quiet hours");
    expect(first.note).toContain("[Recent activity]\nfixed the build");
    const recent = await syncCodexInstructions(key, "native", "rules", named("likes quiet hours", "opened a PR"), true, request);
    recent.commitVolatile?.();
    expect(recent.note).toContain("[Recent activity]\nopened a PR");
    expect(recent.note).not.toContain("likes quiet hours");
    const gone = await syncCodexInstructions(key, "native", "rules", named("likes quiet hours", "").filter((part) => part.text), true, request);
    gone.commitVolatile?.();
    expect(gone.note).toContain("[Recent activity] No longer applies.");
    expect(gone.note).not.toContain("likes quiet hours");
  });

  it("sends every part again after Codex compacts the thread", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", named("likes quiet hours", "fixed the build"), false, request);
    first.commitVolatile?.();
    first.forgetVolatile();
    const after = await syncCodexInstructions(key, "native", "rules", named("likes quiet hours", "fixed the build"), true, request);
    expect(after.note).toContain("likes quiet hours");
    expect(after.note).toContain("fixed the build");
    // A compaction during the turn, before the provider's acceptance is recorded, wins over that record.
    after.forgetVolatile();
    after.commitVolatile?.();
    const again = await syncCodexInstructions(key, "native", "rules", named("likes quiet hours", "fixed the build"), true, request);
    expect(again.note).toContain("likes quiet hours");
  });

  it("treats a legacy bare-fingerprint receipt as unknown volatile context", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", [], false, request);
    const path = receiptPath(key, "native");
    const fingerprint = JSON.parse(readFileSync(path, "utf8")).instructions;
    writeFileSync(path, fingerprint, { mode: 0o600 });
    const legacy = await syncCodexInstructions(key, "native", "rules", whole("memory v1"), true, request);
    expect(legacy.note).toContain("memory v1");
    expect(request).not.toHaveBeenCalled();
  });

  it("sends every part once after a receipt with a whole-half digest, and clears a half that is gone", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    await syncCodexInstructions(key, "native", "rules", [], false, request);
    const path = receiptPath(key, "native");
    const fingerprint = JSON.parse(readFileSync(path, "utf8")).instructions;
    const digest = createHash("sha256").update("memory v1").digest("hex");
    writeFileSync(path, JSON.stringify({ instructions: fingerprint, volatile: digest }), { mode: 0o600 });
    const legacy = await syncCodexInstructions(key, "native", "rules", named("likes quiet hours", "fixed the build"), true, request);
    expect(legacy.note).toContain("likes quiet hours");
    expect(legacy.note).toContain("fixed the build");
    const cleared = await syncCodexInstructions(key, "native", "rules", [], true, request);
    expect(cleared.note).toContain("have been cleared");
  });

  it("delivers mention context on every tagged turn even when the volatile half is unchanged", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", whole("Tagged: @Testy"), false, request);
    first.commitVolatile?.();
    const untagged = await syncCodexInstructions(key, "native", "rules", whole("Tagged: @Testy"), true, request);
    expect(untagged.note).toBe("");
    const tagged = await syncCodexInstructions(key, "native", "rules", whole("Tagged: @Testy"), true, request, true);
    expect(tagged.note).toContain("Tagged: @Testy");
    const parts = [...named("likes quiet hours", "fixed the build"), { id: "mentions", label: "Mentions", text: "Tagged: @Testy" }];
    const partsFirst = await syncCodexInstructions(key, "parts", "rules", parts, false, request);
    partsFirst.commitVolatile?.();
    const partsTagged = await syncCodexInstructions(key, "parts", "rules", parts, true, request, true);
    expect(partsTagged.note).toContain("[Mentions]\nTagged: @Testy");
    expect(partsTagged.note).not.toContain("likes quiet hours");
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the volatile parts pending until the provider accepts the turn", async () => {
    const key = randomUUID();
    const request = vi.fn().mockResolvedValue({});
    const first = await syncCodexInstructions(key, "native", "rules", whole("memory v1"), true, request);
    expect(first.note).toContain("memory v1");
    const path = receiptPath(key, "native");
    const pending = JSON.parse(readFileSync(path, "utf8"));
    expect(pending).toEqual({ instructions: expect.any(String) });
    const retry = await syncCodexInstructions(key, "native", "rules", whole("memory v1"), true, request);
    expect(retry.note).toContain("memory v1");
    expect(first.commitVolatile).toBeTypeOf("function");
    first.commitVolatile?.();
    const committed = JSON.parse(readFileSync(path, "utf8"));
    expect(committed).toEqual({ instructions: pending.instructions, parts: { "": { label: "", digest: expect.any(String) } } });
    const after = await syncCodexInstructions(key, "native", "rules", whole("memory v1"), true, request);
    expect(after.note).toBe("");
    expect(after.commitVolatile).toBeNull();
  });
});
