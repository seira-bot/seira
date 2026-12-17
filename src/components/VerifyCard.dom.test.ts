// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { t } from "@/lib/i18n";
import type { RunStep } from "@/lib/verify-steps";
import { VerifyCard } from "./VerifyCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const step = (id: string, label: string, command: string, status: RunStep["status"]): RunStep =>
  ({ id, label, command, status, dryRun: false, verified: false });
const steps = [
  step("a", "ssh", `/bin/zsh -lc "ssh -o BatchMode=yes host ls"`, "passed"),
  step("b", "ssh", `/bin/zsh -lc "ssh -o BatchMode=yes host test -d ~/canvas"`, "failed"),
  step("c", "git archive", `/bin/zsh -lc "git -C ~/work/app archive HEAD"`, "passed"),
  step("d", "pnpm export", `/bin/zsh -lc 'cd ~/work/app; pnpm run export'`, "failed"),
];

let host: HTMLDivElement;
let root: Root;
const onJump = vi.fn();
const failedButton = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;

beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  onJump.mockReset();
  await act(async () => {
    root.render(createElement(VerifyCard, { steps, canSave: false, skill: null, onJump, onSave: () => undefined }));
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("VerifyCard failed steps", () => {
  it("lists only the failed steps, by the command inside the shell wrapper, once the failed count is pressed", async () => {
    expect(host.querySelector("ol")).toBeNull();
    await act(async () => failedButton().click());
    expect(failedButton().getAttribute("aria-expanded")).toBe("true");
    const list = host.querySelector("ol")!;
    expect(list.getAttribute("aria-label")).toBe(t("chat.verify.failedSteps"));
    expect(failedButton().getAttribute("aria-controls")).toBe(list.id);
    const rows = [...list.querySelectorAll("code")].map((code) => code.textContent);
    expect(rows).toEqual(["ssh -o BatchMode=yes host test -d ~/canvas", "cd ~/work/app; pnpm run export"]);
  });

  it("jumps to the step that was picked and closes the list", async () => {
    await act(async () => failedButton().click());
    const second = host.querySelectorAll<HTMLButtonElement>("ol button")[1]!;
    expect(second.getAttribute("aria-label")).toBe(t("chat.verify.jump", { step: "pnpm export" }));
    await act(async () => second.click());
    expect(onJump).toHaveBeenCalledWith("d");
    expect(host.querySelector("ol")).toBeNull();
  });
});
