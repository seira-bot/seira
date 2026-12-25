export const BACK_WITHIN_MS: number;
export const BACK_HEADER: string;

export interface JustLeft {
  answered(origin: string, person: boolean): void;
  responded(details: { url: string; statusCode: number }): void;
  navigated(url: string): void;
  loadOptions(url: string): { extraHeaders?: string };
  cameBack(origin: string): boolean;
}

export function createJustLeft(deps: { opens(origin: string): boolean; now(): number }): JustLeft;
