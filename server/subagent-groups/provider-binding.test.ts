import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ProviderIdentity, ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createProviderBinder, PROVIDER_SCHEMA, providerRecords } from "./provider-binding.ts";

const KEY = "sk-test-0123456789", ROUTE = { instanceId: "one", model: "m" };
const at = (endpoint: string, account = KEY): ProviderIdentity => ({ endpoint, account });

let root: string, db: DatabaseSync, now: ProviderIdentity | null, instance: ProviderInstance | null, lines: string[];
const provider = (identity: ProviderInstance["identity"] = async () => now) => ({ identity }) as ProviderInstance;
function start() {
  db = new DatabaseSync(join(root, "runtime.db"));
  db.exec(PROVIDER_SCHEMA);
  return createProviderBinder(providerRecords(db), { get: (id) => (id === "one" ? instance : null) }, (line) => { lines.push(line); });
}
const stored = () => JSON.stringify(db.prepare("SELECT * FROM subagent_group_providers").all());

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seira-binding-"));
  now = at("https://one.test/v1");
  instance = provider();
  lines = [];
});
afterEach(() => { db.close(); removeTempDir(root); });

it("stays the same for an unchanged provider, over a restart and a new instance of it", async () => {
  const first = await start().bind(ROUTE);
  expect(first).toMatchObject({ instance, binding: { endpoint: expect.any(String), account: expect.any(String) } });
  db.close();
  instance = provider();
  const again = await start().bind(ROUTE);
  expect(again!.binding).toEqual(first!.binding);
  expect(again!.instance).toBe(instance);
});

it("changes the endpoint or the account alone, and gives an earlier one no old id back", async () => {
  const { bind } = start(), first = (await bind(ROUTE))!.binding;
  now = at("https://two.test/v1");
  const moved = (await bind(ROUTE))!.binding;
  expect(moved.endpoint).not.toBe(first.endpoint);
  expect(moved.account).toBe(first.account);
  now = at("https://two.test/v1", "sk-test-another");
  const rekeyed = (await bind(ROUTE))!.binding;
  expect(rekeyed.endpoint).toBe(moved.endpoint);
  expect(rekeyed.account).not.toBe(first.account);
  now = at("https://one.test/v1");
  const back = (await bind(ROUTE))!.binding;
  expect([back.endpoint, back.account]).not.toContain(first.endpoint);
  expect([back.endpoint, back.account]).not.toContain(first.account);
});

it("keeps neither the endpoint, the key nor a fast hash of them, and says none of them", async () => {
  now = at("https://ada:pass@one.test/v1");
  const { bind } = start(), answer = await bind(ROUTE);
  instance = provider(async () => { throw new TypeError(`bad line: key = "${KEY}"`); });
  expect(await bind(ROUTE)).toBeNull();
  expect(lines).toEqual(["the endpoint and account of one could not be read (TypeError)"]);
  const all = stored() + JSON.stringify(answer!.binding) + lines.join();
  for (const text of [KEY, "one.test", "pass"]) expect(all).not.toContain(text);
  for (const value of [KEY, "https://ada:pass@one.test/v1"]) for (const name of ["md5", "sha1", "sha256", "sha512"]) for (const form of ["hex", "base64"] as const)
    expect(all).not.toContain(createHash(name).update(value).digest(form));
});

it("is nothing for a provider that is gone, cannot name its account, or was replaced while it was asked", async () => {
  const { bind } = start();
  expect(await bind({ instanceId: "two", model: "m" })).toBeNull();
  instance = provider(async () => null);
  expect(await bind(ROUTE)).toBeNull();
  instance = {} as ProviderInstance;
  expect(await bind(ROUTE)).toBeNull();
  instance = provider(async () => { instance = provider(); return now; });
  expect(await bind(ROUTE)).toBeNull();
});

it("counts a provider whose record cannot be read as another one", async () => {
  const { bind } = start(), first = (await bind(ROUTE))!.binding;
  db.exec("UPDATE subagent_group_providers SET json = '{\"endpoint\":{}}'");
  const next = (await bind(ROUTE))!.binding;
  expect(next.endpoint).not.toBe(first.endpoint);
  expect(next.account).not.toBe(first.account);
  expect((await bind(ROUTE))!.binding).toEqual(next);
});

it("gives questions that come at once one answer, and asks for the model and the folder of the task", async () => {
  const identity = vi.fn(async () => now);
  instance = provider(identity);
  const { bind } = start();
  const [one, two, other] = await Promise.all([bind(ROUTE, "/work"), bind(ROUTE), bind({ ...ROUTE, model: "n" })]);
  expect(one!.binding).toEqual(two!.binding);
  expect(other!.binding.account).not.toBe(one!.binding.account);
  expect(identity.mock.calls).toEqual([[{ model: "m", cwd: "/work" }], [{ model: "m" }], [{ model: "n" }]]);
});
