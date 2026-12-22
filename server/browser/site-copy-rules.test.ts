import { describe, expect, it } from "vitest";

import type { ImportCookie } from "../browser-sites.ts";
import { checkSiteCopy, neverCopied, SITE_COPY_LIMITS } from "./site-copy-rules.ts";

const NOW = 1_800_000_000;
const DAY = 24 * 60 * 60;
const cookie = (extra: Record<string, unknown> = {}) => ({
  name: "sid", value: "synthetic", domain: ".shop.test", path: "/", expires: NOW + DAY, httpOnly: true, secure: true, ...extra,
});
const check = (cookies: unknown, sites: unknown = ["shop.test"]) => checkSiteCopy({ sites, cookies }, NOW);
const reason = (cookies: unknown, sites?: unknown) => {
  const result = check(cookies, sites);
  return result.ok ? "ok" : result.reason;
};
const accepted = (cookies: unknown, sites?: unknown): ImportCookie[] => {
  const result = check(cookies, sites);
  if (!result.ok) throw new Error(result.reason);
  return result.cookies;
};

describe("the sites a person named", () => {
  it("takes cookies of a named site and of its subdomains", () => {
    const cookies = [cookie(), cookie({ domain: "shop.test" }), cookie({ domain: "auth.shop.test" }), cookie({ domain: ".a.b.shop.test" })];
    expect(accepted(cookies)).toHaveLength(4);
  });

  it("takes the subdomains a browser takes, with an underscore or a hyphen at an edge", () => {
    for (const domain of ["my_app.shop.test", "a-.shop.test", ".-a.shop.test", "_dmarc.a.shop.test"]) expect(reason([cookie({ domain })]), domain).toBe("ok");
    for (const domain of ["my_shop.test", "a_b.shop.test.other.test", "a b.shop.test", "a..shop.test"]) expect(reason([cookie({ domain })]), domain).toBe("otherSite");
    for (const domain of ["my_app.sso.shop.test", "a-.sso.shop.test"]) expect(reason([cookie({ domain })]), domain).toBe("sensitive");
    for (const site of ["my_shop.test", "shop-.test"]) expect(reason([], [site]), site).toBe("badSite");
  });

  it("refuses the whole set for one cookie of another site, a parent or a look-alike", () => {
    for (const domain of ["other.test", ".other.test", "notshop.test", "shop.test.other.test", "shop.test.", "..shop.test", "SHOP.test", "", ".", "test"]) {
      expect(reason([cookie(), cookie({ domain })]), domain).toBe("otherSite");
    }
    expect(reason([cookie({ domain: ".shop.test" })], ["auth.shop.test"])).toBe("otherSite");
  });

  it("refuses a site that is an address, a local name, a public suffix or not a host", () => {
    for (const site of ["127.0.0.1", "[::1]", "localhost", "nas.local", "com", "co.uk", "github.io", ".shop.test", "shop..test", "-a.test", "shop.test/x", "Shop.test", 5, null,
      "127.1", "0x7f.1", "192.168.257", "nas.lan", "router.home.arpa", "nas.localdomain", "abc.onion", "git.corp", `${"a.".repeat(125)}test`]) {
      expect(reason([], [site]), String(site)).toBe("badSite");
    }
    expect(reason([cookie({ domain: "me.github.io" })], ["me.github.io"])).toBe("ok");
    expect(reason([], [])).toBe("shape");
    expect(reason([], ["xn--bcher-kva.xn--p1ai"])).toBe("ok");
  });

  it("does not let a site cover hosts of other owners below it", () => {
    expect(reason([cookie({ domain: "other.city.kawasaki.jp" })], ["kawasaki.jp"])).not.toBe("ok");
    expect(reason([cookie({ domain: "bucket.s3.amazonaws.com" })], ["amazonaws.com"])).toBe("otherSite");
  });
});

