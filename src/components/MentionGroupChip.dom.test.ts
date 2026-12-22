// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { MentionGroupChipBadge } from "./MentionGroupChip";

describe("MentionGroupChipBadge", () => {
  it("shows the member count and reveals who it reaches on hover, focus, and closes on Escape", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(MentionGroupChipBadge, {
        chip: { tag: "@Sales", label: "Sales", count: 2, members: ["Atlas", "Beacon"] },
      }));
    });
    try {
      const chip = container.querySelector<HTMLElement>('[data-mention-group-chip="Sales"]')!;
      expect(chip.textContent).toContain("@Sales");
      expect(chip.textContent).toContain("2");
      expect(container.querySelector('[role="tooltip"]')).toBeNull();

      await act(async () => { chip.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
      expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("Atlas, Beacon");

      await act(async () => { chip.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
      expect(container.querySelector('[role="tooltip"]')).toBeNull();

      await act(async () => { chip.focus(); });
      expect(container.querySelector('[role="tooltip"]')?.textContent).toBe("Atlas, Beacon");

      await act(async () => { chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(container.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
