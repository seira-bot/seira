import { afterEach, expect, it, vi } from "vitest";
import { moveOutAddress, readMoveCode, writeMoveCode } from "./workspace-move-code";

const code = { address: "https://old.example.com", id: "11111111-2222-4333-8444-555555555555", token: "abc_DEF-123", sha256: "a".repeat(64) };
afterEach(() => vi.unstubAllGlobals());

it("reads back what it wrote, also when the line was broken on the way", () => {
  const text = writeMoveCode(code);
  expect(text).toMatch(/^seira-move-1\.[\w-]+$/u);
  expect(readMoveCode(text)).toEqual(code);
  expect(readMoveCode(` ${text.slice(0, 40)}\n  ${text.slice(40)}\n`)).toEqual(code);
});

it("gives null for a cut code, other text and a missing value", () => {
  const text = writeMoveCode(code);
  for (const wrong of ["", "hello", text.slice(0, -9), text.replace("move-1", "move-2"), writeMoveCode({ ...code, sha256: "" })]) expect(readMoveCode(wrong)).toBeNull();
});

it("has an address to hand out only on an https page", () => {
  vi.stubGlobal("window", { location: { protocol: "http:", origin: "http://127.0.0.1:8799" } });
  expect(moveOutAddress()).toBeNull();
  vi.stubGlobal("window", { location: { protocol: "https:", origin: "https://old.example.com" } });
  expect(moveOutAddress()).toBe("https://old.example.com");
});
