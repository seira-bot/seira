import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { siteCopyAAD, SITE_COPY_INFO } from "../../shared/site-copy-envelope.ts";
import { createSiteCopyTransfers, openSiteCopy, SITE_COPY_TICKET_MS, type SiteCopyAnswer, type SiteCopyTransfers } from "./site-copy-transfer.ts";

afterEach(() => { vi.useRealTimers(); });

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const about = { session: "s-owner", target: { bot: "pepper" }, origin: "https://seira.example.test", sites: ["shop.test", "news.test"], browserSession: "bot-pepper", engine: "agent-browser" as const, seen: { bots: ["pepper"], boxed: true } };

function opening(transfers: SiteCopyTransfers, ticket: string) {
  const claim = transfers.take(ticket, "s-owner");
  if (claim.state !== "open") throw new Error(`the ticket is ${claim.state}`);
  return claim;
}
const DONE: SiteCopyAnswer = { status: 200, body: { imported: { sites: 1, cookies: 2 }, skipped: 0 } };

async function seal(publicKey: string, aad: Uint8Array, text: string | Uint8Array, info = SITE_COPY_INFO) {
  const encode = new TextEncoder();
  const { enc, ct } = await suite.seal(
    { recipientPublicKey: await suite.kem.deserializePublicKey(Buffer.from(publicKey, "base64url")), info: encode.encode(info) },
    typeof text === "string" ? encode.encode(text) : text,
    aad,
  );
  return [Buffer.from(enc).toString("base64url"), Buffer.from(ct).toString("base64url")] as const;
}

describe("open transfers", () => {
  it("use a new ticket and a new key each time", async () => {
    const transfers = createSiteCopyTransfers();
    const [one, two] = [await transfers.issue(about), await transfers.issue(about)];
    expect(one.ticket).not.toBe(two.ticket);
    expect(one.publicKey).not.toBe(two.publicKey);
    expect(Buffer.from(one.publicKey, "base64url")).toHaveLength(65);
  });

  it("give a ticket once, and only to the session that asked", async () => {
    const transfers = createSiteCopyTransfers();
    const { ticket } = await transfers.issue(about);
    expect(transfers.take(ticket, "s-other")).toEqual({ state: "unknown" });
    expect(transfers.size()).toBe(1);
    expect(opening(transfers, ticket).transfer).toMatchObject({ ...about, ticket });
    expect(transfers.size()).toBe(0);
    expect(transfers.take(ticket, "s-owner").state).toBe("used");
    expect(transfers.take("never-made", "s-owner")).toEqual({ state: "unknown" });
  });

  it("give a second use the first one's answer, also while the first still runs, and only in the same session", async () => {
    const transfers = createSiteCopyTransfers();
    const { ticket } = await transfers.issue(about);
    const first = opening(transfers, ticket), second = transfers.take(ticket, "s-owner");
    if (second.state !== "used") throw new Error(second.state);
    let answered = false;
    void second.answer.then(() => { answered = true; });
    await new Promise((done) => setImmediate(done));
    expect(answered).toBe(false);
    first.end(DONE);
    expect(await second.answer).toEqual(DONE);
    expect(transfers.take(ticket, "s-other")).toEqual({ state: "unknown" });
  });

  it("forget an answer when the ticket's five minutes end, and never call that ticket unused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const transfers = createSiteCopyTransfers();
    const { ticket, expiresAt } = await transfers.issue(about);
    vi.advanceTimersByTime(SITE_COPY_TICKET_MS - 1_000);
    opening(transfers, ticket).end(DONE);
    vi.advanceTimersByTime(999);
    expect(transfers.take(ticket, "s-owner").state).toBe("used");
    vi.setSystemTime(expiresAt);
    expect(transfers.take(ticket, "s-owner"), "the timer is late").toEqual({ state: "unknown" });
    vi.advanceTimersByTime(1);
    expect(transfers.ended()).toBe(0);
    expect(transfers.take(ticket, "s-owner")).toEqual({ state: "unknown" });
  });

  it("remember at most 100 ended transfers", async () => {
    const transfers = createSiteCopyTransfers();
    const first = await transfers.issue(about);
    opening(transfers, first.ticket).end(DONE);
    for (let count = 0; count < 100; count += 1) opening(transfers, (await transfers.issue(about)).ticket).end(DONE);
    expect(transfers.ended()).toBe(100);
    expect(transfers.take(first.ticket, "s-owner")).toEqual({ state: "unknown" });
  });

  it("drop the private key after five minutes, without a request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const transfers = createSiteCopyTransfers();
    const { ticket, expiresAt } = await transfers.issue(about);
    expect(expiresAt).toBe(Date.now() + 5 * 60 * 1000);
    vi.advanceTimersByTime(SITE_COPY_TICKET_MS - 1);
    expect(transfers.size()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(transfers.size()).toBe(0);
    expect(transfers.take(ticket, "s-other")).toEqual({ state: "unknown" });
    expect(transfers.take(ticket, "s-owner")).toEqual({ state: "expired" });
    vi.advanceTimersByTime(SITE_COPY_TICKET_MS);
    expect(transfers.ended()).toBe(0);
  });

  it("refuse an expired ticket also when the timer is late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const transfers = createSiteCopyTransfers();
    const { ticket, expiresAt } = await transfers.issue(about);
    vi.setSystemTime(expiresAt);
    expect(transfers.size()).toBe(1);
    expect(transfers.take(ticket, "s-owner")).toEqual({ state: "expired" });
    expect(transfers.size()).toBe(0);
  });

  it("keep at most 20 keys, and drop the oldest first", async () => {
    const transfers = createSiteCopyTransfers();
    const first = await transfers.issue(about);
    const second = await transfers.issue(about);
    for (let count = 0; count < 19; count += 1) await transfers.issue(about);
    expect(transfers.size()).toBe(20);
    expect(transfers.take(first.ticket, "s-owner")).toEqual({ state: "expired" });
    expect(transfers.take(second.ticket, "s-owner").state).toBe("open");
  });
});

