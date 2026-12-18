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

  it("refuses a code Seira never had, and a missing one, as usage errors", async () => {
    for (const argv of [["explain", "SEI-AUTH-199"], ["explain", "SEI-NOPE-101"], ["explain", "hello"], ["explain"]]) {
      const { io } = capture();
      expect(await runHeadless(argv, { io, env: {} }), argv.join(" ")).toBe(EXIT.usage);
    }
  });
});
