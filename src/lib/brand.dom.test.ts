// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Brand from "./brand";

let lib: typeof Brand;
const served = (name: string) => async () => new Response(JSON.stringify({ brand: { name, accent: "#1D4ED8" }, source: "file", file: "/data/brand.json" }));
const gone = async () => { throw new TypeError("Failed to fetch"); };
const accent = () => document.documentElement.style.getPropertyValue("--color-accent");
/** The window loads another page of the same server. */
const newPage = async () => {
  vi.resetModules();
  document.documentElement.removeAttribute("style");
  lib = await import("./brand");
};

beforeEach(async () => {
  Object.assign(window, { ogb: { appFiles: {} } });
  await newPage();
});
afterEach(() => {
  sessionStorage.clear();
  Reflect.deleteProperty(window, "ogb");
});

it("shows a server's last brand until that server answers, and then what it says", async () => {
  lib.applyLastBrand();
  expect([lib.productName(), accent()]).toEqual(["Seira", ""]);
  await lib.bootstrapBrand(served("Acme Bots"));
  await newPage();
  expect(lib.productName()).toBe("Seira");
  lib.applyLastBrand();
  expect([lib.productName(), accent()]).toEqual(["Acme Bots", "#1D4ED8"]);
  await lib.bootstrapBrand(served("Acme Two"));
  lib.applyLastBrand();
  expect(lib.productName()).toBe("Acme Two");
  await newPage();
  await lib.bootstrapBrand(gone);
  lib.applyLastBrand();
  expect(lib.productName(), "a server that gives no answer keeps its last one").toBe("Acme Two");
});

it("keeps nothing in a browser", async () => {
  Reflect.deleteProperty(window, "ogb");
  await lib.bootstrapBrand(served("Acme Bots"));
  await newPage();
  lib.applyLastBrand();
  expect([lib.productName(), sessionStorage.length]).toEqual(["Seira", 0]);
});