describe("identity, email and financial sites", () => {
  it("refuses them by name, under country domains and for sister sites", () => {
    const sites = [
      "google.com", "google.co.id", "google.com.sg", "youtube.com", "blog.google", "live.nl", "hotmail.co.uk", "yahoo.co.jp", "zoho.eu", "sharepoint.com",
      "team.okta.com", "login.microsoftonline.us", "mail.ru", "yandex.ru", "klikbca.com", "paypal.com", "bankofexample.test", "santander.co.uk",
      "id.me", "login.gov", "workos.com", "mac.com", "youtu.be", "tenant.b2clogin.com", "danamon.co.id",
    ];
    for (const site of sites) expect(reason([], [site]), site).toBe("sensitive");
  });

  it("refuses a sensitive subdomain of a site that is not sensitive itself", () => {
    for (const domain of ["mail.shop.test", ".webmail.shop.test", "sso.shop.test", "eu.sso.shop.test", "bank.shop.test"]) {
      expect(reason([cookie(), cookie({ domain })]), domain).toBe("sensitive");
    }
  });

  it("leaves ordinary sites and their own sign-in hosts alone", () => {
    for (const host of ["shop.test", "auth.shop.test", "login.shop.test", "accounts.shop.test", "google.shop.test", "alive.test", "github.com", "mailchimp.com", "about.me", "nasa.gov", "kick.live", "draw.ing", "tunnel.pm", "mail.test", "constructor.shop.test"]) {
      expect(neverCopied(host), host).toBe(null);
    }
  });
});

