import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const jsonc = (text: string) => JSON.parse(text.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n"));

describe("public broker config", () => {
  const config = jsonc(read("../wrangler.jsonc"));
  const scripts: Record<string, string> = JSON.parse(read("../../../package.json")).scripts;

  it("cannot deploy over the hosted broker", () => {
    expect(config.name).toBeUndefined();
    expect(config.routes).toBeUndefined();
    expect(config.route).toBeUndefined();
    expect(config.d1_databases.map((db: { database_id?: string }) => db.database_id)).toEqual([undefined]);
    expect(JSON.stringify(config)).not.toContain("seira.bot");
  });

  it("offers no deploy script", () => {
    expect(Object.entries(scripts).filter(([, command]) => /wrangler\s+deploy\b.*composio-broker/.test(command))).toEqual([]);
    expect(scripts["broker:deploy"]).toBeUndefined();
  });
});
