import { describe, expect, it, vi } from "vitest";
import { ERROR_CODE_BY_KEY } from "../shared/error-codes.ts";
import { loggedCode, withLogCode } from "./log-code.ts";
import { publicErrorBody } from "./public-error.ts";
import { USER_ERROR, userError, userErrorThrown, type UserErrorKey } from "./user-errors.ts";

const SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
const PATH = "/home/ada/private/notes.txt";

function logged(run: () => void): string[] {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try { run(); return error.mock.calls.map(([line]) => String(line)); } finally { error.mockRestore(); }
}

describe("the code at the start of a log line", () => {
  it("is the code that the person gets, for every failure with a key", () => {
    for (const key of Object.keys(USER_ERROR) as UserErrorKey[]) expect(loggedCode({ errorKey: key })).toBe(userError(key).errorCode);
  });

  it("is the code only: no parameter of the failure comes with it", () => {
    const failure = userErrorThrown("serverError.backup.recursiveLink", { path: PATH });
    expect(withLogCode(loggedCode(failure), "the backup stopped")).toBe(`[${ERROR_CODE_BY_KEY["serverError.backup.recursiveLink"]}] the backup stopped`);
  });

  it("comes from the table, never from text that someone put on the error", () => {
    for (const errorKey of [undefined, 7, "toString", "__proto__", `serverError.${SECRET}`]) {
      expect(withLogCode(loggedCode(Object.assign(new Error("x"), { errorKey, errorCode: SECRET, code: PATH })), "line")).toBe("line");
    }
    expect([loggedCode(undefined), loggedCode(null), loggedCode("SEI-FILE-401")]).toEqual([undefined, undefined, undefined]);
  });

  it("leaves the rest of a request's log line as it was, with its secrets removed", () => {
    const internal = () => new Error(`could not write with ${SECRET}`);
    const fields = { errorKey: "serverError.install.failed", errorParams: { name: `Claude ${SECRET} ${PATH}` } };
    const [plain, coded] = logged(() => {
      publicErrorBody(internal(), "POST /api/example");
      publicErrorBody(Object.assign(internal(), fields), "POST /api/example");
    });
    expect(plain).toMatch(/^\[http\] POST/);
    const firstLine = (line: string) => line.replace(/\(ref_[^)]+\)/, "(ref)").split("\n", 1)[0];
    expect(firstLine(coded!)).toBe(`[SEI-INST-502] ${firstLine(plain!)}`);
    expect(coded).not.toContain(SECRET);
    expect(coded).not.toContain(PATH);
  });
});
