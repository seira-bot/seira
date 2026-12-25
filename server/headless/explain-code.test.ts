import { describe, expect, it } from "vitest";

import { EXIT } from "./args.ts";
import { runHeadless } from "./main.ts";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text), readStdin: async () => "" } };
}

describe("seira explain", () => {
  it("explains a code without a server, in any case", async () => {
    const { out, io } = capture();
    expect(await runHeadless(["explain", "sei-auth-101"], { io, env: {} })).toBe(EXIT.done);
    const text = out.join("\n");
    expect(text).toContain("SEI-AUTH-101  AUTH: Sign-in");
    expect(text).toContain("Input or refusal.");
    expect(text).toContain("You see: pairing code is wrong or has expired");
    expect(text).toContain("docs/errors/auth.md#sei-auth-101");
  });

  it("prints the explanation as JSON", async () => {
    const { out, io } = capture();
    expect(await runHeadless(["explain", "SEI-INST-403", "--json"], { io, env: {} })).toBe(EXIT.done);
    expect(JSON.parse(out.join(""))).toMatchObject({ code: "SEI-INST-403", area: "INST", className: "Host", key: "serverError.install.diskSpace" });
  });

  it("explains the code of a doctor check, and names the check", async () => {
    const { out, io } = capture();
    expect(await runHeadless(["explain", "SEI-SYS-405"], { io, env: {} })).toBe(EXIT.done);
    const text = out.join("\n");
    expect(text).toContain("SEI-SYS-405  SYS: The Seira process");
    expect(text).toContain("The doctor finds: Bot sandbox:");
    expect(text).toContain("Check: userns of seira doctor --host");
    const json = capture();
    expect(await runHeadless(["explain", "SEI-FILE-406", "--json"], { io: json.io, env: {} })).toBe(EXIT.done);
    expect(JSON.parse(json.out.join(""))).toMatchObject({ code: "SEI-FILE-406", className: "Host", check: { command: "seira doctor --data", id: "registry" } });
  });

  it("explains an engine failure's code, which has no language key", async () => {
    const { out, io } = capture();
    expect(await runHeadless(["explain", "SEI-ENG-305", "--json"], { io, env: {} })).toBe(EXIT.done);
    expect(JSON.parse(out.join(""))).toMatchObject({ code: "SEI-ENG-305", area: "ENG", className: "Outside service", failure: "engine.overloaded" });
  });

  it("explains an MCP server failure's code", async () => {
    const { out, io } = capture();
    expect(await runHeadless(["explain", "SEI-TOOL-302", "--json"], { io, env: {} })).toBe(EXIT.done);
    expect(JSON.parse(out.join(""))).toMatchObject({ code: "SEI-TOOL-302", area: "TOOL", className: "Outside service", failure: "mcp.cant-connect" });
  });

  it("explains the codes of a failed OpenAI readout and a failed research call", async () => {
    for (const [code, failure] of [["SEI-VOICE-204", "voice.auth"], ["SEI-TOOL-303", "research.rate_limited"]] as const) {
      const { out, io } = capture();
      expect(await runHeadless(["explain", code, "--json"], { io, env: {} })).toBe(EXIT.done);
      expect(JSON.parse(out.join(""))).toMatchObject({ code, failure });
    }
  });

  it("refuses a code Seira never had, and a missing one, as usage errors", async () => {
    for (const argv of [["explain", "SEI-AUTH-199"], ["explain", "SEI-NOPE-101"], ["explain", "hello"], ["explain"]]) {
      const { io } = capture();
      expect(await runHeadless(argv, { io, env: {} }), argv.join(" ")).toBe(EXIT.usage);
    }
  });
});
