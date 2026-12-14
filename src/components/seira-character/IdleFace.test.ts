// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createBot } from "../../../brand/mascot/runtime/bot.js";
import { SeiraCharacter } from "./SeiraCharacter";

const drawFace = vi.hoisted(() => vi.fn());

vi.mock("../../../brand/mascot/runtime/face.js", async (original) => ({
  ...await original<object>(), drawFace, drawGloss: vi.fn(),
}));

vi.mock("../../../brand/mascot/runtime/assets.js", async (original) => ({
  ...await original<object>(),
  loadImage: async () => new Image(),
  alphaMask: () => ({ canvas: document.createElement("canvas"), box: [0, 0, 160, 100] }),
}));

vi.mock("./kit", () => {
  const front = { file: "body.webp", visor: "visor.webp" };
  const bases = { size: [256, 256], styles: { seira: { views: { front } } } };
  return { loadSeiraKit: async () => ({ createBot, bases, stickers: {} }) };
});

it("keeps the same idle face for Calm, Cool and Proud with reduced motion", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.documentElement.dataset.reducedMotion = "true";
  const context = {
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
    setTransform: vi.fn(), clearRect: vi.fn(), drawImage: vi.fn(), beginPath: vi.fn(),
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(), rotate: vi.fn(),
    ellipse: vi.fn(), fill: vi.fn(),
  };
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const idle = async (personality: "calm" | "cool" | "proud") => {
      drawFace.mockClear();
      const painted = new Promise<void>((resolve) => {
        drawFace.mockImplementationOnce(() => resolve());
      });
      act(() => root.render(createElement(SeiraCharacter, { key: personality, personality })));
      await act(async () => { await painted; });
      expect(host.querySelector("canvas")?.dataset.ready).toBe("true");
      return drawFace.mock.lastCall![1];
    };
    const calm = await idle("calm");
    expect(calm.lid[0]).toEqual({ in: 0, out: 0, low: 0 });
    expect(await idle("cool")).toEqual(calm);
    expect(await idle("proud")).toEqual(calm);
  } finally {
    act(() => root.unmount());
    canvas.mockRestore();
    delete document.documentElement.dataset.reducedMotion;
    vi.unstubAllGlobals();
  }
});
