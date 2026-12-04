import { describe, expect, it } from "vitest";

import { createLineFramer } from "./frame-reader.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("createLineFramer", () => {
  it("returns complete lines and keeps the rest for the next chunk", () => {
    const framer = createLineFramer(100);
    expect(framer.push(bytes('{"a":1}\n{"b"'))).toEqual({ frames: ['{"a":1}'] });
    expect(framer.push(bytes(":2}\r\n\n"))).toEqual({ frames: ['{"b":2}', ""] });
  });

  it("joins a character that is split between two chunks", () => {
    const framer = createLineFramer(100);
    const all = bytes('{"t":"é"}\n');
    const cut = all.indexOf(0xc3) + 1;
    expect(framer.push(all.subarray(0, cut)).frames).toEqual([]);
    expect(framer.push(all.subarray(cut))).toEqual({ frames: ['{"t":"é"}'] });
  });

  it("accepts a line at the limit and refuses one byte more", () => {
    expect(createLineFramer(10).push(bytes("0123456789\n"))).toEqual({ frames: ["0123456789"] });
    expect(createLineFramer(10).push(bytes("01234567890\n")).error).toBe("too_large");
  });

  it("refuses a line that has no end within the limit, and stops after an error", () => {
    const framer = createLineFramer(10);
    expect(framer.push(bytes("0123456789")).error).toBeUndefined();
    expect(framer.push(bytes("0")).error).toBe("too_large");
    expect(framer.push(bytes("{}\n"))).toEqual({ frames: [], error: "too_large" });
  });

  it("refuses bytes that are not UTF-8", () => {
    expect(createLineFramer(100).push(new Uint8Array([0x7b, 0xff, 0x7d, 0x0a])).error).toBe("invalid_utf8");
  });
});
