export const BUG_REPORT_ISSUE_FORM = "https://github.com/seira-bot/seira/issues/new";
export const BUG_REPORT_ISSUE_MAX_URL = 8_000;

const ISSUE_TEMPLATES: ReadonlySet<string> = new Set(["bug_report.yml", "feature_request.yml"]);

export function isBugReportIssueUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > BUG_REPORT_ISSUE_MAX_URL) return false;
  try {
    const url = new URL(value);
    return url.origin === "https://github.com" && url.pathname === "/seira-bot/seira/issues/new" && ISSUE_TEMPLATES.has(url.searchParams.get("template") ?? "");
  } catch {
    return false;
  }
}