describe("limits", () => {
  it("refuses too many sites and too many cookies", () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => cookie({ name: `c${index}` }));
    expect(reason(names(SITE_COPY_LIMITS.cookies))).toBe("ok");
    expect(reason(names(SITE_COPY_LIMITS.cookies + 1))).toBe("tooMany");
    expect(reason([], Array.from({ length: SITE_COPY_LIMITS.sites + 1 }, (_, index) => `s${index}.test`))).toBe("tooMany");
  });

  it("refuses an oversized cookie and an oversized set, counted in bytes", () => {
    const value = (bytes: number) => "x".repeat(bytes - "sid".length);
    expect(reason([cookie({ value: value(SITE_COPY_LIMITS.cookieBytes) })])).toBe("ok");
    expect(reason([cookie({ value: value(SITE_COPY_LIMITS.cookieBytes + 1) })])).toBe("tooLarge");
    expect(reason([cookie({ value: "é".repeat(SITE_COPY_LIMITS.cookieBytes / 2) })])).toBe("tooLarge");
    const large = Array.from({ length: 300 }, (_, index) => cookie({ name: `c${index}`, value: "x".repeat(4_000) }));
    expect(reason(large)).toBe("tooLarge");
    const host = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.shop.test`;
    const wide = Array.from({ length: 1_500 }, (_, index) => cookie({ name: `c${index}`, value: "x".repeat(500), domain: host }));
    expect(reason(wide)).toBe("ok");
    expect(reason(wide.map((entry) => ({ ...entry, path: `/${"p".repeat(100)}` })))).toBe("tooLarge");
    expect(reason(wide.map((entry) => ({ ...entry, value: "x".repeat(520) })))).toBe("tooLarge");
  });
});

describe("how long a cookie lives", () => {
  it("ends every kind of cookie within 30 days", () => {
    const cap = NOW + 30 * DAY;
    const ends = accepted([
      cookie({ name: "session", expires: -1 }),
      cookie({ name: "long", expires: NOW + 400 * DAY }),
      cookie({ name: "huge", expires: Number.MAX_VALUE }),
      cookie({ name: "short", expires: NOW + DAY }),
      cookie({ name: "host", domain: "shop.test", expires: -1 }),
    ]).map(({ name, expires }) => [name, expires]);
    expect(ends).toEqual([["session", cap], ["long", cap], ["huge", cap], ["short", NOW + DAY], ["host", cap]]);
  });

  it("leaves out a cookie that has ended, and counts it", () => {
    const result = check([cookie({ name: "a", expires: NOW }), cookie({ name: "b", expires: 0 }), cookie({ name: "c", expires: -2 }), cookie({ name: "d" })]);
    expect(result).toMatchObject({ ok: true, expired: 3, cookies: [{ name: "d" }] });
  });

  it("refuses an end that is not a number", () => {
    for (const expires of [Number.NaN, Number.POSITIVE_INFINITY, "-1", null, undefined]) expect(reason([cookie({ expires })]), String(expires)).toBe("shape");
  });
});

describe("the shape of a set", () => {
  it("refuses anything that is not a cookie", () => {
    const bad = [
      null, "x", [], {}, cookie({ name: 1 }), cookie({ name: "a=b" }), cookie({ name: "", value: "" }), cookie({ value: "a\r\nb" }), cookie({ value: "a;b" }),
      cookie({ path: "x" }), cookie({ path: "/x " }), cookie({ path: "/ " }), cookie({ path: "/;x" }), cookie({ domain: 5 }), cookie({ secure: "true" }), cookie({ httpOnly: undefined }), cookie({ sameSite: "none" }), cookie({ value: "a\tb" }), cookie({ value: " a" }), cookie({ name: "a " }), cookie({ name: "", value: "a=b" }),
      cookie({ path: `/${"x".repeat(SITE_COPY_LIMITS.pathBytes)}` }), cookie({ name: "__Secure-a", secure: false }), cookie({ name: "__Host-a" }),
      cookie({ name: "__host-a", domain: "shop.test", path: "/x" }), cookie({ name: "__Host-a", domain: "shop.test", secure: false }),
      cookie({ path: `/${"é".repeat(500)}` }), cookie({ path: `/${"?".repeat(1_000)}` }), cookie({ name: "__Http-a", httpOnly: false }), cookie({ name: "__Http-a", secure: false }),
      cookie({ name: "__Host-Http-a", domain: "shop.test", httpOnly: false }), cookie({ name: "", value: "__Secure-a" }),
    ];
    for (const raw of bad) expect(reason([raw]), JSON.stringify(raw)).toBe("shape");
    for (const cookies of [null, {}, "x"]) expect(reason(cookies)).toBe("shape");
    expect(reason([], "shop.test")).toBe("shape");
    for (const input of [null, undefined, "x", []]) expect(checkSiteCopy(input, NOW)).toEqual({ ok: false, reason: "shape" });
    expect(reason([cookie({ name: "__Host-a", domain: "shop.test" }), cookie({ name: "__Secure-a" }), cookie({ name: "" })])).toBe("ok");
  });

  it("keeps only the known fields, and drops SameSite=None from a cookie that is not secure", () => {
    expect(accepted([cookie({ sameSite: "None", secure: false, url: "https://other.test", priority: "High" })])).toEqual([cookie({ secure: false })]);
    expect(accepted([cookie({ sameSite: "Lax" })])).toEqual([cookie({ sameSite: "Lax" })]);
  });

  it("refuses a cookie that a browser keeps apart for another site's page", () => {
    for (const apart of [{ partitionKey: { topLevelSite: "https://other.test", hasCrossSiteAncestor: true } }, { partitionKey: "https://other.test" }, { partitionKeyOpaque: true }]) {
      expect(reason([cookie(), cookie({ value: "embedded", ...apart })]), JSON.stringify(apart)).toBe("shape");
    }
    expect(accepted([cookie({ partitionKey: null, partitionKeyOpaque: false }), cookie({ name: "b", partitionKey: "" })])).toEqual([cookie(), cookie({ name: "b" })]);
  });

  it("keeps the last of two cookies with one name, host and path", () => {
    expect(accepted([cookie({ value: "old" }), cookie({ value: "new" })]).map(({ value }) => value)).toEqual(["new"]);
  });

  it("keeps cookies that differ in path only", () => {
    expect(accepted([cookie(), cookie({ path: "/a" })])).toHaveLength(2);
  });

  it("names no site, host, name or value when it refuses", () => {
    expect(check([cookie({ name: "canary", value: "canary", domain: "canary.test" })])).toEqual({ ok: false, reason: "otherSite" });
  });
});
