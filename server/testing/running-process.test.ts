import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { runningProcess } from "./running-process.ts";

describe.skipIf(process.platform !== "linux")("runningProcess", () => {
  it("counts a process that exited but was not collected as stopped", async () => {
    // The shell becomes a program that never collects the child it inherits.
    const parent = spawn("/bin/sh", ["-c", "sleep 30 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const [line] = await once(parent.stdout, "data");
      const child = Number(String(line));
      expect(runningProcess(child)).toBe(true);
      await vi.waitFor(() => expect(readFileSync(`/proc/${parent.pid}/comm`, "utf8")).toBe("sleep\n"), { timeout: 10_000 });
      process.kill(child, "SIGKILL");
      await vi.waitFor(() => expect(runningProcess(child)).toBe(false), { timeout: 10_000 });
      expect(() => process.kill(child, 0)).not.toThrow();
    } finally {
      parent.kill("SIGKILL");
    }
  }, 40_000);
});
