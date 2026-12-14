import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const RUNNERS = ["deploy/update-runner.sh", "deploy/service-update-runner.sh"];
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the runner's own read_operation on a request folder made by `prepare`, with a hard time limit. */
function readOperation(script: string, prepare: (request: string) => void, prelude = ""): string {
  const text = readFileSync(join(process.cwd(), script), "utf8");
  const start = text.indexOf("read_operation() {");
  const body = text.slice(start, text.indexOf("\n}\n", start) + 3);
  const dir = mkdtempSync(join(tmpdir(), "seira-op-"));
  dirs.push(dir);
  const requests = join(dir, "request");
  mkdirSync(requests);
  prepare(join(requests, "request"));
  return execFileSync("sh", ["-c", `REQUESTS="$0"\n${prelude}\n${body}\nread_operation`, requests], { encoding: "utf8", timeout: 10_000 });
}

describe.skipIf(process.platform !== "linux").each(RUNNERS)("%s read_operation", (script) => {
  const reads = (content: string) => readOperation(script, (file) => writeFileSync(file, content));

  it("returns the first line when it is an operation id of 8 to 64 letters, digits and hyphens", () => {
    expect(reads("req-0001\n")).toBe("req-0001");
    expect(reads("0f8fad5b-d9cb-469f-a165-70867728950e\n")).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect(reads(`${"a".repeat(64)}\n`)).toBe("a".repeat(64));
  });

  it.runIf(script === "deploy/update-runner.sh")("adds a suffix only for recognized actions and rejects malformed cleanup requests", () => {
    const token = "a".repeat(32);
    expect(reads("req-0001\nunknown\n")).toBe("req-0001");
    expect(reads("req-0001\nprobe\n")).toBe("req-0001:probe");
    expect(reads(`req-0001\ncleanup=${token}\n`)).toBe(`req-0001:cleanup=${token}`);
    expect(reads("req-0001\ncleanup=other\n")).toBe("req-0001:invalid");
    expect(reads(`req-0001\ncleanup=${token}\nextra\n`)).toBe("req-0001:invalid");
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
  it("refuses a link at the request path, never follows it, and never creates or changes its target", () => {
    let target = "";
    let missing = "";
    expect(
      readOperation(script, (file) => {
        target = `${file}.target`;
        missing = `${file}.missing`;
        writeFileSync(target, "req-0001\n");
        symlinkSync(target, file);
      }),
    ).toBe("");
    expect(readFileSync(target, "utf8")).toBe("req-0001\n");
    expect(
      readOperation(script, (file) => {
        missing = `${file}.missing`;
        symlinkSync(missing, file);
      }),
    ).toBe("");
    expect(existsSync(missing)).toBe(false);
  });

  it("refuses a pipe at the request path without waiting for it", () => {
    const started = Date.now();
    expect(readOperation(script, (file) => execFileSync("mkfifo", [file]))).toBe("");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("refuses a file over 80 bytes, even when its first line is a valid id", () => {
    expect(reads(`req-0001\n${"y".repeat(72)}`)).toBe("");
    expect(reads(`req-0001\n${"y".repeat(100)}`)).toBe("");
    expect(reads(`req-0001\n${"y".repeat(71)}`)).toBe("req-0001");
  });

  it("refuses a request that is swapped for another file between the two checks", () => {
    const swap = [
      'stat() { case "$2" in %d:*) n=$(cat "$0.n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$0.n";',
      '[ "$n" = 2 ] && { printf "swapped-0002\\n" > "$0/request.new"; mv "$0/request.new" "$0/request"; };; esac; command stat "$@"; }',
    ].join(" ");
    expect(readOperation(script, (file) => writeFileSync(file, "req-0001\n"), swap)).toBe("");
    expect(readOperation(script, (file) => writeFileSync(file, "req-0001\n"))).toBe("req-0001");
  });
});
