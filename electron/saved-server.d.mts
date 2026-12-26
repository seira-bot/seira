export declare const SERVER_LOOK_MS: number;
export declare const TAILSCALE_LOOK_MS: number;
export declare function serverAnswers(origin: string, fetchImpl: typeof fetch, timeoutMs?: number): Promise<boolean>;
export declare function serverOpens(
  entry: { id: string; name: string; origin: string },
  deps: { fetch: typeof fetch; dialog: { showMessageBox(options: object): Promise<{ response: number }> }; forget: (id: string) => unknown; opens?: (origin: string) => boolean; timeoutMs?: number; tailnet?: () => boolean; magicDns?: () => Promise<boolean | null>; tailscaleTimeoutMs?: number; t?: (key: string, params?: Record<string, string | number>) => string },
): Promise<boolean>;
