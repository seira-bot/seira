export declare const INSTALL_CLAIM_REDEEM: string;
export declare const CLAIM_TOKEN: RegExp;
export declare function installClaimMessage(error: unknown): string;
export declare function endInstallClaimSession(options: { origin: string; accessToken: string; fetchImpl?: typeof fetch; timeoutSignal?: (milliseconds: number) => AbortSignal }): Promise<boolean>;
export declare function redeemInstallClaim(options: {
  origin: string;
  token: string;
  identity: { deviceName: string; platform: string; appVersion?: string };
  fetchImpl?: typeof fetch;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
}): Promise<{ accessToken: string; account: { id: string; email: string }; eventKey: string }>;
