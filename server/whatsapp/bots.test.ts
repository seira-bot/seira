import { expect, it } from "vitest";

import { whatsappBots } from "./bots.ts";

it("knows the bots that live here with their running turns, and the bots of each department", () => {
  const bots = [
    { id: "a", section: "Sales", tasks: [{ threadId: "t1" }, { threadId: "t2" }, { threadId: "t3" }] },
    { id: "b", section: "Sales", tasks: [] },
    { id: "far", home: { id: "s" }, tasks: [] },
    { id: "gone", movedTo: { id: "s" }, tasks: [] },
  ];
  const facts = whatsappBots(() => ({ bots, sections: ["Sales", "Empty"] }) as never, (_bot, thread) => thread !== "t2", () => "en");
  expect([...facts.runningTurns()]).toEqual([["a", 2], ["b", 0]]);
  expect(facts.departments().get("Sales")).toEqual(new Set(["a", "b"]));
  expect(facts.departments().get("Empty")).toEqual(new Set());
  expect(facts.words()).toEqual({ title: "WhatsApp chat", newMessage: "New message in WhatsApp" });
});
