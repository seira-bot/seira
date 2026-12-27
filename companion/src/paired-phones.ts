import type { DeviceRecord } from "./devices.ts";

export const PAIRED_PHONES_PATH = "/api/companion/devices";

/** What a phone may know about a paired phone. The wire contract is `PairedPhoneList` in packages/phone-protocol. */
export interface PairedPhone {
  name: string;
  pairedAt: number;
  lastSeenAt: number;
  /** The phone that asks. */
  you: boolean;
}

export interface PairedPhoneList {
  devices: PairedPhone[];
  ways: { wifi: boolean; anywhere: boolean };
}

/** Security: each field is named here, so a field added to the record later never reaches a phone by itself. A phone
 * gets no id, token hash or grant of another phone, and no address. Every phone paired with a computer acts with the
 * admin scope at the harness, so each one gets the whole list. */
export function pairedPhoneList(records: readonly DeviceRecord[], askerId: string, ways: PairedPhoneList["ways"]): PairedPhoneList {
  return {
    devices: records.map((record) => ({
      name: record.name,
      pairedAt: record.createdAt,
      lastSeenAt: record.lastSeenAt,
      you: record.id === askerId,
    })),
    ways: { wifi: ways.wifi, anywhere: ways.anywhere },
  };
}
