import { describe, expect, it } from "vitest";

import { ERROR_CODE_BY_FAILURE, errorCodeParts } from "../shared/error-codes.ts";
import { explainErrorCode } from "./error-docs.ts";
import { githubFailureCode, type GithubBrokerErrorKind } from "./github/broker-client.ts";
import { waAgentFailureCode, type WaAgentErrorKind } from "./whatsapp-agent/client.ts";

// `satisfies` makes the type check fail when a kind is missing here.
const GITHUB = Object.keys({ reconnect: true, unreachable: true, bad_code: true, gone: true } satisfies Record<GithubBrokerErrorKind, true>) as GithubBrokerErrorKind[];
const WHATSAPP = Object.keys({
  key_rejected: true, used_elsewhere: true, rate_limited: true, unreachable: true, not_creator: true, uncertain: true, bad_request: true, too_big: true,
} satisfies Record<WaAgentErrorKind, true>) as WaAgentErrorKind[];

const codes = [...new Set([...GITHUB.map(githubFailureCode), ...WHATSAPP.map(waAgentFailureCode)])];

describe("the codes of a failed GitHub or WhatsApp connection", () => {
  it("uses every listed entry, and shares one only between kinds that mean the same", () => {
    const listed = Object.entries(ERROR_CODE_BY_FAILURE).filter(([key]) => /^(?:github|whatsapp)\./.test(key)).map(([, { code }]) => code);
    expect([...codes].sort()).toEqual([...listed].sort());
    expect(githubFailureCode("gone")).toBe(githubFailureCode("reconnect"));
    expect(waAgentFailureCode("too_big")).toBe(waAgentFailureCode("bad_request"));
    expect(codes).toHaveLength(GITHUB.length + WHATSAPP.length - 2);
  });

  it("explains each code in the TOOL area", () => {
    for (const code of codes) {
      expect(explainErrorCode(code)?.text, code).toBeTruthy();
      expect(errorCodeParts(code)?.area, code).toBe("TOOL");
    }
  });
});
