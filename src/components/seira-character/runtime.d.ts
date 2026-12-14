declare module "*/mascot/runtime/bot.js" {
  export interface SeiraBotOptions {
    bases: object;
    stickers: object;
    /** `true` stops the runtime clock: the caller moves time with `tick`. */
    manual?: boolean;
    /** `true` gives a still pose. Without it, the runtime reads `prefers-reduced-motion`. */
    reduced?: boolean;
    /** Keep the eyelids of the selected expression when the movement style changes. */
    preserveFace?: boolean;
    seed?: number;
  }

  interface CharacterConfig {
    name?: string;
    hairColor?: string | null;
    style?: string;
    accessories?: readonly string[];
    personality?: import("../../../shared/bot-avatar").MascotPersonality;
  }

  export interface SeiraBot {
    readonly canvas: HTMLCanvasElement;
    setConfig(partial: CharacterConfig): Promise<void>;
    express(id: string, options?: { ms?: number }): void;
    play(id: string): Promise<void>;
    setState(id: string): void;
    tick(ms?: number): void;
    destroy(): void;
  }

  export function createBot(
    el: HTMLElement,
    config?: CharacterConfig,
    options?: SeiraBotOptions,
  ): Promise<SeiraBot>;
}

declare module "*/mascot/runtime/catalog.js" {
  export const PERSONALITY: Record<import("../../../shared/bot-avatar").MascotPersonality, {
    blink: [number, number]; glance: number; speed: number; avoid?: boolean;
  }>;
  export const STATES: Record<string, object>;
  export const FACES: Record<string, object>;
  export const ACTIONS: Record<string, { ms: number }>;
}
