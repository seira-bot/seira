import { describe, expect, it } from "vitest";
import { SHARED_CHAT_TITLE } from "../../shared/wire";
import { t } from "./i18n";
import { isUntitledTaskTitle, localizedTaskTitle } from "./task-title";

describe("localizedTaskTitle", () => {
  it.each(["New thread", "New task", "Untitled chat"])("shows %s as New thread", (stored) => {
    expect(localizedTaskTitle(stored)).toBe("New thread");
    expect(isUntitledTaskTitle(stored)).toBe(true);
  });

  it("keeps a title that the person or the first reply chose", () => {
    expect(localizedTaskTitle("Pricing test results")).toBe("Pricing test results");
    expect(isUntitledTaskTitle("Pricing test results")).toBe(false);
    expect(isUntitledTaskTitle(undefined)).toBe(false);
  });

  it("names the shared chat by its own words", () => {
    expect(localizedTaskTitle(SHARED_CHAT_TITLE)).toBe(t("task.sharedChat"));
  });
});