describe("opening a sealed copy", () => {
  async function opened(change: { aad?: Partial<Parameters<typeof siteCopyAAD>[0]>; info?: string; text?: string | Uint8Array } = {}) {
    const transfers = createSiteCopyTransfers();
    const { ticket, publicKey } = await transfers.issue(about);
    const [enc, ct] = await seal(publicKey, siteCopyAAD({ ...about, ticket, ...change.aad }), change.text ?? '{"cookies":[]}', change.info);
    return openSiteCopy(opening(transfers, ticket).transfer, enc, ct);
  }

  it("reads the JSON, whatever the order of the sites", async () => {
    expect(await opened()).toEqual({ cookies: [] });
    expect(await opened({ aad: { sites: ["news.test", "shop.test", "news.test"] } })).toEqual({ cookies: [] });
  });

  it("refuses every other binding", async () => {
    for (const aad of [
      { ticket: "another-ticket" }, { session: "s-other" }, { target: { bot: "salt" } }, { target: { profile: "pepper" } },
      { origin: "https://other.example.test" }, { sites: ["shop.test"] }, { sites: [...about.sites, "extra.test"] },
    ]) expect(await opened({ aad }), JSON.stringify(aad)).toBeNull();
  });

  it("refuses another use's info string, text that is not JSON and bytes that are not UTF-8", async () => {
    expect(await opened({ info: "Seira phone secret" })).toBeNull();
    expect(await opened({ text: "not json" })).toBeNull();
    expect(await opened({ text: new Uint8Array([0x22, 0xff, 0x22]) })).toBeNull();
  });

  it("refuses another transfer's key and a malformed envelope", async () => {
    const transfers = createSiteCopyTransfers();
    const [mine, other] = [await transfers.issue(about), await transfers.issue(about)];
    const { transfer } = opening(transfers, mine.ticket);
    const aad = siteCopyAAD({ ...about, ticket: mine.ticket });
    const [enc, ct] = await seal(other.publicKey, aad, "{}");
    expect(await openSiteCopy(transfer, enc, ct)).toBeNull();
    const [good, text] = await seal(mine.publicKey, aad, "{}");
    for (const [key, sealed] of [[undefined, text], [good, undefined], [good, ""], [`${good}=`, text], [good.slice(4), text], [good, "AAAA"]]) {
      expect(await openSiteCopy(transfer, key, sealed)).toBeNull();
    }
    expect(await openSiteCopy(transfer, good, text)).toEqual({});
  });
});
