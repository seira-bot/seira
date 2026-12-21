// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");

function ThreadListStub({ ownerId }: { ownerId: string }) {
  return createElement("aside", { "data-thread-list": ownerId }, ownerId);
}

function GroupStub({ groupId }: { groupId: string }) {
  return createElement("main", { "data-group-view": groupId }, groupId);
}

function ChatStub({ botId }: { botId: string }) {
  return createElement("main", { "data-chat-view": botId }, botId);
}

describe("App sibling panel keys", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterAll(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  it("gives ThreadListPane and GroupView distinct key prefixes in App.tsx", () => {
    expect(APP_SOURCE).toContain("<ThreadListPane key={`thread-list:${panelOwner.id}`} owner={panelOwner} />");
    expect(APP_SOURCE).toContain("<GroupView key={`group:${group.id}`} group={group} />");
  });

  it("keeps a single thread list mounted when switching from a room to bots and back", () => {
    const steps: Array<{ kind: "room" | "bot"; id: string }> = [
      { kind: "room", id: "room-1" },
      { kind: "bot", id: "bot-a" },
      { kind: "bot", id: "bot-b" },
      { kind: "room", id: "room-1" },
      { kind: "bot", id: "bot-a" },
    ];

    for (const step of steps) {
      flushSync(() => {
        root.render(
          createElement(
            "div",
            null,
            createElement(ThreadListStub, { key: `thread-list:${step.id}`, ownerId: step.id }),
            step.kind === "room"
              ? createElement(GroupStub, { key: `group:${step.id}`, groupId: step.id })
              : createElement(ChatStub, { botId: step.id }),
          ),
        );
      });
      const lists = [...host.querySelectorAll("[data-thread-list]")];
      expect(lists).toHaveLength(1);
      expect(lists[0]!.getAttribute("data-thread-list")).toBe(step.id);
    }
  });
});
