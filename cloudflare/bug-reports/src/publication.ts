import { FALLBACK_TITLE, type ReportText } from "./issue-text";
import { publicPlatform, publicVersion } from "./public-fields";
import { homeUserNames, redact } from "./redact";
import type { Report } from "./schema";

export const WITHHELD_NOTE = "Part of this report was withheld because it may contain private data.";

/**
 * The one policy at the final publication boundary. Every public text (the issue, the joined comment and the dry-run
 * preview) is built from its result. The person confirms the exact text in the app, so the Worker publishes a free-text
 * field only when the mask leaves it unchanged. A field that the mask would change is withheld whole and a neutral note
 * takes its place: the Worker never publishes an edited text that the person did not see. A version and a platform pass
 * only in a strict shape. The mask is a heuristic, so this policy limits what a miss can expose but does not prove that
 * a published text holds no private data.
 */
export function publicText(report: Report): ReportText {
  const userNames = homeUserNames([report.description, report.diagnostics, report.title ?? "", report.appVersion, report.platform]);
  const clean = (value: string) => redact(value, { installId: report.installId, userNames });
  const publish = (value: string) => (clean(value) === value ? value : WITHHELD_NOTE);

  const description = publish(report.description);
  const title = report.title === undefined ? undefined : publish(report.title);
  return {
    title: title === WITHHELD_NOTE || (title === undefined && description === WITHHELD_NOTE) ? FALLBACK_TITLE : title,
    description,
    diagnostics: publish(report.diagnostics),
    appVersion: publicVersion(report.appVersion),
    platform: publicPlatform(report.platform),
  };
}

/** The masked texts, for the fingerprint only. They are never published. */
export function maskedTexts(report: Report) {
  const userNames = homeUserNames([report.description, report.diagnostics, report.title ?? "", report.appVersion, report.platform]);
  const clean = (value: string) => redact(value, { installId: report.installId, userNames });
  return { description: clean(report.description), diagnostics: clean(report.diagnostics) };
}
