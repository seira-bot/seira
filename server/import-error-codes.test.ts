import { describe, expect, it } from "vitest";

import type { ImportErrorCode } from "../shared/ai-import/api.ts";
import { ERROR_CODE_BY_FAILURE, errorCodeParts } from "../shared/error-codes.ts";
import type { GrokImportErrorCode } from "../shared/grok-import.ts";
import { aiImportFailureCode, grokFailureCode, isAiImportFailure, packageFailureCode, templateFailureCode, type PackageImportErrorCode, type TemplateFailureKind } from "../shared/import-error-codes.ts";
import type { PackageFormatErrorCode } from "../shared/package-format.ts";
import { explainErrorCode } from "./error-docs.ts";

// `satisfies` makes the type check fail when a kind is missing here.
const PACKAGE = Object.keys({
  not_a_package: true, unsupported_version: true, newer_version: true, invalid: true, too_large: true, no_bots: true, invalid_package: true, too_many_bots: true,
} satisfies Record<PackageFormatErrorCode | PackageImportErrorCode, true>) as Array<PackageFormatErrorCode | PackageImportErrorCode>;
const GROK = Object.keys({
  notExport: true, cutOff: true, tooLarge: true, credentials: true, newerVersion: true, unusable: true,
} satisfies Record<GrokImportErrorCode, true>) as GrokImportErrorCode[];
const AI = Object.keys({
  "unknown-source": true, "upload-too-large": true, "too-much-data": true, "too-many-files": true, "unsafe-archive": true, "secret-file": true, "bad-export": true, "worker-failed": true,
} satisfies Record<ImportErrorCode, true>) as ImportErrorCode[];
const TEMPLATE = Object.keys({
  deleted: true, folder_gone: true, folder_unreadable: true, secret: true, library_full: true, bad_link: true, not_found: true, github_no_write: true, github_unreachable: true,
} satisfies Record<TemplateFailureKind, true>) as TemplateFailureKind[];

const codes = [...PACKAGE.map(packageFailureCode), ...GROK.map(grokFailureCode), ...AI.map(aiImportFailureCode), ...TEMPLATE.map(templateFailureCode)];

describe("the codes of a failed import", () => {
  it("gives every kind a code of its own, and the table names no other kind", () => {
    expect(new Set(codes).size).toBe(codes.length);
    const listed = Object.keys(ERROR_CODE_BY_FAILURE).filter((key) => /^(?:package|grok|import|template)\./.test(key));
    expect(listed.sort()).toEqual([...PACKAGE.map((kind) => `package.${kind}`), ...GROK.map((kind) => `grok.${kind}`), ...AI.map((kind) => `import.${kind}`), ...TEMPLATE.map((kind) => `template.${kind}`)].sort());
  });

  it("explains each code in the area of what is imported", () => {
    for (const code of codes) expect(explainErrorCode(code)?.text, code).toBeTruthy();
    for (const kind of PACKAGE) expect(errorCodeParts(packageFailureCode(kind))?.area, kind).toBe("BOT");
    for (const kind of GROK) expect(errorCodeParts(grokFailureCode(kind))?.area, kind).toBe("BOT");
    for (const kind of AI) expect(errorCodeParts(aiImportFailureCode(kind))?.area, kind).toBe("FILE");
    for (const kind of TEMPLATE) expect(errorCodeParts(templateFailureCode(kind))?.area, kind).toBe("TEAM");
  });

  it("takes only the reasons an import stops for from a reply", () => {
    for (const kind of AI) expect(isAiImportFailure(kind), kind).toBe(true);
    for (const other of ["not-found", "conflict", "invalid", "", undefined, null, 7, "toString"]) expect(isAiImportFailure(other), String(other)).toBe(false);
  });
});
