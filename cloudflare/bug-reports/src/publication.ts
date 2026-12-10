import { sha256Hex } from "./common";
import { FALLBACK_TITLE, type ReportText } from "./issue-text";
import { publicPlatform, publicVersion } from "./public-fields";
import { homeUserNames, redact } from "./redact";
import type { Report } from "./schema";

export const WITHHELD_NOTE = "Part of this report was withheld because it may contain private data.";

const CONSENT = /^[0-9a-f]{64}$/;

/** Lowercase hex sha256 of the UTF-8 JSON of [title, description, diagnostics, appVersion, platform, kind], with "" for a missing title and "bug" for a missing kind. The app computes the same value over the fields it sends. */
export function consentDigest(report: Pick<Report, "title" | "description" | "diagnostics" | "appVersion" | "platform" | "kind">) {
  return sha256Hex(JSON.stringify([report.title ?? "", report.description, report.diagnostics, report.appVersion, report.platform, report.kind ?? "bug"]));
}

/**
 * The one policy at the final publication boundary. Every public text (the issue, the joined comment and the dry-run
 * preview) is built from its result. The app sends `consent`, the digest of the exact fields the person approved. The
 * Worker publishes the free text (title, description, diagnostics) only when `consent` is 64 lowercase hex characters,
 * matches the digest of the received fields, and the mask leaves every free-text field unchanged. In any other case, a
 * report without consent included, it withholds all free text, uses a fixed title and shows a neutral note. A version
 * and a platform pass only in a strict shape. The mask is a heuristic: this policy limits what a miss can expose and
 * does not prove that a published text holds no private data. The digest proves the integrity of the content, and the
 * confirmation step in the app is the human approval: both are needed. `published` tells if the free text is published, so
 * a deduplication key can tell an approved report from a withheld one.
 */
export async function publicText(report: Report): Promise<{ text: ReportText; published: boolean }> {
  const structured = { appVersion: publicVersion(report.appVersion), platform: publicPlatform(report.platform) };
  // The kind is one of two fixed words, never free text, so a withheld report keeps it.
  const kind: ReportText["kind"] = report.kind === "feature" ? "feature" : "bug";
  const withheld: ReportText = { title: FALLBACK_TITLE, kind, description: WITHHELD_NOTE, diagnostics: WITHHELD_NOTE, ...structured };

  const consent = typeof report.consent === "string" && CONSENT.test(report.consent) ? report.consent : null;
  if (consent === null || consent !== (await consentDigest(report))) return { text: withheld, published: false };

  const { description: maskedDescription, diagnostics: maskedDiagnostics, title: maskedTitle } = maskedTexts(report);
  if (maskedDescription !== report.description || maskedDiagnostics !== report.diagnostics || maskedTitle !== (report.title ?? "")) return { text: withheld, published: false };
  return { text: { title: report.title, kind, description: report.description, diagnostics: report.diagnostics, ...structured }, published: true };
}

/** The masked texts. The fingerprint uses them. They are never published. */
export function maskedTexts(report: Report) {
  const userNames = homeUserNames([report.description, report.diagnostics, report.title ?? "", report.appVersion, report.platform]);
  const clean = (value: string) => redact(value, { installId: report.installId, userNames });
  return { title: clean(report.title ?? ""), description: clean(report.description), diagnostics: clean(report.diagnostics) };
}
