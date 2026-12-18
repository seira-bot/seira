import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";

describe("chat-formatting skill guide", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const guide = skills.find((skill) => skill.manifest.id === "chat-formatting")?.instructions ?? "";
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((skill) => skill.manifest.id);

  it("mounts when a reply's formatting comes up, and stays out of other work", () => {
    for (const text of [
      "Please use bullet points and bold the key numbers",
      "Can you reply in Markdown?",
      "format your answer as a table",
      "put the command in a code block",
      "I moved you from Slack, keep using mrkdwn",
      "why does your formatting look broken",
    ]) {
      expect(ids(text), text).toContain("chat-formatting");
    }
    for (const text of [
      "book a call for Friday",
      "fix the failing test in src/app.ts",
      "summarize this email",
      "chart our signups by month",
    ]) {
      expect(ids(text), text).not.toContain("chat-formatting");
    }
  });

  it("stays short and keeps replies for other apps in their own format", () => {
    expect(guide).not.toBe("");
    expect(guide.split("\n").length).toBeLessThanOrEqual(80);
    expect(guide).toContain("that app's or file's own format");
  });
});
