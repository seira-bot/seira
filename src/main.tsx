import "./lib/legacy-storage";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  previewBrowserSignIn, rememberTeamSignIn, takeBrowserSignInFromLocation, takePairingCodeFromLocation, takeInvitedEmailFromLocation,
  type SessionState,
} from "./lib/session";
import { applyLastBrand, bootstrapBrand, productName } from "./lib/brand";
import { t } from "./lib/i18n";
import { loadPageLanguage } from "./lib/language-preference";
import { applySkinChoice, readSkinChoice } from "./lib/skins";
import { applyChatWidth, readChatWidth } from "./lib/chat-width";
import { applyFont, readFont } from "./lib/fonts";
import { applySoftwareRendering } from "./lib/software-rendering";
import { loadTheme, startTheme } from "./lib/theme/runtime";
import { settleInterfaceMode } from "./lib/new-look";
import { BrowserSignInPage } from "./pair/BrowserSignInPage";
import { PairPage, TeamLeftPage } from "./pair/PairPage";
import { TEAM_LEFT_REFUSAL } from "../shared/cloud-hints";
import { HomeScreen, SignedOutAtHome } from "./components/HomeScreen";
import { PageBoundary } from "./components/PageBoundary";
import { installCrashReports } from "./lib/crash-reports";
import { endedBeforeReload, forgetEndedSession } from "./lib/session-ended";
import { savedOwnerOf } from "./lib/saved-copy";
import { keepAppFiles } from "./lib/app-files";
import { readSessionOrCopy } from "./lib/open-without-server";
import { endSavedCopies, openSavedCopies, savedCopyKept, showSavedCopy } from "./lib/saved-copy-page";
import { watchStartingWorkspace } from "./lib/workspace-starting";
import { WorkspaceStarting } from "./components/WorkspaceStarting";
import "./styles.css";

installCrashReports();
watchStartingWorkspace();

// Before first paint; settleInterfaceMode must run before applySkin writes seira-skin.
settleInterfaceMode();
applySkinChoice(readSkinChoice());
applyFont(readFont());
applySoftwareRendering();
applyChatWidth(readChatWidth());
startTheme();
const pageLanguage = loadPageLanguage();

// The app is its own chunk, so these pages don't parse it. Everywhere else its fetch starts now, alongside the session
// read, instead of after it. A failed fetch renders as a throw, so PageBoundary offers a reload.
const PAGES_WITHOUT_THE_APP = new Set(["/home", "/pair", "/desktop-viewer"]);
const loadApp = () => import("./App").catch((error: unknown) => ({ default: (): never => { throw error; } }));
const appPage = PAGES_WITHOUT_THE_APP.has(location.pathname) ? null : loadApp();

/** A team's name as its server describes itself to anyone (the descriptor's label), null when it can't say. */
const teamName = () => fetch("/.well-known/seira/environment").then((res) => res.json() as Promise<{ label?: unknown; capabilities?: { cloudTeam?: unknown } }>)
  .then((descriptor) => (descriptor.capabilities?.cloudTeam === true && typeof descriptor.label === "string" ? descriptor.label : null), () => null);

/** Before the app renders: a restored backup replaces the drafts of the workspace that is open. Its module loads with the
 * app's chunk, so a failed load is that chunk's to report. */
const openDrafts = async (environmentId: string | undefined) => {
  if (environmentId) await import("./lib/drafts").then((drafts) => drafts.openDraftWorkspace(environmentId), () => {});
};

/** The server said that this page is signed in, at the start or after the saved copy was shown without it. */
function signedIn(session: SessionState): void {
  forgetEndedSession();
  if (session.kind !== "session") return;
  rememberTeamSignIn(session.teamSignIn);
  void keepAppFiles(savedCopyKept);
}

const onCloudHome = () => fetch("/.well-known/seira/environment").then((res) => res.json() as Promise<{ capabilities?: { cloudHome?: unknown } }>)
  .then((descriptor) => descriptor.capabilities?.cloudHome === true, () => true);

let brandKnown: Promise<unknown>;

async function chooseRoot(): Promise<React.ReactNode> {
  const home = window.ogb?.home;
  if (location.pathname === "/home" && home) return <HomeScreen bridge={home} manage={window.ogb?.cloudPlan?.manage} />;
  if (location.pathname === "/pair") {
    const signIn = takeBrowserSignInFromLocation();
    if (signIn) {
      const preview = await previewBrowserSignIn(signIn);
      await pageLanguage;
      return preview ? <BrowserSignInPage credential={signIn} owner={preview.owner} team={preview.team} selfHosted={preview.selfHosted} /> : <PairPage initialCode={null} reason={t(await onCloudHome() ? "pair.browser.signInFailed" : "pair.browser.linkEnded")} />;
    }
    return <PairPage initialCode={takePairingCodeFromLocation()} initialEmail={takeInvitedEmailFromLocation()} />;
  }
  await openSavedCopies();
  const { session, withoutServer } = await readSessionOrCopy(signedIn);
  if (withoutServer) {
    // This page shows before its server has answered, so it does not wait for the brand either.
    applyLastBrand();
    brandKnown = Promise.resolve();
    const [{ default: App }] = await Promise.all([appPage ?? loadApp(), openDrafts(withoutServer.environmentId)]);
    void loadTheme();
    return <App />;
  }
  if (session.kind === "unauthenticated") {
    await Promise.all([pageLanguage, endSavedCopies()]);
    if (session.error === TEAM_LEFT_REFUSAL) return <TeamLeftPage team={await teamName()} />;
    const pair = <PairPage initialCode={null} reason={endedBeforeReload() ? t("pair.sessionEnded") : session.error} />;
    return home ? <SignedOutAtHome bridge={home} fallback={pair} /> : pair;
  }
  signedIn(session);
  if (session.kind === "loopback" && session.trust === "service") {
    await pageLanguage;
    return <PairPage initialCode={null} reason={t("pair.serviceTrust")} />;
  }
  if (location.pathname === "/desktop-viewer") {
    const { DesktopViewer } = await import("./components/DesktopViewer");
    return <DesktopViewer />;
  }
  const [{ default: App }] = await Promise.all([appPage ?? loadApp(), showSavedCopy(savedOwnerOf(session)), openDrafts("environmentId" in session ? session.environmentId : undefined)]);
  void loadTheme();
  return <App />;
}

// The window is named before the brand file is asked for: the answer only ever renames it.
document.title = productName();
brandKnown = bootstrapBrand();
void Promise.all([chooseRoot().then((root) => brandKnown.then(() => root)), pageLanguage]).then(([root]) => {
  createRoot(document.getElementById("root")!).render(<StrictMode><PageBoundary>{root}</PageBoundary><WorkspaceStarting /></StrictMode>);
});
