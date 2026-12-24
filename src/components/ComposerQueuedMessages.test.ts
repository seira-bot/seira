import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  QueuedComposerMessages,
  composerCanSteerQueuedMessages,
  doubleEnterSteerWindowExpiresAt,
  doubleEnterSteersQueue,
  roomSteersQueued,
} from "./ComposerQueuedMessages";
import { citationAttachment, createCitationTextSelector, serializeCitation } from "@/lib/citations";

const oneItem = [{ queueId: "q1", text: "actually stop at 10\nand use the smaller model" }];

const pepper = { name: "Pepper", working: true } as const;

describe("composerCanSteerQueuedMessages", () => {
  it("offers Steer only while this unlocked conversation is live and waiting", () => {
    expect(composerCanSteerQueuedMessages(true, false, 1)).toBe(true);
    expect(composerCanSteerQueuedMessages(true, false, 2)).toBe(true);
    expect(composerCanSteerQueuedMessages(true, false, 0)).toBe(false);
    expect(composerCanSteerQueuedMessages(false, false, 1)).toBe(false);
    expect(composerCanSteerQueuedMessages(true, true, 1)).toBe(false);
    expect(composerCanSteerQueuedMessages(true, false, 1, true)).toBe(false);
  });
});

describe("roomSteersQueued", () => {
  it("steers when the busy bot can take it or no bot is marked busy, and never falls back to a stop", () => {
    expect(roomSteersQueued(true, "head")).toBe(true);
    expect(roomSteersQueued(false, null)).toBe(true);
    expect(roomSteersQueued(false, undefined)).toBe(true);
    expect(roomSteersQueued(false, "member")).toBe(false);
  });
});

describe("a room message that cannot steer", () => {
  it("says it stays queued and offers no Stop and send", () => {
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, { ...pepper, items: oneItem, onCancel: () => {} }));
    expect(markup).toContain("Sends when Pepper is done");
    expect(markup).not.toContain("Stop and send");
  });
});

describe("the queued line", () => {
  const capacity = [{ queueId: "q1", text: "later", reason: "capacity" as const }];
  it("says a free slot elsewhere, and on Starter names the plan and the way to a bigger one", () => {
    const line = (props: object) => renderToStaticMarkup(createElement(QueuedComposerMessages, { ...pepper, items: capacity, onCancel: () => {}, ...props }));
    expect(line({})).toContain("Starts when this bot has a free thread slot.");
    const starter = line({ oneThreadPerBot: true, onSeePlans: () => {} });
    expect(starter).toContain("Starter runs one thread at a time per bot");
    expect(starter).toContain("A bigger plan runs more.");
    expect(starter).toContain("See plans");
  });
});

describe("double-Enter steer gesture", () => {
  it("opens the window only when a chip arrives on a busy steer-capable thread", () => {
    const now = 1_000_000;
    expect(doubleEnterSteerWindowExpiresAt(0, 1, true, true, now)).toBe(now + 1_500);
    expect(doubleEnterSteerWindowExpiresAt(1, 1, true, true, now)).toBeNull();
    expect(doubleEnterSteerWindowExpiresAt(2, 1, true, true, now)).toBeNull();
    expect(doubleEnterSteerWindowExpiresAt(0, 1, false, true, now)).toBeNull();
    expect(doubleEnterSteerWindowExpiresAt(0, 1, true, false, now)).toBeNull();
  });

  it("steers on the second Enter only while the composer is empty, a chip waits, and the window is open", () => {
    const now = 1_000_000;
    expect(doubleEnterSteersQueue(now + 1, now, 1, false)).toBe(true);
    expect(doubleEnterSteersQueue(now, now, 1, false)).toBe(false);
    expect(doubleEnterSteersQueue(now + 1, now, 0, false)).toBe(false);
    expect(doubleEnterSteersQueue(now + 1, now, 1, true)).toBe(false);
  });
});

