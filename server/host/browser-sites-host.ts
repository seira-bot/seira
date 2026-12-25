import { importIntoSites, listSignedInSites, signOutOfSites, type ImportCookie, type SignedInSites } from "../browser-sites.ts";
import { importIntoChromeSites, listChromeSites, signOutOfChromeSites } from "../browser/chrome-sites.ts";
import { createChromeImportService, type ChromeImportService } from "../browser/chrome-import/service.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BrowserSitesRouteDeps, SitesTarget } from "../routes/browser-sites.ts";
import { createSiteCopyRoutes, type SiteCopyRouteDeps } from "../routes/site-copy.ts";

export interface BrowserSitesHostDeps {
  target: BrowserSitesRouteDeps["target"];
  /** The server runs on the owner's own computer, not on a Cloud home or in a hosted workspace. */
  local: boolean;
  owner(auth: RequestAuth): boolean;
  /** A signed-in admin session of the one person this server belongs to; false on a Cloud home and on a shared server. */
  remoteOwner(auth: RequestAuth): boolean;
  users: SiteCopyRouteDeps["users"];
  live: SiteCopyRouteDeps["live"];
  /** Every bot runs in the bot box. */
  boxed(): boolean;
  platform?: NodeJS.Platform;
  service?: ChromeImportService;
}

const write = (target: SitesTarget, cookies: ImportCookie[], beforeWrite?: () => void): Promise<SignedInSites> =>
  "visit" in target ? importIntoChromeSites(target, cookies, beforeWrite) : importIntoSites(target, cookies, { beforeWrite });

export function createBrowserSitesHost(deps: BrowserSitesHostDeps): BrowserSitesRouteDeps {
  const platform = deps.platform ?? process.platform;
  const service = deps.service ?? createChromeImportService();
  return {
    target: deps.target,
    list: (target) => ("visit" in target ? listChromeSites(target) : listSignedInSites(target)),
    signOut: (target, site) => ("visit" in target ? signOutOfChromeSites(target, site) : signOutOfSites(target, site)),
    chromeImport: {
      enabled: () => deps.local && (platform === "linux" || platform === "darwin"),
      owner: (auth) => deps.owner(auth),
      caller: (auth) => (auth.kind === "session" ? `session:${auth.session.id}` : "loopback"),
      service,
      write: (target) => (cookies) => write(target, cookies),
    },
    siteCopy: createSiteCopyRoutes({
      target: deps.target, owner: (auth) => deps.remoteOwner(auth), live: (session) => deps.live(session), users: (which) => deps.users(which), boxed: () => deps.boxed(), write,
    }),
  };
}
