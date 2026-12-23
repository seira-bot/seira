import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

it("a page takes its hold on the copies before it reads the session, and ends them when it is signed out", () => {
  const main = read("../main.tsx");
  const hold = main.indexOf("await openSavedCopies()"), session = main.indexOf("await readSessionState()"), show = main.indexOf("showSavedCopy(savedOwnerOf(session))");
  expect(hold).toBeGreaterThan(0);
  expect(session).toBeGreaterThan(hold);
  expect(show).toBeGreaterThan(session);
  expect(main).toMatch(/session\.kind === "unauthenticated"\) \{\n\s+await Promise\.all\(\[pageLanguage, endSavedCopies\(\)\]\)/);
});

it("Sign out ends the copies before it asks the server", () => {
  expect(read("../components/settings/pages/AccountPages.tsx")).toMatch(/endSavedCopies\(\)\.then\(\(\) => api\("\/api\/auth\/logout"/);
});
