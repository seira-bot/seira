// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../lib/i18n";
import { ChatMarkdown } from "./ChatMarkdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("inline code copy", () => {
  let host: HTMLDivElement;
  let root: Root;
  let writeText: ReturnType<typeof vi.spyOn>;

  const show = async (text: string) => {
    await act(async () => root.render(createElement(ChatMarkdown, { text })));
  };
  const chip = () => host.querySelector<HTMLElement>("code[role=button]")!;

  beforeEach(() => {
    setLocale("en");
    writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  it("copies the exact text and shows the copied state on click", async () => {
    await show("Run `pnpm  install` now.");
    await act(async () => chip().click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("pnpm  install");
    expect(chip().dataset.copyState).toBe("copied");
    expect(chip().querySelector("[role=status]")?.textContent).toBe("Copied");
  });

  it("copies on Enter and Space", async () => {
    await show("Use `abc-123`.");
    for (const key of ["Enter", " "]) {
      await act(async () => {
        chip().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
    }
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith("abc-123");
    expect(chip().tabIndex).toBe(0);
  });

  it("keeps a drag selection and does not copy", async () => {
    await show("Some text with `abc-123` inside.");
    const range = document.createRange();
    range.selectNodeContents(host);
    window.getSelection()!.addRange(range);
    await act(async () => chip().click());
    expect(writeText).not.toHaveBeenCalled();
  });

  it("leaves inline code inside a link to the link", async () => {
    await show("[`abc-123`](https://example.com/x)");
    expect(host.querySelector("code[role=button]")).toBeNull();
    expect(host.querySelector("a code")?.textContent).toBe("abc-123");
  });

  const click = async (target: Element) => {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event;
  };

  it("opens a web address written as code like any other link, in its code look", async () => {
    (window as unknown as { happyDOM: { settings: { navigation: { disableChildPageNavigation: boolean } } } }).happyDOM.settings.navigation.disableChildPageNavigation = true;
    await show("See `https://example.com/a?b=1`.");
    const link = host.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://example.com/a?b=1");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noreferrer");
    expect(link.querySelector("code")?.className).toContain("ui-code-chip");
    expect(host.querySelector("code[role=button]")).toBeNull();
    expect((await click(link.querySelector("code")!)).defaultPrevented).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("copies the address with the button after it, and does not open it", async () => {
    await show("See `https://example.com/a`.");
    const button = host.querySelector<HTMLButtonElement>("button[aria-label='Copy link']")!;
    expect(button.closest("a")).toBeNull();
    await click(button);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://example.com/a");
    expect(button.dataset.copyState).toBe("copied");
    expect(button.querySelector("[role=status]")?.textContent).toBe("Copied");
  });

  it("copies an address in a table header without sorting the table", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await show("| `https://example.com/a` | n |\n| --- | --- |\n| b | 1 |\n| a | 2 |");
    await click(host.querySelector("th button[aria-label='Copy link']")!);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://example.com/a");
    expect(host.querySelector("[aria-sort=ascending]")).toBeNull();
  });

  it.each(["curl https://example.com/a", "https://a.example https://b.example", "ftp://example.com/a", "src/a.ts"])("still copies %s on click", async (text) => {
    await show(`Use \`${text}\`.`);
    expect(host.querySelector("a")).toBeNull();
    await click(chip());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
  });

  it("keeps the target of a link whose label is another address in code", async () => {
    await show("[`https://a.example`](https://b.example/x)");
    expect(host.querySelectorAll("a")).toHaveLength(1);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("https://b.example/x");
    expect(host.querySelector("button")).toBeNull();
  });

  it("leaves an address in a code block as text", async () => {
    await show("```text\nhttps://example.com/a\n```");
    expect(host.querySelector("a")).toBeNull();
  });

  it("does not make a fenced code block an inline chip", async () => {
    await show("```text\nabc\n```");
    expect(host.querySelector("code[role=button]")).toBeNull();
  });
});
