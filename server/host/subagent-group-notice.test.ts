import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import type { Notification } from "../../shared/notification.ts";
import type { BotRecord } from "../store.ts";
import { LOCAL_APPROVER } from "../subagent-groups/store.ts";
import { createGroupNotice } from "./subagent-group-notice.ts";

function told(approvedBy: string | undefined, text = "Done.") {
  const people: Array<string | undefined> = [], routed: Notification[] = [], announced: Notification[] = [];
  const notice = createGroupNotice({ route: (notification, person) => { people.push(person); routed.push(notification); return notification; }, announce: (notification) => { announced.push(notification); } });
  const bot = { id: "bot", name: "Scout" } as BotRecord;
  notice({ deliveryId: randomUUID(), groupId: "g", chat: { botId: "bot", threadId: "chat" }, ...(approvedBy === undefined ? {} : { approvedBy }), tasks: [{ id: "a", title: "A", status: "completed" }] }, bot, text);
  return { people, routed, announced };
}

it("names the person who approved, nobody for the person at the server's own computer, and tells no one when it is not known", () => {
  expect(told("p_ada").people).toEqual(["p_ada"]);
  expect(told(LOCAL_APPROVER).people).toEqual([undefined]);
  expect(told(undefined)).toEqual({ people: [], routed: [], announced: [] });
});

it("keeps a secret of the result out of the inbox and the notification", () => {
  const secret = `sk-ant-${"a".repeat(32)}`;
  const { routed, announced } = told("p_ada", `The key is ${secret} here.`);
  expect(announced[0]!.body).toContain("The key is");
  expect(JSON.stringify([routed, announced])).not.toContain(secret);
});
