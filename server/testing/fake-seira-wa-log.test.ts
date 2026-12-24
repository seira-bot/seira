import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { receivedFrames } from "./fake-seira-wa-log.ts";

it("reads the lines that have ended, whatever the program is still writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-log-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "received.jsonl");
  expect(receivedFrames(path)).toEqual([]);
  writeFileSync(path, "");
  expect(receivedFrames(path)).toEqual([]);
  writeFileSync(path, '{"type":"numbers"}\n{"type":"sto');
  expect(receivedFrames(path)).toEqual([{ type: "numbers" }]);
  writeFileSync(path, '{"type":"numbers"}\n{"type":"stored","event":"e-A1"}\n');
  expect(receivedFrames(path)).toEqual([{ type: "numbers" }, { type: "stored", event: "e-A1" }]);
});
