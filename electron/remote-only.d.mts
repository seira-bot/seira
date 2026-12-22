type State = { environments: any[]; activeId: string };
/** True when a server saved by hand exists to open instead of This computer. */
export declare function remoteOnlyAvailable(state: State): boolean;
/** True while This computer is left out of the places a window lists. */
export declare function remoteOnlyApplies(on: boolean, state: State): boolean;
/** The mode as the rest of the window asks it: whether it applies now, and whether it leaves out the place at an origin. */
export declare function createRemoteOnly(deps: { on(): boolean; state(): State; localOrigin(): string }): { applies(): boolean; hides(origin: string): boolean };
/** The state with a saved server active in place of This computer, or the same state when nothing changes. */
export declare function withRemoteOnlyActive<S extends State>(state: S, on: boolean): S;
type Server = { name: string; origin: string };
/** Asks what to do about a saved server that didn't load: try again, show This computer, or stay. */
export declare function createUnreachableServer(deps: {
  showMessageBox(options: object): Promise<{ response: number }>;
  showPage(server: Server): unknown;
  retry(server: Server): unknown;
  showComputer(): unknown;
  t(key: string, params?: Record<string, string | number>): string;
}): (server: Server, reason: string) => Promise<void>;