describe("QueuedComposerMessages", () => {
  it("shows a queued message's words exactly as typed, with nothing hidden", () => {
    const text = '<data-context>{"cardId":"c_1"}</data-context>\nOnly show last month';
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, { ...pepper, items: [{ queueId: "q", text }], onCancel: () => undefined }));
    expect(markup).toContain("Only show last month");
    expect(markup).toContain("&lt;data-context&gt;");
  });
  it("explains a capacity wait without offering to interrupt another thread", () => {
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, {
        ...pepper,
      items: [{ queueId: "capacity", text: "Run when there is room", reason: "capacity" }],
      onCancel: () => undefined,
    }));
    expect(markup).toContain("Queued. Starts when this bot has a free thread slot.");
    expect(markup).toContain('aria-label="Delete queued message 1 of 1"');
    expect(markup).not.toContain("Add now");
  });
  it("names a queued picture instead of showing its attachment tag and path", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        ...pepper,
        items: [{ queueId: "q1", text: 'Use this mockup\n\n<attached-image path="/tmp/uploads/mockup.png" name="mockup.png" />' }],
        onSteer: () => undefined,
        onCancel: () => undefined,
      }),
    );

    expect(markup).toContain("Use this mockup [image]");
    expect(markup).not.toContain("attached-image");
    expect(markup).not.toContain("/tmp/uploads");
  });
  it("shows the full queued text in an attached, truncated row with real actions", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        ...pepper,
        items: oneItem,
        onSteer: () => undefined,
        onCancel: () => undefined,
      }),
    );

    expect(markup).toContain('aria-label="1 queued message"');
    expect(markup).toContain('aria-label="Queued messages"');
    expect(markup).toContain("actually stop at 10\nand use the smaller model");
    expect(markup).toContain("truncate");
    expect(markup).toContain('aria-label="Add now: message 1 of 1"');
    expect(markup).toContain('aria-label="Delete queued message 1 of 1"');
  });

  it("shows readable citation content instead of transport metadata", () => {
    const citation = citationAttachment(
      { ownerType: "bot", ownerId: "b1", threadId: "t1", messageId: "m1" },
      createCitationTextSelector("selected 🐭 code", 0, 16)!,
      "explain it",
    );
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, {
        ...pepper,
      items: [{ queueId: "citation", text: serializeCitation(citation) }],
      onCancel: () => undefined,
    }));
    expect(markup).toContain("selected 🐭 code");
    expect(markup).toContain("explain it");
    expect(markup).not.toContain("seira-citation-v1");
  });

  it("offers Edit on every queued row only when the composer can take the words back", () => {
    const items = [
      { queueId: "q1", text: "first" },
      { queueId: "q2", text: "second" },
    ];
    const withEdit = renderToStaticMarkup(createElement(QueuedComposerMessages, {
        ...pepper,
      items,
      onCancel: () => undefined,
      onEdit: () => undefined,
    }));
    expect(withEdit).toContain('aria-label="Edit queued message 1 of 2"');
    expect(withEdit).toContain('aria-label="Edit queued message 2 of 2"');
    const withoutEdit = renderToStaticMarkup(createElement(QueuedComposerMessages, {
        ...pepper,
      items,
      onCancel: () => undefined,
    }));
    expect(withoutEdit).not.toContain("Edit queued message");
  });

  it("shows Stop and send on the button when the engine cannot steer live", () => {
    const base = { ...pepper, items: oneItem, onSteer: () => undefined, onCancel: () => undefined } as const;
    const liveMarkup = renderToStaticMarkup(createElement(QueuedComposerMessages, base));
    expect(liveMarkup).toContain("aria-label=\"Add now: message 1 of 1\"");
    const interruptMarkup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, { ...base, steerInterrupts: true }),
    );
    expect(interruptMarkup).toContain(">Stop and send</button>");
    expect(interruptMarkup).toContain('aria-label="Stop and send"');
    expect(interruptMarkup).toContain('title="Stop the running turn and any work it handed to other bots, then send this message now"');
    expect(interruptMarkup).not.toContain("aria-label=\"Add now: message 1 of 1\"");
  });

  it("gives a room's queue one Add now, on the message at the front", () => {
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, {
      ...pepper, items: [{ queueId: "q1", text: "first" }, { queueId: "q2", text: "second" }], nextOnly: true, onSteer: () => undefined, onCancel: () => undefined,
    }));
    expect(markup.match(/>Add now</g)).toHaveLength(1);
    expect(markup).toContain('aria-label="Add now: message 1 of 2"');
    expect(markup).not.toContain("Stop the running turn");
  });

  it("shows Stop and send all when the action will stop the turn and drain the direct queue", () => {
    const markup = renderToStaticMarkup(createElement(QueuedComposerMessages, {
        ...pepper,
      items: [{ queueId: "q1", text: "first" }, { queueId: "q2", text: "second" }],
      onSteer: () => undefined,
      onCancel: () => undefined,
      steerInterrupts: true,
    }));
    expect(markup).toContain(">Stop and send all</button>");
    expect(markup).toContain('aria-label="Stop and send all"');
    expect(markup).toContain('title="Stop the running turn and any work it handed to other bots, then send all 2 queued messages now"');
  });

  it("gives every message its own Add now, and hands back which one was pressed", () => {
    const pressed: string[] = [];
    const strip = QueuedComposerMessages({
      ...pepper, items: [{ queueId: "q1", text: "first" }, { queueId: "q2", text: "second" }], onSteer: (queueId) => pressed.push(queueId), onCancel: () => undefined,
    });
    const markup = renderToStaticMarkup(strip);
    expect(markup.match(/>Add now</g)).toHaveLength(2);
    expect(markup).toContain('aria-label="Delete queued message 1 of 2"');
    expect(markup).toContain('aria-label="Delete queued message 2 of 2"');
    const press = (node: ReactNode): void => Children.forEach(node, (child) => {
      if (!isValidElement<{ onClick?: () => void; children?: ReactNode }>(child)) return;
      if (child.props.children === "Add now") child.props.onClick?.();
      else press(child.props.children);
    });
    press(strip);
    expect(pressed).toEqual(["q1", "q2"]);
  });

  it("says when the messages go, and that they are not sent yet once nothing works", () => {
    const strip = (working: boolean, reason?: "capacity") => renderToStaticMarkup(createElement(QueuedComposerMessages, {
      ...pepper, working, items: [{ ...oneItem[0]!, ...(reason ? { reason } : {}) }], onCancel: () => undefined,
    }));
    expect(strip(true)).toContain("Sends when Pepper is done");
    expect(strip(false)).toContain("Not sent yet");
    expect(strip(true, "capacity")).not.toContain("Sends when Pepper is done");
    expect(strip(true, "capacity")).toContain("Starts when this bot has a free thread slot");
  });

  it("omits Add now when this conversation cannot be interrupted", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, { ...pepper, items: oneItem, onCancel: () => undefined }),
    );

    expect(markup).not.toContain("Add now");
    expect(markup).toContain("actually stop at 10");
  });

  it("says it is adding the message and prevents a repeated interrupt", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, {
        ...pepper,
        items: oneItem,
        onSteer: () => undefined,
        steering: oneItem[0]!.queueId,
        onCancel: () => undefined,
      }),
    );

    expect(markup).toContain("Adding…");
    expect(markup).toContain("disabled");
  });

  it("renders nothing when the queue is empty", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedComposerMessages, { ...pepper, items: [], onCancel: () => undefined }),
    );
    expect(markup).toBe("");
  });
});
