import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ERROR_CODE_BY_CHECK, ERROR_CODE_BY_FAILURE, ERROR_CODE_BY_KEY, ERROR_CODE_FORMAT, RETIRED_ERROR_CODES, errorCodeParts } from "../shared/error-codes.ts";
import { errorCodesSitePage, errorDocPages } from "./error-docs.ts";
import { USER_ERROR, userError, userErrorFields, userErrorThrown } from "./user-errors.ts";

const docsDir = new URL("../docs/errors/", import.meta.url);
const checkCodes = Object.fromEntries(Object.entries(ERROR_CODE_BY_CHECK).map(([check, { code }]) => [check, code]));
const failureCodes = Object.values(ERROR_CODE_BY_FAILURE).map((entry) => entry.code);
const allCodes = [...Object.values(ERROR_CODE_BY_KEY), ...Object.values(checkCodes), ...failureCodes, ...Object.keys(RETIRED_ERROR_CODES)];

describe("error codes", () => {
  it("has a well-formed code for every code in use or retired", () => {
    for (const code of allCodes) {
      expect(code, code).toMatch(ERROR_CODE_FORMAT);
      expect(errorCodeParts(code), code).toBeDefined();
    }
  });

  it("never gives one code to two keys or checks", () => {
    const seen = new Map<string, string>();
    for (const [key, code] of [...Object.entries(ERROR_CODE_BY_KEY), ...Object.entries(checkCodes)]) {
      expect(seen.get(code), `${code} is on ${seen.get(code)} and ${key}`).toBeUndefined();
      seen.set(code, key);
    }
    for (const [failure, { code }] of Object.entries(ERROR_CODE_BY_FAILURE)) {
      expect(seen.get(code), `${code} is on ${seen.get(code)} and ${failure}`).toBeUndefined();
      seen.set(code, failure);
    }
    for (const code of Object.keys(RETIRED_ERROR_CODES)) expect(seen.has(code), `${code} is retired and in use`).toBe(false);
  });

  it("names only keys that the server sends", () => {
    const stale = Object.keys(ERROR_CODE_BY_KEY).filter((key) => !Object.hasOwn(USER_ERROR, key));
    expect(stale, "move the codes of removed keys to RETIRED_ERROR_CODES").toEqual([]);
  });

  it("sends the code with the key", () => {
    expect(userError("serverError.email.codeWrong")).toMatchObject({ errorKey: "serverError.email.codeWrong", errorCode: "SEI-AUTH-111" });
    expect(userErrorFields(userErrorThrown("serverError.install.diskSpace", { name: "Codex", megabytes: 300 })))
      .toMatchObject({ errorKey: "serverError.install.diskSpace", errorCode: "SEI-INST-403" });
    expect(userErrorFields({ errorKey: "serverError.nope" })).toEqual({});
  });

  it("lists the code of each doctor check where the doctor's checks are documented", () => {
    const pages = { host: "../docs/headless-cli.md", data: "../docs/self-hosting.md" };
    for (const [check, code] of Object.entries(checkCodes)) {
      const page = pages[check.split(".")[0] as keyof typeof pages];
      expect(readFileSync(new URL(page, import.meta.url), "utf8"), `${check} in ${page}`).toContain(`\`${code}\``);
    }
  });

  it("keeps docs/errors in step with the catalog", () => {
    const pages = errorDocPages();
    expect(readdirSync(docsDir).filter((name) => name.endsWith(".md")).sort(), "run pnpm gen:error-docs").toEqual([...pages.keys()].sort());
    for (const [name, text] of pages) expect(readFileSync(new URL(name, docsDir), "utf8"), `${name}: run pnpm gen:error-docs`).toBe(text);
    expect(readFileSync(new URL("../apps/docs/content/docs/troubleshooting/error-codes.mdx", import.meta.url), "utf8"), "run pnpm gen:error-docs")
      .toBe(errorCodesSitePage());
  });
});
