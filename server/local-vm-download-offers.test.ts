import { describe, expect, it } from "vitest";

import type { ContainerComputerStatus } from "./container-computer.ts";
import { createLocalVmDownloadAsks, LOCAL_VM_DOWNLOAD_DETAIL_CODE, LOCAL_VM_DOWNLOAD_TOOL, localVmNeedsImage } from "./local-vm-download-offers.ts";
import type { Notification } from "./notify.ts";
import type { Store } from "./store.ts";
import "./server-line-packs.ts";

describe("a Private desktop that needs only its image", () => {
  const base = { runtime: "podman", daemonUp: true, image: true, container: "missing", create_supported: true, ready: false } as unknown as ContainerComputerStatus;
  it("is one whose runtime runs and that has no desktop and no image yet", () => {
    const missingImage = { ...base, image: false };
    expect(localVmNeedsImage(missingImage)).toBe(true);
    expect(localVmNeedsImage(base)).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, daemonUp: false })).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, runtime: null })).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, container: "stopped" })).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, create_supported: false })).toBe(false);
  });
});

describe("the Private desktop download card", () => {
  const bot = { id: "b1", name: "Scout", color: "green" as const, notifications: true };
  const owner = (generation = "g1", threadId = "t1") => ({ threadId, generation });
  function fixture() {
    const rows: Array<{ id: string; threadId: string; card?: Record<string, any> }> = [];
    const sent: Array<Notification | null> = [];
    const store = {
      groupByThread: () => undefined,
      projectBotForTask: () => null,
      setTaskActivity: () => undefined,
      appendMessage: (threadId: string, row: object) => { const added = { id: `m${rows.length}`, threadId, ...row }; rows.push(added); return added; },
      messagesFor: (threadId: string) => rows.filter((row) => row.threadId === threadId),
      patchMessage: (_threadId: string, id: string, patch: object) => { Object.assign(rows.find((row) => row.id === id)!, patch); return true; },
    } as unknown as Store;
    const asks = createLocalVmDownloadAsks({ store, notify: (notification) => sent.push(notification) });
    const cards = () => rows.filter((row) => row.card?.tool === LOCAL_VM_DOWNLOAD_TOOL);
    const openCard = async () => {
      for (let tries = 0; tries < 50 && !cards().some((row) => !row.card!.answered); tries += 1) await Promise.resolve();
      return cards().find((row) => !row.card!.answered)!;
    };
    return { asks, rows, sent, cards, openCard };
  }

  it("shows one permission card, and an Allow on it covers that desktop and request once", async () => {
    const { asks, sent, cards, openCard } = fixture();
    const consent = asks.consent(owner(), "vm-shared", "m-request", bot);
    const card = await openCard();
    expect(card.card).toMatchObject({ requestType: "permission", tool: LOCAL_VM_DOWNLOAD_TOOL, summaryCode: LOCAL_VM_DOWNLOAD_DETAIL_CODE, options: ["Allow once", "Deny"] });
    expect(sent).toEqual([expect.objectContaining({ kind: "approval", threadId: "t1", requestId: card.card!.requestId })]);
    expect(asks.answer(card.card!.requestId, "allow")).toBe(true);
    await expect(consent).resolves.toBe("allowed");
    expect(card.card!.answered).toBe("allow");
    expect(cards()).toHaveLength(1);

    expect(asks.take("t1", "vm-other", "m-request")).toBe(false);
    await asks.consent(owner(), "vm-shared", "m-request", bot, 0);
    const again = await openCard();
    asks.answer(again.card!.requestId, "allow");
    expect(asks.take("t1", "vm-shared", "m-request")).toBe(true);
    expect(asks.take("t1", "vm-shared", "m-request")).toBe(false);
  });

  it("drops an Allow once the person wrote again before the download", async () => {
    const { asks, openCard } = fixture();
    const consent = asks.consent(owner(), "vm-shared", "m-request", bot);
    asks.answer((await openCard()).card!.requestId, "allow");
    await consent;
    expect(asks.take("t1", "vm-shared", "m-newer")).toBe(false);
  });

  it("never lets a chat message, a second pick or an unknown answer stand in for the Allow", async () => {
    const { asks, cards } = fixture();
    await expect(asks.consent(owner(), "vm-shared", "m-request", bot, 1)).resolves.toBe("waiting");
    await expect(asks.consent(owner(), "vm-shared", "m-newer", bot, 1)).resolves.toBe("waiting");
    expect(cards()).toHaveLength(1);
    expect(asks.answer("not-a-card", "allow")).toBe(false);
    expect(asks.take("t1", "vm-shared", "m-request")).toBe(false);
    expect(asks.take("t1", "vm-shared", "m-newer")).toBe(false);
  });

  it("refuses for the rest of the turn after a Deny, and asks again on the person's next request", async () => {
    const { asks, cards, openCard } = fixture();
    const consent = asks.consent(owner("g1"), "vm-shared", "m-request", bot);
    const card = await openCard();
    asks.answer(card.card!.requestId, "deny");
    await expect(consent).resolves.toBe("declined");
    expect(card.card!.answered).toBe("deny");
    await expect(asks.consent(owner("g1"), "vm-shared", "m-request", bot, 1)).resolves.toBe("declined");
    expect(cards()).toHaveLength(1);
    expect(asks.take("t1", "vm-shared", "m-request")).toBe(false);

    await expect(asks.consent(owner("g2"), "vm-shared", "m-next", bot, 1)).resolves.toBe("waiting");
    expect(cards()).toHaveLength(2);
  });

  it("closes the card when its turn ends, and the late answer settles nothing", async () => {
    const { asks, openCard } = fixture();
    const consent = asks.consent(owner("g1"), "vm-shared", "m-request", bot);
    const card = await openCard();
    asks.cancel("t1", "g2");
    expect(card.card!.answered).toBeUndefined();
    asks.cancel("t1", "g1");
    await expect(consent).resolves.toBe("ended");
    expect(card.card).toMatchObject({ answered: "deny", dismissed: true });
    expect(asks.answer(card.card!.requestId, "allow")).toBe(false);
    expect(asks.take("t1", "vm-shared", "m-request")).toBe(false);
  });

  it("forgets an Allow when the conversation's requests are closed", async () => {
    const { asks, openCard } = fixture();
    const consent = asks.consent(owner(), "vm-shared", "m-request", bot);
    asks.answer((await openCard()).card!.requestId, "allow");
    await consent;
    asks.cancel("t1");
    expect(asks.take("t1", "vm-shared", "m-request")).toBe(false);
  });
});
