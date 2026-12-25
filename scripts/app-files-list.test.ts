import { expect, it } from "vitest";
import { appFilesList } from "./app-files-list.ts";

const chunk = (fileName: string, more: object = {}) => ({ type: "chunk", fileName, name: "", isEntry: false, moduleIds: [], imports: [], ...more });
/** What the plugin makes of a build whose entry keeps its name. */
function listOf({ app = "assets/App-1.js", shared = "assets/shared-1.js", title = "Seira" } = {}): { build: string; page: string; files: string[]; html: string } {
  const page = { type: "asset", fileName: "index.html", source: `<html><head><title>${title}</title></head></html>` };
  const bundle = {
    "assets/index-1.js": chunk("assets/index-1.js", { name: "index", isEntry: true, imports: [shared] }),
    [app]: chunk(app, { moduleIds: ["/x/src/App.tsx"], imports: [shared] }), [shared]: chunk(shared), "assets/Later-1.js": chunk("assets/Later-1.js"), "index.html": page,
  };
  let list = "";
  const { handler } = appFilesList().generateBundle as unknown as { handler(this: object, options: object, bundle: object): void };
  handler.call({ emitFile: (file: { source: string }) => { list = file.source; }, error: (text: string) => { throw new Error(text); } }, {}, bundle);
  return { ...JSON.parse(list), html: page.source };
}

it("lists what the first screen needs, and the page names the build", () => {
  const { build, files, html } = listOf();
  expect(files).toEqual(["/assets/App-1.js", "/assets/index-1.js", "/assets/shared-1.js"]);
  expect(html).toContain(`<meta name="seira-app-files" content="${build}" />`);
});

it("is another build when any file or the page changed, also under the same entry", () => {
  const builds = [listOf(), listOf({ app: "assets/App-2.js" }), listOf({ shared: "assets/shared-2.js" }), listOf({ title: "Other" })].map((list) => list.build);
  expect(new Set(builds).size).toBe(4);
  expect(listOf().build).toBe(builds[0]);
});
