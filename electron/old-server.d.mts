export declare function isOldServerRefusal(status: number, error: unknown): boolean;
export declare function healthProblem(health: unknown): null | "tooOld" | "notSeira";
export declare const SERVER_TOO_OLD: string;
export declare const UPDATE_SERVER: string;
export declare function descriptorRefusal(auth: { kind?: string } | null, error: unknown): unknown;
