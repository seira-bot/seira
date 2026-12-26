import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createSiteCopySender, siteCopySendError } from "./site-copy-sender.ts";
import { checkSiteCopy, SITE_COPY_LIMITS } from "./site-copy-rules.ts";
import { createSiteCopyTransfers, openSiteCopy } from "./site-copy-transfer.ts";
import { FAKE_NOW_MS, FAKE_NOW_UNIX, makeFakeHome, writeFakeBrowser, type FakeCookie } from "./chrome-import/testing/fake-profile.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function computer(cookies: FakeCookie[]) {
  const home = makeFakeHome();
  homes.push(home);
  writeFakeBrowser(join(home, ".config", "google-chrome"), [{ cookies }]);
  return createSiteCopySender({ home, env: {}, platform: "linux", tmpRoot: home, now: () => FAKE_NOW_MS, runCommand: async () => "" });
}

async function copy(cookies: FakeCookie[], sites = ["shop.example.com"], change: { publicKey?: string } = {}) {
  const sender = computer(cookies);
  const { listing } = await sender.sites("chrome:Default");
  const transfers = createSiteCopyTransfers();
  const asked = { session: "s-owner", target: { bot: "pepper" }, origin: "https://seira.example.com", sites };
  const { ticket, publicKey } = await transfers.issue({ ...asked, browserSession: "b", engine: "agent-browser", seen: { bots: ["pepper"], boxed: true } });
  const sealed = await sender.seal({ listing, publicKey, binding: { ...asked, ticket }, ...change });
  const claim = transfers.take(ticket, "s-owner");
  if (claim.state !== "open") throw new Error(claim.state);
  const opened = await openSiteCopy(claim.transfer, sealed.encapsulatedKey, sealed.ciphertext) as { cookies: { name: string; expires: number }[] };
  return { sealed, opened, received: checkSiteCopy({ sites, cookies: opened.cookies }, FAKE_NOW_UNIX) };
}

const sid = (change: Partial<FakeCookie> = {}): FakeCookie => ({ hostKey: ".shop.example.com", name: "sid", value: "synthetic", ...change });
const problemOf = (copying: Promise<unknown>) => copying.then(() => "none", (error: unknown) => siteCopySendError(error).problem);

describe("the sender of a site copy", () => {
  it("leaves out what the server would refuse, so one odd cookie does not stop the rest", async () => {
    const { sealed, opened, received } = await copy([
      sid(),
      sid({ name: "session-only", expiresUnix: null }),
      sid({ hostKey: "mail.shop.example.com", name: "mail" }),
      sid({ name: "__Host-broken" }),
      sid({ name: "semi", value: "a;b" }),
      sid({ name: "huge", value: "x".repeat(SITE_COPY_LIMITS.cookieBytes + 1) }),
      sid({ name: "locked", scheme: "unknown" }),
      { hostKey: ".other.org", name: "other", value: "not chosen" },
    ]);
    expect(opened.cookies.map(({ name }) => name).sort()).toEqual(["session-only", "sid"]);
    expect(Math.max(...opened.cookies.map(({ expires }) => expires))).toBeLessThanOrEqual(FAKE_NOW_UNIX + SITE_COPY_LIMITS.lifetimeSeconds);
    expect(sealed.skipped).toBe(5);
    expect(received).toMatchObject({ ok: true, expired: 0 });
  });

  it("names sensitive sites as refused, never suggests one, and drops names the server can't take", async () => {
    const signedIn = { secure: true, httpOnly: true };
    const { sites } = await computer([
      sid(signedIn), sid({ hostKey: ".google.co.id", ...signedIn }), sid({ hostKey: ".okta.com", ...signedIn }), sid({ hostKey: ".chase.com", ...signedIn }), sid({ hostKey: "printer.lan" }),
    ]).sites("chrome:Default");
    expect(Object.fromEntries(sites.map(({ site, refused, suggested }) => [site, [refused, suggested]]))).toEqual({
      "shop.example.com": [null, true], "google.co.id": ["email", false], "okta.com": ["identity", false], "chase.com": ["financial", false],
    });
  });

  it("refuses a sensitive site, an empty copy, too many cookies and a key that is none", async () => {
    const google = sid({ hostKey: ".google.com" });
    expect(await problemOf(copy([google], ["google.com"]))).toBe("sensitive");
    expect(await problemOf(copy([sid({ name: "semi", value: "a;b" })]))).toBe("nothing");
    expect(await problemOf(copy(Array.from({ length: SITE_COPY_LIMITS.cookies + 1 }, (_, n) => sid({ name: `c${n}` }))))).toBe("tooMany");
    expect(await problemOf(copy([sid()], undefined, { publicKey: "AAAA" }))).toBe("badKey");
    expect(await problemOf(copy([sid()], undefined, { publicKey: Buffer.alloc(65, 4).toString("base64url") }))).toBe("badKey");
  });

  it("checks a choice against its own listing and the rules", async () => {
    const sender = computer([sid(), sid({ hostKey: ".google.com" })]);
    const { listing } = await sender.sites("chrome:Default");
    expect(await problemOf(sender.check(listing, ["shop.example.com"]))).toBe("none");
    expect(await problemOf(sender.check(listing, ["google.com"]))).toBe("sensitive");
    expect(await problemOf(sender.check(listing, ["shop.example.com", "elsewhere.org"]))).toBe("badSite");
    expect(await problemOf(sender.check("another", ["shop.example.com"]))).toBe("badSite");
  });

  it("uses a listing once", async () => {
    const sender = computer([sid()]);
    const { listing } = await sender.sites("chrome:Default");
    const { publicKey } = await createSiteCopyTransfers().issue({ session: "s", target: { bot: "b" }, origin: "https://seira.example.com", sites: ["shop.example.com"], browserSession: "b", engine: "agent-browser", seen: { bots: ["pepper"], boxed: true } });
    const input = { listing, publicKey, binding: { ticket: "t", session: "s", target: { bot: "b" }, origin: "https://seira.example.com", sites: ["shop.example.com"] } };
    await sender.seal(input);
    expect(await problemOf(sender.seal(input))).toBe("browser");
  });

  it("keeps the words of an unexpected error to itself", () => {
    expect(siteCopySendError(new Error("/home/someone/secret-value"))).toMatchObject({ problem: "failed", message: "Seira could not copy these sign-ins." });
  });
});
