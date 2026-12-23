import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { codexDefersTools, learnCodexToolSearch, parseCodexModelList } from "./codex-tool-search.ts";

const scratch = mkdtempSync(join(tmpdir(), "seira-codex-models-"));
afterAll(() => removeTempDir(scratch));

/** A CLI that prints `output` for `debug models --bundled` and counts its launches in a file. */
function cli(name: string, output: string, exit = 0) {
  const path = join(scratch, `${name}.mjs`);
  writeFileSync(path, `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(`${path}.runs`)}, process.argv.slice(2).join(" ") + "\\n");
process.stdout.write(${JSON.stringify(output)});
process.exitCode = ${exit};
`);
  chmodSync(path, 0o755);
  return path;
}
const list = (models: Record<string, boolean>) => JSON.stringify({ models: Object.entries(models).map(([slug, supports_search_tool]) => ({ slug, supports_search_tool, other: 1 })) });

describe("which models Codex defers tools for", () => {
  it("reads the list of a version once and matches a model as Codex does", async () => {
    const path = cli("known", list({ "gpt-5.5": true, "gpt-5.5-plain": false, "gpt-6": true }));
    expect(codexDefersTools("codex-cli 1", "gpt-5.5")).toBeNull();
    await Promise.all([learnCodexToolSearch(path, "codex-cli 1", process.env), learnCodexToolSearch(path, "codex-cli 1", process.env)]);
    await learnCodexToolSearch(path, "codex-cli 1", process.env);
    expect(readFileSync(`${path}.runs`, "utf8")).toBe("debug models --bundled\n");

    const defers = (model: string) => codexDefersTools("codex-cli 1", model);
    expect(defers("gpt-5.5")).toBe(true);
    expect(defers("gpt-5.5-2026-01-01")).toBe(true);
    expect(defers("gpt-5.5-plain-2")).toBe(false);
    expect(defers("openai/gpt-6-sol")).toBe(true);
    expect(defers("a/b/gpt-6")).toBe(false);
    expect(defers("gpt-5.4-mini")).toBe(false);
    expect(codexDefersTools("codex-cli 2", "gpt-5.4-mini")).toBeNull();
    expect(codexDefersTools(undefined, "gpt-5.4-mini")).toBeNull();
  });

  it("leaves a CLI that cannot say unknown, and asks it again only later", async () => {
    const failing = cli("failing", list({ "gpt-5.5": true }), 1);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    for (const [at, runs] of [[1_000_000, 1], [1_599_999, 1], [1_600_000, 2]] as const) {
      now.mockReturnValue(at);
      await learnCodexToolSearch(failing, "codex-cli failing", process.env);
      expect(readFileSync(`${failing}.runs`, "utf8").trim().split("\n")).toHaveLength(runs);
    }
    now.mockRestore();
    await learnCodexToolSearch(join(scratch, "gone"), "codex-cli gone", process.env);
    for (const version of ["codex-cli failing", "codex-cli gone"]) expect(codexDefersTools(version, "gpt-5.4-mini")).toBeNull();
  });

  it("takes no part of a list it does not understand", () => {
    for (const text of ["", "null", "{}", '{"models":[]}', '{"models":[null]}', '{"models":[{"slug":"a"}]}', '{"models":[{"slug":"a","supports_search_tool":true},{"slug":"","supports_search_tool":true}]}']) {
      expect(parseCodexModelList(text), text).toBeNull();
    }
  });
});
