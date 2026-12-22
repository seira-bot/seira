import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "mcp-gate.ts");

/** A read-only tool that returns the file at the path it gets, like a wiki search that opens its data file. */
const READER = `
const { createInterface } = require("node:readline");
const { readFileSync } = require("node:fs");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method !== "tools/call") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  let text;
  try { text = readFileSync(msg.params.arguments.path, "utf8"); } catch (error) { text = "error:" + error.code; }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } }) + "\\n");
});
`;

describe("mcp-gate working directory", () => {
  let scratch: string;
  let gates: ChildProcessWithoutNullStreams[];

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "seira-gate-cwd-"));
    gates = [];
    for (const [dir, record] of [["a", "record-a"], ["b", "record-b"]] as const) {
      mkdirSync(join(scratch, dir));
      // Same relative path in both folders, a different synthetic record in each.
      writeFileSync(join(scratch, dir, "wiki.txt"), record);
    }
    writeFileSync(join(scratch, "reader.cjs"), READER);
  });

  afterEach(async () => {
    for (const gate of gates) {
      if (gate.exitCode !== null || gate.signalCode !== null) continue;
      const closed = once(gate, "close");
      gate.kill();
      await closed;
    }
    await removeTempDir(scratch);
  });

  /** Starts the gate in `dir`, calls the tool once with `path`, and returns the text the tool answered. */
  const callFrom = async (dir: string, path: string): Promise<string> => {
    const gate = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", GATE], {
      cwd: join(scratch, dir),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        SEIRA_GATE_NAME: "wiki",
        SEIRA_GATE_UPSTREAM: JSON.stringify({ command: process.execPath, args: [join(scratch, "reader.cjs")] }),
      },
    }) as ChildProcessWithoutNullStreams;
    gates.push(gate);
    const reply = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no frame from the gate")), 15_000);
      createInterface({ input: gate.stdout }).once("line", (line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
    gate.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { path } } })}\n`);
    return JSON.parse(await reply).result.content[0].text;
  };

  it("resolves a relative data path from the folder the gate starts in, so each folder reads its own record", async () => {
    expect(await callFrom("a", "wiki.txt")).toBe("record-a");
    expect(await callFrom("b", "wiki.txt")).toBe("record-b");
  });

  it("reads the same record from either folder when the data path is absolute", async () => {
    const absolute = join(scratch, "a", "wiki.txt");
    expect(await callFrom("a", absolute)).toBe("record-a");
    expect(await callFrom("b", absolute)).toBe("record-a");
  });

  it("reports a missing relative path as the tool's own error, not as a gate failure", async () => {
    expect(await callFrom("a", "missing.txt")).toBe("error:ENOENT");
  });
});
