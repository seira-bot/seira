import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const RUNNERS = ["deploy/update-runner.sh", "deploy/service-update-runner.sh"];
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the runner's own read_operation on a request folder made by `prepare`, with a hard time limit. */
function readOperation(script: string, prepare: (request: string) => void): string {
  const text = readFileSync(join(process.cwd(), script), "utf8");
  const start = text.indexOf("read_operation() {");
  const body = text.slice(start, text.indexOf("\n}\n", start) + 3);
  const dir = mkdtempSync(join(tmpdir(), "seira-op-"));
  dirs.push(dir);
  const requests = join(dir, "request");
  mkdirSync(requests);
  prepare(join(requests, "request"));
  return execFileSync("sh", ["-c", `REQUESTS="$0"\n${body}\nread_operation`, requests], { encoding: "utf8", timeout: 10_000 });
}

describe.skipIf(process.platform !== "linux").each(RUNNERS)("%s read_operation", (script) => {
  const reads = (content: string) => readOperation(script, (file) => writeFileSync(file, content));

  it("returns the first line when it is an operation id of 8 to 64 letters, digits and hyphens", () => {
    expect(reads("req-0001\n")).toBe("req-0001");
    expect(reads("0f8fad5b-d9cb-469f-a165-70867728950e\n")).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect(reads(`${"a".repeat(64)}\n`)).toBe("a".repeat(64));
  });

  it("returns nothing for anything else, and never passes on a command or a path", () => {
    for (const bad of ["", "short\n", `${"a".repeat(65)}\n`, "req 0001 0002\n", "req;rm -rf /\n", "$(id)id-xxxx\n", "../../etc/passwd\n", "\n\nreq-0001\n", "x".repeat(200)]) {
      expect(reads(bad), JSON.stringify(bad)).toBe("");
    }
  });

  it("returns nothing when there is no request, a folder in its place, or a pipe that nothing writes to", () => {
    expect(readOperation(script, () => {})).toBe("");
    expect(readOperation(script, (file) => mkdirSync(file))).toBe("");
    expect(readOperation(script, (file) => execFileSync("mkfifo", [file]))).toBe("");
  });
});
