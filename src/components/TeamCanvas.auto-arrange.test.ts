// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: request,
    useStore: () => ({ state: original.initialState, dispatch: vi.fn() }),
  };
});
const { TeamCanvas } = await import("./TeamCanvas");

let root: Root;
let host: HTMLDivElement;

const sampleSections = [
  { key: "engineering", name: "Engineering", chiefs: [], members: [] },
  { key: "design", name: "Design", chiefs: [], members: [] },
];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  request.mockReset();
  request.mockResolvedValue({ environmentId: "test-env" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
});

describe("TeamCanvas auto arrange", () => {
  it("renders the auto-arrange button and keeps it disabled before layout loads", async () => {
    let resolveEnv!: (value: { environmentId: string }) => void;
    request.mockReturnValue(new Promise((resolve) => { resolveEnv = resolve; }));

    act(() => {
      root.render(
        createElement(TeamCanvas, {
          sections: sampleSections,
          canManage: true,
          onMove: vi.fn(),
          onInstructions: vi.fn(),
          onEditTeam: vi.fn(),
          onDeleteTeam: vi.fn(),
          isEmpty: () => true,
        }),
      );
    });

    const button = host.querySelector<HTMLButtonElement>("button[data-canvas-auto-arrange]");
    expect(button).not.toBeNull();
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute("aria-label")).toBe("Auto arrange departments");
    expect(button?.getAttribute("title")).toBe("Arrange departments in a grid");

    // Resolving environment enables the button
    await act(async () => {
      resolveEnv({ environmentId: "test-env" });
    });
    expect(button?.disabled).toBe(false);
  });

  it("does not change anything when layout is already default grid", async () => {
    await act(async () => {
      root.render(
        createElement(TeamCanvas, {
          sections: sampleSections,
          canManage: true,
          onMove: vi.fn(),
          onInstructions: vi.fn(),
          onEditTeam: vi.fn(),
          onDeleteTeam: vi.fn(),
          isEmpty: () => true,
        }),
      );
    });

    const button = host.querySelector<HTMLButtonElement>("button[data-canvas-auto-arrange]");
    expect(button?.disabled).toBe(false);

    act(() => {
      button?.click();
    });

    const statusLive = host.querySelector('[role="status"]');
    expect(statusLive?.textContent).toBe("");
    expect(host.querySelector("button[data-canvas-undo-arrange]")).toBeNull();
  });

  it("clears stored custom positions, moves departments to grid, and restores previous layout on Undo", async () => {
    localStorage.setItem("seira-team-canvas:test-env", JSON.stringify({ engineering: { x: 500, y: 500 } }));

    await act(async () => {
      root.render(
        createElement(TeamCanvas, {
          sections: sampleSections,
          canManage: true,
          onMove: vi.fn(),
          onInstructions: vi.fn(),
          onEditTeam: vi.fn(),
          onDeleteTeam: vi.fn(),
          isEmpty: () => true,
        }),
      );
    });

    const engineeringSection = host.querySelector<HTMLElement>('section[data-team-key="engineering"]');
    expect(engineeringSection).not.toBeNull();
    expect(engineeringSection?.style.left).toBe("500px");
    expect(engineeringSection?.style.top).toBe("500px");

    const arrangeButton = host.querySelector<HTMLButtonElement>("button[data-canvas-auto-arrange]");
    expect(arrangeButton?.disabled).toBe(false);

    // Click auto-arrange: resets positions and moves to grid
    act(() => {
      arrangeButton?.click();
    });

    expect(localStorage.getItem("seira-team-canvas:test-env")).toBe("{}");
    expect(engineeringSection?.style.left).toBe("40px");
    expect(engineeringSection?.style.top).toBe("40px");

    const statusLive = host.querySelector('[role="status"]');
    expect(statusLive?.textContent).toBe("Departments arranged into a grid.");

    // Undo button should appear
    const undoButton = host.querySelector<HTMLButtonElement>("button[data-canvas-undo-arrange]");
    expect(undoButton).not.toBeNull();
    expect(undoButton?.textContent).toBe("Undo");

    // Click Undo: restores the custom positions
    act(() => {
      undoButton?.click();
    });

    expect(JSON.parse(localStorage.getItem("seira-team-canvas:test-env")!)).toEqual({
      engineering: { x: 500, y: 500 },
    });
    expect(engineeringSection?.style.left).toBe("500px");
    expect(engineeringSection?.style.top).toBe("500px");
    expect(statusLive?.textContent).toBe("Department layout restored.");
    expect(host.querySelector("button[data-canvas-undo-arrange]")).toBeNull();
  });
});
