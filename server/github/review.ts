import type { GithubAppToolName } from "../../shared/github-app.ts";

/** The most characters of final text a card carries. A longer text is held back, not cut. */
export const GITHUB_REVIEW_MAX = 20_000;
export const GITHUB_REVIEW_TOO_LONG_MESSAGE = "This text is too long for the owner to review in full, so it was not sent. Make it shorter and try again.";

const FIELD_LABELS: Record<string, string> = { title: "Title", body: "Text", message: "Message" };

/** The full text that a card shows for a write: the destination, then every covered field as it will be sent, then the file paths of a commit. */
export function githubReview(name: GithubAppToolName, args: Record<string, unknown>, fields: readonly string[]): { text: string; chars: number } {
  const lines = [`Repository: ${String(args.repo)}`];
  if (typeof args.number === "number") lines.push(`${name === "GITHUB_APP_CREATE_COMMENT" ? "Comment on" : "Pull request"}: #${args.number}`);
  if (typeof args.branch === "string") lines.push(`Branch: ${args.branch}`);
  let chars = 0;
  for (const field of fields) {
    const value = String(args[field] ?? "");
    chars += value.length;
    lines.push("", `${FIELD_LABELS[field] ?? field}:`, value);
  }
  if (Array.isArray(args.files)) {
    const files = args.files as Array<{ path?: unknown; content?: unknown; delete?: unknown }>;
    lines.push("", `Files (${files.length}). Their contents are published as they are:`);
    for (const file of files) lines.push(file.delete === true ? `${String(file.path)} (deleted)` : `${String(file.path)} (${Buffer.byteLength(String(file.content ?? ""))} B)`);
  }
  return { text: lines.join("\n"), chars };
}
