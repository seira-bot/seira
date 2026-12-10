import { describe, expect, it, vi } from "vitest";

import { WaAgentError } from "./client.ts";
import { createPersonGate } from "./person.ts";
import type { PersonEntry } from "./person.ts";
import type { WhatsAppAgentRecord } from "./store.ts";

const CONN = "c0ffee".padEnd(32, "0");
const PERSON = "user:1000001";

function setup(options: { status?: () => Promise<void>; persist?: boolean; granted?: boolean } = {}) {
  let record: WhatsAppAgentRecord = { botId: "bot-1", key: "key", connection: CONN, creatorId: PERSON, state: "connected" } as WhatsAppAgentRecord;
  const grants = new Set(options.granted === false ? [] : [`${CONN}\n${PERSON}`]);
  const saved = {
    get: () => record,
    grant: (connection: string, to: string) => void grants.add(`${connection}\n${to}`),
    granted: (connection: string | undefined, to: string | undefined) => grants.has(`${connection}\n${to}`),
    grantGone: (connection: string | undefined, to: string | undefined) => !grants.has(`${connection}\n${to}`),
  };
  const sendStatus = vi.fn(options.status ?? (async () => undefined));
  const entry: PersonEntry = {
    botId: "bot-1", connection: CONN, client: { sendStatus }, statuses: { run: (job) => job() }, person: null, confirming: false, confirmTries: 0,
  };
  const refused = vi.fn();
  const resume = vi.fn();
  const gate = createPersonGate<PersonEntry>({
    saved,
    usable: () => true,
    persist: (_botId, patch) => {
      if (options.persist === false) return false;
      record = { ...record, ...patch };
      return true;
    },
    refused,
    resume,
    log: () => undefined,
  });
  return { gate, entry, sendStatus, refused, resume };
}

describe("the person a WhatsApp connection may write to", () => {
  it("does not count a saved and granted person until WhatsApp confirms them", async () => {
    const { gate, entry, sendStatus, resume } = setup();
    expect(gate.personOf(entry)).toBeUndefined();
    expect(gate.ended(entry)).toBe(false);
    await gate.confirm(entry, "wamid.1");
    expect(sendStatus).toHaveBeenCalledWith("wamid.1", false);
    expect(gate.personOf(entry)).toBe(PERSON);
    expect(resume).toHaveBeenCalledWith(entry);
  });

  it("ends the connection when WhatsApp refuses the person, and never counts them", async () => {
    const { gate, entry, refused } = setup({ status: async () => { throw new WaAgentError("not_creator", "refused"); } });
    await gate.confirm(entry, "wamid.1");
    expect(refused).toHaveBeenCalledOnce();
    expect(gate.personOf(entry)).toBeUndefined();
  });

  it("tries again later when the confirmed person cannot be saved", async () => {
    const { gate, entry, resume } = setup({ persist: false });
    await gate.confirm(entry, "wamid.1");
    expect(gate.personOf(entry)).toBeUndefined();
    expect(resume).toHaveBeenCalledWith(entry, expect.any(Number));
    expect(entry.confirmTries).toBe(1);
  });

  it("asks nothing and ends what is owed when the grant is gone", async () => {
    const { gate, entry, sendStatus } = setup({ granted: false });
    await gate.confirm(entry, "wamid.1");
    expect(sendStatus).not.toHaveBeenCalled();
    expect(gate.ended(entry)).toBe(true);
  });
});
