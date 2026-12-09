// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WHATSAPP_REMOVE_UNDO_S } from "../../shared/whatsapp-numbers";
import { useWhatsAppNumbersFixture, WHATSAPP_NUMBERS_FIXTURE, type WhatsAppNumbersControls } from "./whatsapp-numbers-fixture";

let host: HTMLDivElement;
let root: Root;
let controls: WhatsAppNumbersControls;

function Probe() {
  controls = useWhatsAppNumbersFixture();
  return null;
}

const ids = () => controls.numbers.map((number) => number.id);
const seconds = async (count: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(count * 1000); }); };

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(Probe)); });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the numbers fixture", () => {
  it("starts with the made-up numbers, one of them signed out", () => {
    expect(ids()).toEqual(WHATSAPP_NUMBERS_FIXTURE.map((number) => number.id));
    expect(controls.numbers.filter((number) => number.status.state === "signed_out")).toHaveLength(1);
    expect(controls.numbers.every((number) => number.phone.startsWith("+1 555 0100"))).toBe(true);
  });

  it("renames one number and leaves the others", async () => {
    await act(async () => controls.rename("n2", "  Sales team "));
    expect(controls.numbers.find((number) => number.id === "n2")?.name).toBe("Sales team");
    expect(controls.numbers.find((number) => number.id === "n1")?.name).toBe("Shop support");
  });

  it("removes a number at once and brings it back at its place with Undo", async () => {
    await act(async () => controls.remove("n2"));
    expect(ids()).toEqual(["n1", "n3", "n4"]);
    expect(controls.removed?.id).toBe("n2");
    await act(async () => controls.undoRemove());
    expect(ids()).toEqual(["n1", "n2", "n3", "n4"]);
    expect(controls.removed).toBeNull();
  });

  it("keeps Undo for 10 seconds and then lets the number go", async () => {
    await act(async () => controls.remove("n3"));
    await seconds(WHATSAPP_REMOVE_UNDO_S - 1);
    expect(controls.removed?.id).toBe("n3");
    await seconds(1);
    expect(controls.removed).toBeNull();
    await act(async () => controls.undoRemove());
    expect(ids()).toEqual(["n1", "n2", "n4"]);
  });

  it("gives each number made-up chats that match what the number page says", () => {
    for (const number of controls.numbers) {
      const chats = controls.chats.filter((chat) => chat.numberId === number.id);
      expect(chats.filter((chat) => chat.private)).toHaveLength(number.privateCount);
    }
    for (const chat of controls.chats.filter((item) => item.private)) {
      expect(chat.preview).toBeUndefined();
      expect(chat.handledBy).toBeUndefined();
      expect(controls.messages(chat.id)).toEqual([]);
    }
    expect(new Set(controls.chats.map((chat) => chat.id)).size).toBe(controls.chats.length);
    expect(controls.chats.every((chat) => controls.numbers.some((number) => number.id === chat.numberId))).toBe(true);
    expect(controls.messages("c4").length).toBeGreaterThan(0);
    expect(controls.messages("missing")).toEqual([]);
  });

  it("adds a number that was just linked at the end, and only once", async () => {
    const linked = { id: "n-linked-1", name: "Corner shop", phone: "+1 555 0100 505", status: { state: "connected" }, holders: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 } as const;
    await act(async () => controls.add(linked));
    expect(ids().at(-1)).toBe("n-linked-1");
    await act(async () => controls.add(linked));
    expect(ids().filter((id) => id === "n-linked-1")).toHaveLength(1);
  });
});
