// The narrow bridge the Electron preload exposes. Absent in the browser.

declare global {
  type CompanyBackupEntry = Omit<import("../../electron/company-backups.mjs").CompanyBackupMetadata, "status"> & { status: "creating" | "uploading" | "completing" | "ready" | "cleanup" };
  interface CompanyBackupScheduleState {
    enabled: boolean;
    status: "off" | "waiting" | "running" | "paused" | "error";
    nextBackupAt?: number;
    lastAttemptAt?: number;
    lastBackupAt?: number;
    message?: string;
  }
  interface CompanyBackupState {
    busy: boolean;
    pendingRestore?: boolean;
    kind?: "backup" | "restore";
    progress?: import("../../electron/company-backups.mjs").CompanyBackupProgress;
    message?: string;
    lastBackupAt?: number;
    schedule?: CompanyBackupScheduleState;
  }
/** The package.json version, inlined by Vite's define at build time. */
const __APP_VERSION__: string;

  type DesktopSharedFolder = import("../../electron/computer-sharing.mjs").SharedFolder;
  type DesktopComputerSharing = import("../../electron/computer-sharing.mjs").SharingState;
  type DesktopLendingActivity = import("../../electron/computer-sharing.mjs").LendingActivityEntry;

  type DesktopCapabilities = {
    host: {
      platform: "darwin" | "linux" | "win32" | "other";
      /** The user's home folder, for showing paths as ~/… */
      homeDir?: string;
      label: string;
      session: "x11" | "wayland" | "headless" | "unknown";
      packaged: boolean;
    };
    windowChrome: "mac-inset" | "win-caption" | "native";
    /** The page draws the window's frame: false once the person turned it off. Absent on an older app, whose window
     * draws it. */
    windowFrame?: boolean;
    screenPreview: {
      available: boolean;
      interaction: "direct" | "portal-picker" | "none";
      reasonCode?: string;
    };
    dictation: {
      available: boolean;
      engine: "apple-speech" | "fish-audio" | "none";
      onDevice: boolean;
      reasonCode?: string;
    };
    localComputer: {
      available: boolean;
      support: "supported" | "limited" | "unsupported";
      enabled: boolean;
      status: "disabled" | "checking" | "starting" | "ready" | "error" | "stopped" | "unavailable";
      reasonCode?: string;
      message?: string;
      driverPath?: string;
      driverVersion?: string;
      driverSource?: "bundled" | "environment" | "user-local" | "path" | "system-package";
      session?: "x11" | "wayland" | "headless" | "unknown";
      compositor?: "gnome-mutter" | "hyprland";
    };
  };

  interface DesktopWorkspaceBounds {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  interface BrowserSurfaceState {
    botId: string;
    open: boolean;
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward?: boolean;
    visible: boolean;
    partition?: string | null;
    profile?: string | null;
    mode?: "compact" | "expanded" | null;
    code?: "renderer-gone" | "profile-deleted" | "evicted";
  }

  interface DesktopWorkspaceState {
    contextId: string;
    open: boolean;
    status: "opening" | "ready" | "error" | "closed";
    interactive: boolean;
    code?: "load-failed" | "renderer-gone";
  }

  /** Whether the desktop is holding this computer awake for routines. */
  interface DesktopRoutineWake {
    /** the toggle */
    keepAwake: boolean;
    /** a power assertion is held right now */
    hold: boolean;
    /** "due" | "running" while held; "off" | "battery" | "idle" | "stopped" otherwise */
    reason: string;
    /** the due routine's time, when the hold is for a due routine */
    at: number | null;
    /** the routine the hold is for, when known */
    routineId: string | null;
    onBattery: boolean;
  }
  /** Use this computer as an always-on home, as main reads it now. `available`: a packaged app, where Open at login works.
   * `awake`: held awake on power, let sleep on battery, or off. `updates`: how an update arrives with nobody at the computer. */
  interface AlwaysOnHomeState {
    available: boolean;
    on: boolean;
    platform: string;
    openAtLogin: boolean;
    /** Open at login can be turned on only in the Startup apps list of Windows Settings. */
    startupApps: boolean;
    awake: "holding" | "battery" | "off";
    updates: "by-itself" | "restart" | "package" | "none";
  }
  interface DesktopRemoteClientState {
    active: boolean;
    endpoint?: string;
    serverName?: string;
    deviceId?: string;
  }

  interface Window {
    ogb?: {
      platform: NodeJS.Platform;
      softwareRendering?: boolean;
      /** This app's own version, and whether this page is this app's own: false on a server added in the Server menu,
       * whose page carries that server's version. Absent in desktop builds before it. */
      app?: { version: string; ownPage: boolean };
      /** Whether this page's server was connected by hand, so its app files may be kept on this device, and whether they now are,
       * with a saved copy. Absent in desktop builds before it. */
      appFiles?: { allowed(): Promise<boolean>; ready(ready: boolean): Promise<void>; answered?(person: boolean): Promise<void>; cameBack?(): Promise<boolean> };
      organization?: import("../../electron/managed-desktop.mjs").ManagedDesktopBridge;
      cloudAccount?: import("../../electron/cloud-account.mjs").CloudAccountBridge;
      accounts?: import("../../electron/cloud-account.mjs").AccountsBridge;
      accountSheet?: import("../../electron/cloud-account.mjs").AccountSheetBridge;
      /** Either page in this app: the one-time move's line (on its way, what arrived, coming home). */
      cloudSendPage?: import("../../electron/cloud-send.mjs").CloudSendPageBridge;
      /** This computer's page only: bots in two places, and the one tap that brings them together on one (electron/two-places.mjs). */
      twoPlaces?: {
        state(): Promise<{ suggest: import("../lib/two-places").TwoPlacesSuggestion | null }>;
        accept(key: string): Promise<{ suggest: import("../lib/two-places").TwoPlacesSuggestion | null }>;
        dismiss(key: string): Promise<{ suggest: import("../lib/two-places").TwoPlacesSuggestion | null }>;
        onChanged(callback: () => void): () => void;
      };
      /** This computer's page and My Cloud's own page: the other one's bots in this sidebar (electron/places-together.mjs). */
      placesTogether?: import("../../electron/places-together.mjs").PlacesTogetherBridge;
      /** Settings on the person's own Cloud: the plan, read only. */
      cloudPlan?: import("../../electron/cloud-account.mjs").CloudPlanBridge;
      /** This computer's page, and My Cloud's own page once it is the person's home: the window onto My Cloud. */
      home?: import("../../electron/home-window.mjs").HomeBridge;
      desktopNotices?: import("../../electron/desktop-prefs.mjs").DesktopNoticesBridge;
      desktopNotifications?: import("../../electron/desktop-notifications.mjs").DesktopNotificationsBridge;
      /** Desktop app only: the feed Glance shows, and the answers the person gives there. Resolve true only when an answer was sent.
       * `state`, `set` and `onChange`: whether Glance is on, this desktop's choice (Settings → Appearance, the View menu, the
       * tray); `set` from a server's page needs the person's click. Absent on an older app. */
      glance?: {
        feed(feed: import("../../shared/glance").GlanceFeed): void;
        onAct(handler: (act: import("../../shared/glance").GlanceAct) => Promise<boolean>): () => void;
        state?(): Promise<{ on: boolean }>;
        set?(on: boolean): Promise<{ on: boolean }>;
        onChange?(cb: (state: { on: boolean }) => void): () => void;
      };
      /** Desktop app only: the strip of pinned bots above other apps, this desktop's choice. `set` from a server's page works
       * only just after a click or key press on it. Absent on an older app. */
      deskStrip?: {
        feed(feed: import("../../shared/desk-strip").DeskStripFeed): void;
        state(): Promise<import("../../shared/desk-strip").DeskStripState>;
        set(on: boolean): Promise<import("../../shared/desk-strip").DeskStripState>;
        onChange(cb: (state: import("../../shared/desk-strip").DeskStripState) => void): () => void;
      };
      /** This computer's own page only: the account's full name, for a first run's profile (system-name.mjs). */
      desktopProfile?: { systemName(): Promise<string | null> };
      desktopAnalytics?: import("../../electron/desktop-prefs.mjs").DesktopAnalyticsBridge;
      /** This computer's own page only, and only in a build that has a crash report service. The main process checks the switch, filters and sends. */
      crashReports?: {
        available: boolean;
        enabled(): boolean;
        set(on: boolean): Promise<unknown>;
        report(report: { kind: "renderer-error" | "renderer-rejection" | "page-boundary"; errorName: string; message: string; stack: string; page: string; debugIds?: Record<string, string> }): void;
        page(name: "chat" | "settings" | "onboarding" | "rail" | "other"): void;
        /** Missing in a desktop app older than this page. */
        code?(code: string): void;
      };
      desktopLanguage?: import("../../electron/desktop-prefs.mjs").DesktopLanguageBridge;
      /** This computer's page and My Cloud's own page: the one-time "Get Seira updates?" answer. */
      updatesConsent?: import("../../electron/updates-consent.mjs").UpdatesConsentBridge;
      companyBackups?: {
        state(): Promise<CompanyBackupState>;
        list(): Promise<{ backups: CompanyBackupEntry[]; usedBytes: number; limits: { ownerQuotaBytes: number; retainedSnapshots: number } }>;
        create(input: { clientState: import("../../shared/workspace-backup").WorkspaceBackupClientState }): Promise<CompanyBackupEntry>;
        configureSchedule?(input: { enabled: false } | { enabled: true; confirmation: "BACK UP THIS WORKSPACE DAILY" }): Promise<CompanyBackupState>;
        prepareRestore(input: { id: string; password?: string }): Promise<{ id: string; summary: import("../../shared/workspace-backup").WorkspaceBackupSummary }>;
        restore(input: { id: string; confirmation: "REPLACE" }): Promise<{ restoreId: string }>;
        delete(input: { id: string; confirmation: "DELETE" }): Promise<unknown>;
        cancel(): Promise<void>;
        onState(callback: (state: CompanyBackupState) => void): () => void;
      };
      /** The window's own rail of places: its page at /rail (a sheet of its own covers the window while open; the skin of
       * the page beside it comes from main), and the button on the page beside it that hides and shows it. */
      rail?: import("../../electron/chrome-rail.mjs").ChromeRailBridge;
      workspaces?: {
        /** `color`: a saved server's colour name (its owner chose it while setting the Cloud up); `home`: this window's
         * home is this Cloud, so there is nothing to switch to; `localPath`: a local workspace's folder, absent for This
         * computer's own; `profile`: this computer's page is a profile of its own (This Mac), by its id, and
         * `profileName` its own name when it has one (a workspace added from ＋); `bringBack`: this computer's bots moved to
         * a server of the person's own, so opening This computer asks to bring them back. */
        state: () => Promise<{ local: boolean; name: string; origin?: string; color?: string; home?: boolean; role?: string; localPath?: string; profile?: string; profileName?: string; bringBack?: boolean }>;
        /** The native server menu; resolves when it closes. `from: "howto"`: the Show me how tip opened it. */
        menu: (options?: { from?: "howto" }) => Promise<void>;
        /** One plain line for the next page: a team this person is no longer in (served once), or, while it runs, that the
         * clean workspace or a profile (`profile`) of this computer's own isn't where the Cloud's bots are. */
        line?: () => Promise<{ kind: "left"; name: string } | { kind: "clean"; saved?: boolean } | { kind: "profile"; name?: string } | null>;
        /** The rail's circles, for this app's page and a hosted Cloud's only (empty elsewhere, and with fewer than two
         * places). Absent on an older app. */
        places?: () => Promise<import("../../electron/cloud-rail.mjs").RailState>;
        /** Opens a circle main listed, by its id, through main's own switch: only from the person's click. */
        /** Nothing for a place of the account in use; for another account's, how its switch went. */
        open?: (id: string) => Promise<import("../../electron/cloud-account.mjs").RailOpenResult | undefined>;
        /** ＋'s fixed choices: buy a Cloud (this computer's own sheet), connect to a server (`link`: the sheet's link or
         * address, `code` the pairing code typed apart; without `link`, the clipboard's), or type its address. With `code`
         * (even empty) it resolves with the outcome; without, false when the person cancels Connect. */
        add?: (choice: "cloud" | "link" | "address", link?: string, code?: string) => Promise<import("../../electron/server-probe.mjs").ConnectOutcome | boolean | void>;
        /** Finds the Seira server at what the Connect sheet holds, without connecting. Absent on an older app. */
        probe?: (address: string, code?: string) => Promise<import("../../electron/server-probe.mjs").ServerProbe>;
        /** The colour of the place this page is (This computer's too), and whether it can be changed here. Absent on an
         * older app. */
        look?: () => Promise<import("../../electron/place-look.mjs").PlaceLook | null>;
        /** That place's colour, from the person's click: one of the six swatches, or null for none. */
        color?: (swatch: import("../../electron/cloud-list.mjs").CloudSwatch | null) => Promise<{ outcome: import("../../electron/place-look.mjs").PlaceColorOutcome; look: import("../../electron/place-look.mjs").PlaceLook | null }>;
        /** The colour of a place the window's rail lists, by its circle's id, from the person's click on the rail's own
         * page (refused on any other page). */
        recolor?: (id: string, swatch: import("../../electron/cloud-list.mjs").CloudSwatch | null) => Promise<{ outcome: import("../../electron/place-look.mjs").PlaceColorOutcome; look: import("../../electron/place-look.mjs").PlaceLook | null }>;
        /** Remove from list: a Cloud the window's rail lists as `removable`, by its circle's id, once the person said yes on
         * the rail's own page (refused on any other page). Absent on an older app. */
        remove?: (id: string) => Promise<{ outcome: import("../../electron/cloud-account.mjs").CloudRemoveOutcome }>;
        /** A new name for a server saved by hand, which the rail lists with `forget`, by its circle's id, from the person's
         * click on the rail's own page (refused on any other page). Absent on an older app. */
        rename?: (id: string, name: string) => Promise<{ outcome: "saved" | "name" | "taken" | "gone" | "failed" | "unsupported" }>;
        /** The order of the places the window's rail lists, by their circles' ids (all of them), or null to bring back the
         * default order, from the person's click or drag on the rail's own page (refused on any other page). Absent on an older app. */
        arrange?: (ids: string[] | null) => Promise<{ outcome: "saved" | "failed" | "unsupported" }>;
        /** The icon of a place the window's rail lists, or null for its letters, from the person's click on the rail's own
         * page (refused on any other page). Absent on an older app. */
        icon?: (id: string, key: import("../../electron/rail-arrange.mjs").PlaceIcon | null) => Promise<{ outcome: "saved" | "failed" | "unsupported" }>;
        /** Make a server of the person's own, which the rail lists with `makeHome`, their bots' home: the move starts. */
        makeHome?: (id: string) => Promise<{ started: true }>;
        /** Opens the app's own window that copies signed-in sites from this computer to a server the rail lists with
         * `copySites`. Only this app's own pages have it, and only the rail's may use it. Absent on an older app. */
        copySites?: (id: string) => Promise<true>;
        /** The ids of the servers main offers Make … my home for now (none once a move is done). Absent on an older app. */
        homeOffers?: () => Promise<string[]>;
        /** Main's word that the places or the sign-in changed: read them again. */
        onChanged?: (callback: () => void) => () => void;
        /** A workspace of this computer's own (main refuses any page but the rail's and this computer's own): a new one,
         * which main opens next; a name or colour for one the rail lists; its removal, once the person said yes. Absent on
         * an older app. */
        local?: {
          create(name: string, color: import("../../electron/cloud-list.mjs").CloudSwatch | null): Promise<{ outcome: "made"; id: string } | { outcome: "name" | "taken" | "full" | "unavailable" | "failed" }>;
          edit(id: string, changes: { name: string } | { color: import("../../electron/cloud-list.mjs").CloudSwatch | null }): Promise<{ outcome: "saved" | "name" | "taken" | "full" | "gone" }>;
          remove(id: string): Promise<{ outcome: "removed" | "gone" | "failed" }>;
        };
        /** The Server menu's New workspace on this computer: this computer's own page asks its name. */
        onNewLocal?: (callback: () => void) => () => void;
        /** The Server menu's Connect to a server…: this computer's own page opens the Connect sheet. */
        onConnectServer?: (callback: () => void) => () => void;
      };
      /** Buying another Cloud from the rail's ＋, on this app's page or a hosted Cloud's; absent on an older app. */
      cloudAdd?: {
        state(): Promise<import("../../electron/cloud-rail.mjs").AddCloudView>;
        /** Opens that plan's checkout in the browser, for a Cloud of this name and swatch; only from the person's click. */
        /** `source`: where the checkout started, one of the app's checkout sources (main ignores any other). */
        start(tier: string, name: string, color: import("../../electron/cloud-list.mjs").CloudSwatch | null, source?: string): Promise<{ outcome: "opened" | "unsupported" | "failed" } | { outcome: "blocked"; blocked: import("../../electron/cloud-account.mjs").CloudAddBlock }>;
        reopen(): Promise<boolean>;
        copyLink(): Promise<boolean>;
        /** Opens the Cloud just bought, once it is ready. */
        open(): Promise<void>;
        interest(): Promise<void>;
        /** The sheet is open on this page (main then says "ready" here, not with a notification). */
        sheet(open: boolean): Promise<void>;
        /** A new organization on the Team plan this account pays for, of this name and swatch: no checkout; only from the person's click. */
        organization?(name: string, color: import("../../electron/cloud-list.mjs").CloudSwatch | null): Promise<{ outcome: "added" | "taken" | "unsupported" | "failed" }
          | { outcome: "blocked"; blocked: import("../../electron/cloud-list.mjs").OrganizationBlock }>;
      };
      /** Saved servers and the active one (desktop Server menu). Present on
       * the local server's UI; a remote server's page sees a reduced bridge. */
      environments?: {
        state: () => Promise<{
          localOrigin: string;
          remote: boolean;
          /** Named local environments exist only in a packaged build. */
          packaged: boolean;
          activeId: string;
          environments: Array<{
            id: string;
            kind?: "local" | "remote";
            name: string;
            origin?: string;
            dataDir?: string;
            missing?: boolean;
            /** One of the six Cloud colours (environments.cjs ENTRY_COLORS). */
            color?: string;
            /** The person's own My Cloud. */
            home?: boolean;
            /** Another Cloud of the person's own, as the verified session lists it. */
            cloud?: { id: string; role: string };
          }>;
        }>;
        /** A new name for a server saved by hand, on this computer's own page. Absent on an older app. */
        rename?: (id: string, name: string) => Promise<{ outcome: "saved" | "name" | "taken" | "gone" | "failed" }>;
        /** Local targets answer {ok, error?} (error strings are an open set); remote ones answer nothing. */
        switch: (id: string) => Promise<{ ok: boolean; error?: string } | void>;
        addFromLink: (link: string, name?: string) => Promise<boolean | void>;
        /** Register a named local environment; an omitted dataDir lands beside the app's own. */
        create: (name: string, dataDir?: string) => Promise<{ ok: boolean; error?: string; state: unknown }>;
        /** Native folder chooser for the create form; { ok: false } on cancel. */
        pickDir: () => Promise<{ ok: boolean; path?: string }>;
        /** {ok:false} when main refused (active local, failed folder delete); a
         * cancelled remote confirm and remote success answer nothing. */
        forget: (id: string, purge?: boolean) => Promise<{ ok: boolean; error?: string } | void>;
        /** `panel` "copy": that server's Copy this computer here panel; otherwise its Computer access. */
        onOpenSettings?: (callback: (computerId?: string | null) => void) => () => void;
        /** The local workspace whose server is starting, null once that is over. A null name is This computer. Absent on an older app. */
        onStarting?: (callback: (place: { name: string | null } | null) => void) => () => void;
        /** How each server saved by hand is doing (checks start on the first ask). Absent on an older app. */
        status?: () => Promise<import("../../electron/server-status.mjs").ServerStatus[]>;
        /** Look again now: one server (Try now, after Pair again), or every one with a passing problem. */
        retry?: (id?: string) => Promise<void>;
        /** Main's word that a server's status changed: read status() again. */
        onStatus?: (callback: () => void) => () => void;
      };
      /** Local main-window only. Hosted renderers cannot grant themselves access. */
      computerSharing?: {
        state(id: string): Promise<DesktopComputerSharing>;
        chooseFolder(): Promise<DesktopSharedFolder | null>;
        save(id: string, grant: Pick<DesktopComputerSharing, "folders" | "terminal" | "computer">): Promise<DesktopComputerSharing | null>;
        revoke(id: string): Promise<DesktopComputerSharing>;
        /** This computer's own record of what that server's bots did here, newest first. */
        activity(id: string): Promise<DesktopLendingActivity[]>;
        /** Each saved server of the person's own (this desktop is its admin) and how lending to it is. */
        servers?(): Promise<Array<{ id: string; enabled: boolean; connected: boolean; paused: boolean }>>;
        /** Asks in main's own popup, then lends that server of the person's own the apps on the screen; null on Not now. */
        allow?(id: string): Promise<DesktopComputerSharing | null>;
        /** Every Cloud and server of the person's own stops using this computer until resume(), as the icon's menu does. */
        pause?(): Promise<void>;
        resume?(): Promise<void>;
      };
      confirm(message: string): Promise<boolean>;
      getCapabilities(): Promise<DesktopCapabilities>;
      onCapabilitiesChanged(cb: (capabilities: DesktopCapabilities) => void): () => void;
      remoteClient?: {
        active: boolean;
        state(): Promise<DesktopRemoteClientState>;
        pair(endpoint: string, code: string): Promise<DesktopRemoteClientState>;
        disconnect(): Promise<DesktopRemoteClientState>;
      };
      /** Keep this computer awake for scheduled routines; absent on remote
       * server pages and in older desktop builds. */
      routines?: {
        wakeState(): Promise<DesktopRoutineWake>;
        keepAwake(enabled: boolean): Promise<DesktopRoutineWake>;
      };
      companionAccount?: {
        state(): Promise<CompanionAccountState>;
        requestCode(email: string): Promise<CompanionAccountState>;
        verifyCode(email: string, code: string): Promise<CompanionAccountState>;
        retry(): Promise<CompanionAccountState>;
        /** Create or repair this computer's HTTPS address because a person
         * is pairing now. Absent in older desktop builds. */
        prepare?(): Promise<CompanionAccountState>;
        signOut(): Promise<CompanionAccountState>;
      };
      /** Local-shell-only bridge for trusted approval-mode transitions. It is
       * absent on remote server pages and in older desktop builds. */
      approvals?: {
        setMode(
          botId: string,
          mode: import("../../shared/approval-mode").ApprovalMode,
          options?: { acknowledgeLocalAuto?: boolean; threadId?: string; threadOnly?: boolean; allThreads?: boolean;
            refreshPermissions?: boolean;
            modelSelection?: import("../state/store").ModelSelection; updateBotDefault?: boolean },
        ): Promise<import("../state/store").Bot>;
      };
      localControl: {
        status(): Promise<LinuxLocalControlStatus>;
        enable(): Promise<LinuxLocalControlStatus>;
        disable(): Promise<LinuxLocalControlStatus>;
        retry(): Promise<LinuxLocalControlStatus>;
      };
      /** Arms one user-initiated display capture request from this frame. */
      beginScreenPreviewIntent(): boolean;
      screenFrame(): Promise<string | null>;
      androidDevice?: {
        status(): Promise<AndroidDeviceStatus>;
        frame(serial: string): Promise<{ serial: string; dataUrl: string }>;
        input(serial: string, payload: AndroidDeviceInput): Promise<void>;
      };
      /** Start native dictation. Call mode supplies endpointMs so silence
       * finalizes a turn; composer dictation omits it and remains manual. */
      speechStart(options?: { endpointMs?: number; locale?: string }): Promise<void>;
      speechStop(): Promise<void>;
      /** Finish capture and emit the recognizer's final transcript. */
      speechFinish?(): Promise<void>;
      /** This computer's page only: Settings → General's talk shortcut. */
      talkShortcut?: import("../../electron/talk-shortcut.mjs").TalkShortcutBridge;
      /** A call holds the microphone, so the talk shortcut waits. */
      callActive?(active: boolean): Promise<void>;
      onSpeechTranscript(
        cb: (line: { partial?: boolean; text?: string; error?: string }) => void,
      ): () => void;
      onSpeechEnd(cb: (info: { code: number | null; reason?: string; message?: string }) => void): () => void;
      /** Absolute path of a dropped File ("" when the drag carried no
       * file on disk). Absent in older builds of the shell. */
      getPathForFile?(file: File): string;
      /** {mic} TCC status: granted|denied|not-determined|unknown. Screen
       * status is deliberately absent — macOS 15+ caches it per-process,
       * so it lies for the whole session after a grant. `pageMic`: whether
       * this app lets the asking page use the microphone (this computer's
       * page always; a server's page only on the person's own Cloud).
       * Absent in older builds of the shell. */
      permStatus(): Promise<{ mic: string; pageMic?: "allowed" | "refused" }>;
      /** Triggers the macOS microphone prompt; resolves true when granted. */
      permRequestMic(): Promise<boolean>;
      /** Opens System Settings on a privacy pane: mic|screen|speech|accessibility. */
      permOpenSettings(pane: "mic" | "screen" | "speech" | "accessibility"): Promise<void>;
      /** Relaunch the local desktop app through its normal shutdown cleanup. */
      relaunch?(): Promise<boolean>;
      quit?(): Promise<boolean>;
      /** Copies an engine install command and opens a blank terminal. False
       * when no terminal could be launched; the clipboard still has it. */
      openInstallTerminal?(command: string): Promise<boolean>;
      /** Writes plain text to the system clipboard; false on failure. Absent on older builds. */
      copyText?(text: string): Promise<boolean>;
      /** Opens an http(s) link in the user's default browser. */
      openExternal?(url: string): Promise<boolean>;
      /** Opens an https sign-in page in the user's default browser, on every page of the window, another server's
       * included. From another server's page it needs the person's click; it rejects any other address. Absent on older apps. */
      openSignInPage?(url: string): Promise<boolean>;
      openCleanSignInPage?(url: string): Promise<boolean>;
      /** Recolor the native window chrome for a skin; absent on older builds. */
      applySkin?(skin: string): Promise<boolean>;
      /** The window's own frame, this desktop's choice (Settings → Appearance). Absent on an older app. */
      windowFrame?: {
        state(): Promise<import("../../electron/desktop-prefs.mjs").WindowFrameState>;
        /** From the person's click on another server's page. */
        set(on: boolean): Promise<import("../../electron/desktop-prefs.mjs").WindowFrameState>;
      };
      /** Whether this desktop lists only its saved servers, not This computer (Settings → App). Absent on an older app. */
      remoteOnly?: {
        state(): Promise<import("../../electron/desktop-prefs.mjs").RemoteOnlyState>;
        /** Rejects when turning on with no server saved by hand. Only This computer's pages and My Cloud's page have it. */
        set(on: boolean): Promise<import("../../electron/desktop-prefs.mjs").RemoteOnlyState>;
        /** Turns the mode on before a server is saved; it hides This computer once one is. Only This computer's pages have
         * it. Absent on an older app. */
        connectFirst?(): Promise<import("../../electron/desktop-prefs.mjs").RemoteOnlyState>;
      };
      /** The window's text size, this desktop's choice (Settings → Appearance). Absent on an older app. */
      textSize?: {
        get(): Promise<number>;
        /** From the person's click on another server's page. Resolves with the step now in use. */
        set(step: number): Promise<number>;
        /** Also fires for the View menu and the zoom shortcuts. Returns the way to stop listening. */
        onChange(callback: (step: number) => void): () => void;
      };
      /** The renderer-drawn Windows caption buttons; absent outside the
       * frameless Windows shell (macOS/Linux/browser keep native chrome). */
      windowControls?: {
        minimize(): Promise<boolean>;
        toggleMaximize(): Promise<boolean>;
        close(): Promise<boolean>;
        state(): Promise<{ maximized: boolean }>;
        onMaximizedChanged(cb: (maximized: boolean) => void): () => void;
      };
      /** Receives a GitHub package URL opened through seira://install. */
      onPackageInstall?(cb: (url: string) => void): () => void;
      /** Receives a chat link (seira://thread/… or seira://bot/…)
       * opened from outside the app. */
      onChatLink?(cb: (link: string) => void): () => void;
      /** The desktop shell's app-menu Preferences… item was activated; open
       * app Settings. Every server's page in the window receives it, and the
       * bridge is absent in the browser. "cloud" is the
       * seira://cloud link (Settings → Seira Cloud, opened by the link). */
      onOpenAppSettings?(cb: (section?: "organization" | "cloud" | "cloud-settings" | "cloud-add" | "cloud-add-howto" | import("../state/store").SettingsPageId) => void): () => void;
      /** Shows how many things need the person on the native Dock, taskbar and tray icon. */
      setUnreadCount?(count: number): void;
      /** Opens a live desktop as a sandboxed window owned by Seira. */
      desktopViewer?: {
        open(url: string, title: string, contextId: string): Promise<boolean>;
        /** Closes the live-desktop window, but only when it belongs to this bot. */
        close(contextId: string): Promise<boolean>;
        /** The current viewer state, for a panel to initialize from on mount. */
        currentState(): Promise<{ open: boolean; contextId: string | null }>;
        onState(cb: (state: { open: boolean; contextId: string | null }) => void): () => void;
      };
      /** Two Local VM viewers embedded in one app window. URLs are accepted
       * only by main-process validation and never return over this bridge. */
      desktopWorkspace?: {
        open(input: {
          contextId: string;
          url: string;
          title: string;
          bounds: DesktopWorkspaceBounds;
        }): Promise<DesktopWorkspaceState>;
        layout(items: Array<{
          contextId: string;
          bounds: DesktopWorkspaceBounds;
          visible: boolean;
        }>): Promise<boolean>;
        setInteractive(contextId: string | null): Promise<boolean>;
        close(contextId?: string): Promise<boolean>;
        onState(cb: (state: DesktopWorkspaceState) => void): () => void;
      };
      /** Native folder picker; resolves null when the user cancels. */
      pickFolder?(current?: string): Promise<string | null>;
      /** Writes the redacted diagnostics report to a user-chosen file;
       * resolves the path, or null when cancelled. */
      exportDiagnostics?(): Promise<string | null>;
      deleteEverything?(): Promise<"cancelled" | "started">;
      /** Asks where to save a bot-created file (inside ~/.seira), copies
       * it there and reveals it. Resolves the chosen path, or null if the
       * user cancelled the dialog. */
      saveFile?(filePath: string): Promise<string | null>;
      /** Desktop only: opens HTML this page already showed in the default browser, from a temp copy main writes. */
      openHtmlInBrowser?(source: string, name: string): Promise<unknown>;
      /** The PDF of a page that this app wrote, drawn without scripts or a network. Absent on an older app. */
      htmlToPdf?(html: string): Promise<Uint8Array<ArrayBuffer>>;
      /** Points this computer's file manager at a file a bot linked outside
       * its workspace, without opening or reading it. Local app only. */
      revealInFolder?(filePath: string): Promise<"shown" | "missing" | "invalid">;
      /** Opens a folder (never a file) in Finder or Explorer; "not-folder" means keep the page's own handling. */
      openFolder?(folderPath: string): Promise<"opened" | "not-folder" | "missing" | "invalid" | "failed">;
      /** Opens this app's logs folder in Explorer or Finder and says where it is. */
      openLogsFolder?(): Promise<{ folder: string; opened: boolean; error?: string }>;
      /** This app's own login item, which opens the window. `available`: false in a build that cannot add one. */
      openAtLogin?: { state(): Promise<{ available: boolean; on: boolean; startupApps?: boolean }>; set(on: boolean): Promise<{ available: boolean; on: boolean; startupApps?: boolean }> };
      /** Install on my server: the page sends each secret once and keeps none; events carry none. */
      serverInstall?: {
        info(): Promise<{ agent: boolean }>;
        /** The servers of the person's own that a new one can be set up for, as a clone. Absent on an older app. */
        clonePlaces?(): Promise<{ id: string; name: string; origin: string }[]>;
        pickKey(): Promise<{ name: string } | null>;
        forgetHost(): Promise<boolean>;
        start(request: { address: string; user: string; email: string; method: "password" | "key" | "agent"; password?: string; sudoPassword?: string; passphrase?: string; clone?: string }): Promise<boolean>;
        acceptHostKey(): Promise<boolean>;
        rejectHostKey(): Promise<boolean>;
        check(): Promise<boolean>;
        install(options: { installDocker: boolean; installApparmor?: boolean; allowUntestedOs?: boolean }): Promise<boolean>;
        sendCode(code: string): Promise<boolean>;
        answerPrompt?(answers: string[]): Promise<boolean>;
        /** Create a server for me: the provider token goes to the main process once and is never sent back. */
        createPlans?(token: string): Promise<import("./ogb").ServerPlans | { error: string }>;
        create?(request: { plan: string; location: string; email: string }): Promise<boolean>;
        removeServer?(): Promise<boolean>;
        /** Paste one command: main makes the claim and keeps its token; the page gets the command to copy and the installer's progress. */
        claimStart?(): Promise<import("./ogb").ServerClaimStart>;
        claimCancel?(): Promise<boolean>;
        onClaimEvent?(callback: (event: import("./ogb").ServerClaimEvent) => void): () => void;
        cancel(): Promise<boolean>;
        onEvent(callback: (event: import("./ogb").ServerInstallEvent) => void): () => void;
      };
      /** Use this computer as an always-on home (this computer's own page only). Absent on an older app. */
      alwaysOnHome?: { state(): Promise<AlwaysOnHomeState>; set(on: boolean): Promise<AlwaysOnHomeState> };
      /** Saved keys this launch could not read (this app's own page only). `reset` asks the person, moves the unreadable
       * file aside and restarts; it resolves "cancelled" when they say no, "quitting" (doing nothing) when the app began
       * to quit while they decided, "failed" (after telling them) when the file could not be moved, and "readable"
       * (doing nothing) when the keys could be read. */
      credentialStore?: { unreadable(): Promise<boolean>; reset(): Promise<"reset" | "cancelled" | "quitting" | "failed" | "readable"> };
      /** Save a provider credential through Electron's OS-backed store. */
      setCredential?(
        name: "openaiApiKey" | "anthropicApiKey" | "openrouterApiKey" | "mistralApiKey" | "cerebrasApiKey" | "groqApiKey" | "greenferenceApiKey" | "modelgoApiKey" | "metaApiKey" | "minimaxApiKey" | "deepseekApiKey" | "openaiCompatApiKey" | "composioApiKey" | "xaiApiKey" | "opencodeGoApiKey" | "ttsKey" | "fishAudioKey" | "geminiTtsKey" | "jevApiKey" | "openrouterDeciderKey" | "workersAiToken" | "customDeciderKey" | "openaiImageApiKey" | "customImageApiKey" | "openaiLiveKey" | "tregApiKey" | "geminiImageApiKey",
        value: string,
        options?: { everyClaudeBot?: false },
      ): Promise<ConfigStatus>;
      /** In-app auto-update (packaged app only; dormant in dev). Updates
       * download by themselves. On this computer's page and the person's own
       * Cloud page; any other server's page gets no state. onState fires
       * with the current state, then on transitions. */
      /** Deletes the old update downloads (this app's own page only); `waiting` when an update still needs the folder. */
      updateDownloads?: { free(): Promise<import("../../shared/storage-report").SpaceFreed | { waiting: true }> };
      updater?: {
        check(): Promise<void>;
        /** apply the download: quit-and-install, or copy the command and open
         * a terminal. On a server's page, only from the person's click. */
        install(): Promise<void>;
        /** The person saw the line that the app updated itself: it is not shown again. */
        seen?(): Promise<void>;
        /** Opens the store page that updates this install. Absent in older desktop builds. */
        openStore?(): Promise<void>;
        onState(cb: (s: UpdaterState) => void): () => void;
      };
      /** On a server's page from the Server menu: asks for this app's own update, from the person's click. The page
       * learns only what was done; the app asks in its own dialog before it restarts. Absent in older desktop builds. */
      appUpdate?: {
        request(): Promise<AppUpdateAnswer>;
        /** How this app gets its updates. Absent in older desktop builds. */
        way?(): Promise<AppUpdateWay>;
      };
    };
  }
}

/** What the install flow tells the page (electron/vps-install.mjs): never a secret, never the pairing link. */
export type ServerInstallEvent =
  | { type: "phase"; phase: "connecting" | "rights" | "upload" | "checking" | "installing" | "creating" | "booting" | "handover" | "removing" }
  | { type: "hostKey"; host: string; port: number; fingerprint: string }
  | { type: "check"; id: string; level: "ok" | "fix" | "note"; sentence: string }
  | { type: "checks"; result: "ok" | "fix"; items: { id: string; level: "ok" | "fix" | "note"; sentence: string }[] }
  | { type: "step"; id: string; state: "start" | "done" | "fail"; sentence: string | null }
  | { type: "askCode"; email: string; again?: true }
  | { type: "link"; state: "lost" | "back" }
  | { type: "askPrompt"; instructions: string; prompts: { text: string; echo: boolean }[] }
  /** `address`: the new server of a clone, which this app doesn't open. */
  | { type: "connected"; address?: string }
  /** The server runs but gives no pairing link: the person signs in on the page at `address`. */
  | { type: "installed"; address: string; sentence: string | null }
  | { type: "cancelled" }
  | { type: "created"; server: string }
  | { type: "failed"; reason: string; step: string | null; sentence: string | null; source?: "saved" | "system" | "both"; server?: string; address?: string; left?: boolean };

export type ServerClaimStart =
  | { ok: true; command: string; expiresAt: number }
  | { ok: false; reason: "signedOut" | "unsupported" | "busy" | "failed" };

export type ServerClaimEvent =
  | ServerInstallEvent
  | { type: "claimStatus"; status: "waiting" | "signed_in" | "done" | "expired" | "revoked" | "signed_out" };

export interface ServerPlans {
  locations: { name: string; city: string; country: string }[];
  plans: { name: string; cores: number; memory: number; disk: number; architecture: "x86" | "arm"; prices: Record<string, string> }[];
}

export interface LinuxLocalControlStatus {
  enabled: boolean;
  status: "disabled" | "checking" | "starting" | "ready" | "error" | "stopped" | "unavailable";
  reasonCode?: string;
  message?: string;
  driverPath?: string;
  driverVersion?: string;
  driverSource?: "bundled" | "environment" | "user-local" | "path" | "system-package";
  session?: "x11" | "wayland" | "headless" | "unknown";
  compositor?: "gnome-mutter" | "hyprland";
  warnings?: Array<{ label: string; status: string; message: string; detail?: string }>;
}

/** What asking for this app's update from a server's page did (electron/updater.mjs `updateForServerPage`). */
export type AppUpdateAnswer = "installing" | "later" | "downloading" | "current" | "failed" | "unavailable";

/** How this app gets its updates (electron/updater.mjs `appUpdateWay`). */
export type AppUpdateWay = "self" | "store" | "download";

export interface UpdaterState {
  status:
    | "idle"
    | "checking"
    | "downloading"
    /** downloaded bytes are being staged by the native macOS updater */
    | "preparing"
    | "downloaded"
    | "installing"
    /** the command is on the clipboard; the user finishes in a terminal */
    | "handed-off"
    | "error";
  version?: string;
  /** the release's notes as published (HTML or Markdown), when the feed has them */
  releaseNotes?: string;
  percent?: number;
  message?: string;
  /** `message` as a code the window words in its own language; absent when main has only the updater's own words */
  messageCode?: "tls" | "integrity" | "disk" | "permission" | "busy" | "feed" | "network" | "prepareTimeout" | "slowRestart" | "unavailable";
  /** Fixed native.update.* wording beside its English fallback, including elevated-install details. */
  messageKey?: string;
  messageParams?: Record<string, string>;
  /** native work may still be running; recovery requires an app restart */
  retryable?: boolean;
  /**
   * How the download gets applied. "restart" quits and installs in place (an
   * Ubuntu .deb asks for the password once, installs and reopens);
   * "handoff" copies the install command and opens a terminal so the user
   * can finish — rpm/pacman builds, and a .deb where no password prompt
   * can be shown, use this.
   */
  installMode?: "restart" | "handoff";
  /** when (ms) the last check found no newer version; cleared when one is found */
  upToDateAt?: number;
  /** when (ms) the last check failed; cleared when a later check finishes */
  checkFailedAt?: number;
  /** this copy cannot update itself: new versions come from the website */
  downloadOnly?: boolean;
  /** an app store updates this install, so the app offers no update action of its own */
  managedByStore?: boolean;
  /** the store that updates this install, when the app can open its page */
  store?: "microsoft";
  /** hand-off only: the install command, already on the clipboard */
  command?: string;
  /** hand-off only: whether a terminal was opened to paste it into */
  terminalOpened?: boolean;
  /** downloaded only: the app installs it by itself the next time the person is away and nothing is running */
  installsByItself?: boolean;
  /** the version the app updated itself to while the person was away, until they have seen it said */
  updated?: string;
}

export interface CompanionAccountState {
  available: boolean;
  status: "signed-out" | "connecting" | "ready" | "error";
  email?: string;
  endpoint?: string;
  message?: string;
  /** The HTTPS address was given back after 30 days with no paired phone
   * seen. Opening the phone page calls prepare(), which brings it back. */
  paused?: boolean;
  /** The secure address was ended for old phone apps: a phone that has not used the encrypted connection must be
   * updated and paired again. */
  tunnelRetired?: boolean;
  /** What failed, as one fixed word for the connection diagnosis. Absent on older builds. */
  problem?: "unconfigured" | "unreachable" | "sign_in" | "busy" | "limit" | "update" | "address" | "failed";
}

export type AndroidUsbDevice = {
  serial: string;
  state: string;
  connection: "usb";
  model: string;
  product?: string;
  transportId?: string;
};

export type AndroidDeviceStatus = {
  available: boolean;
  reasonCode?: "adb-unavailable" | "adb-failed";
  message?: string;
  devices: AndroidUsbDevice[];
};

export type AndroidDeviceInput =
  | { type: "tap"; x: number; y: number; width: number; height: number }
  | {
      type: "swipe";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs: number;
      width: number;
      height: number;
    }
  | { type: "key"; key: string; width?: number; height?: number }
  | { type: "text"; text: string; width?: number; height?: number };
