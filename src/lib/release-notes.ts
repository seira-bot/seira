import { Link, FileCheck, Flag, Plus, BookOpen, Table2, Search, Keyboard, Fingerprint, LifeBuoy, Landmark, LayoutGrid, FileText, ShieldCheck, SlidersHorizontal, Wrench, Github, Lightbulb, UserPlus, UserMinus, Mail, Activity, AppWindow, Eye, Globe, Hand, HardDrive, ListChecks, Inbox, Moon, Smile, Type, MapPin, Power, RefreshCw, Archive, ArrowRightLeft, AtSign, Bell, Bot, Bug, Building2, CircleCheck, Copy, EyeOff, FolderLock, Gauge, History, ImagePlus, KeyRound, Layers, Megaphone, MessagesSquare, Mic, Monitor, Package, Pencil, Phone, Plug, Send, Server, Shuffle, Sparkles, SquareKanban, Star, Tag, Trash2, Timer, Users, Wand2, Workflow, type LucideIcon } from "lucide-react";
import type { LocaleKey } from "@/locales";
import { RELEASES_URL } from "@/lib/app-links";

/** The section of the GitHub release and the docs changelog that lists the item (docs/releasing.md, "Release notes"). */
export type ReleaseNoteKind = "new" | "improved" | "fixed" | "security";
export type ReleaseNoteItem = { id: string; icon: LucideIcon; kind?: ReleaseNoteKind };
export type ReleaseNote = { version: string; items: readonly ReleaseNoteItem[] };
export type VersionRecord = { first: string; last: string; before: string | null };
export type ReleaseNotesView = { version: string; from: string | null; items: ReleaseNoteItem[] };

/** Newest version first, and the most important item of a version first: the popup shows six. A version with no entry shows no popup. */
export const RELEASE_NOTES: readonly ReleaseNote[] = [
  { version: "0.1.254", items: [
    { id: "openCodeLongTools", icon: Timer, kind: "fixed" },
  ] },
  { version: "0.1.253", items: [
    { id: "codeAddressOpens", icon: Link, kind: "improved" },
  ] },
  { version: "0.1.252", items: [
    { id: "openCodeSlowStart", icon: Timer, kind: "fixed" },
    { id: "automationModelGone", icon: Workflow, kind: "improved" },
  ] },
  { version: "0.1.251", items: [
    { id: "safeLibraries", icon: ShieldCheck, kind: "security" },
    { id: "myReports", icon: Bug, kind: "new" },
    { id: "panelThreadMarks", icon: ListChecks, kind: "improved" },
  ] },
  { version: "0.1.250", items: [
    { id: "rareSecrets", icon: KeyRound, kind: "security" },
  ] },
  { version: "0.1.249", items: [
    { id: "userChatSkills", icon: ShieldCheck, kind: "security" },
    { id: "skillsByAsk", icon: Lightbulb, kind: "improved" },
    { id: "slashSkills", icon: Keyboard, kind: "improved" },
    { id: "readDraftAi", icon: Workflow, kind: "improved" },
  ] },
  { version: "0.1.248", items: [
    { id: "humanCheckPassed", icon: Globe, kind: "fixed" },
  ] },
  { version: "0.1.247", items: [
    { id: "optionSecrets", icon: KeyRound, kind: "security" },
    { id: "ownReports", icon: MessagesSquare, kind: "improved" },
  ] },
  { version: "0.1.246", items: [
    { id: "mcpOneBotOff", icon: Plug, kind: "fixed" },
    { id: "failedWorkContinued", icon: Inbox, kind: "fixed" },
  ] },
  { version: "0.1.245", items: [
    { id: "usersServerCheck", icon: ShieldCheck, kind: "security" },
    { id: "databasePasswords", icon: KeyRound, kind: "security" },
    { id: "adminBotWords", icon: Bot, kind: "improved" },
    { id: "todoRepeatDelete", icon: SquareKanban, kind: "fixed" },
    { id: "usersPickBot", icon: SquareKanban, kind: "improved" },
    { id: "installEmailSignIn", icon: Server, kind: "fixed" },
    { id: "sidebarText", icon: Type, kind: "improved" },
  ] },
  { version: "0.1.244", items: [
    { id: "sharedServerUpdate", icon: ShieldCheck, kind: "security" },
    { id: "todoChanges", icon: SquareKanban, kind: "improved" },
    { id: "serverTooOld", icon: Server, kind: "improved" },
    { id: "oldestImage", icon: Package, kind: "improved" },
  ] },
  { version: "0.1.243", items: [
    { id: "googleMasked", icon: ShieldCheck, kind: "security" },
  ] },
  { version: "0.1.242", items: [
    { id: "openCodeMoved", icon: RefreshCw, kind: "fixed" },
    { id: "capHeldWork", icon: Gauge, kind: "fixed" },
    { id: "otherWindow", icon: FileText, kind: "fixed" },
    { id: "phoneInbox", icon: Inbox, kind: "improved" },
    { id: "phoneTrashVault", icon: Phone, kind: "new" },
    { id: "newSessionSaid", icon: History, kind: "improved" },
    { id: "envEveryCompose", icon: Server, kind: "fixed" },
    { id: "pausedAskSooner", icon: Monitor, kind: "fixed" },
  ] },
  { version: "0.1.241", items: [
    { id: "openCodeUpdate", icon: ShieldCheck, kind: "security" },
    { id: "openCodeAsks", icon: Hand, kind: "improved" },
    { id: "ownVersion", icon: FileText, kind: "improved" },
    { id: "newBrowserSites", icon: KeyRound, kind: "improved" },
    { id: "chatgptCredits", icon: Gauge, kind: "improved" },
    { id: "paragraphOnce", icon: FileCheck, kind: "fixed" },
    { id: "markdownNumbers", icon: ListChecks, kind: "fixed" },
    { id: "tailscaleOff", icon: Server, kind: "improved" },
  ] },
  { version: "0.1.240", items: [
    { id: "shareCopy", icon: Link, kind: "new" },
    { id: "documentPdf", icon: FileText, kind: "new" },
    { id: "copySites", icon: Copy, kind: "new" },
    { id: "serverReturn", icon: ArrowRightLeft, kind: "improved" },
    { id: "answeredAsks", icon: Inbox, kind: "fixed" },
    { id: "documentSaves", icon: FileCheck, kind: "fixed" },
    { id: "linkedRestart", icon: Server, kind: "fixed" },
    { id: "pauseMessageEnds", icon: Power, kind: "fixed" },
  ] },
  { version: "0.1.239", items: [
    { id: "openCodeFolders", icon: ShieldCheck, kind: "security" },
    { id: "documentEditor", icon: FileText, kind: "improved" },
    { id: "documentPictures", icon: ImagePlus, kind: "new" },
    { id: "documentStart", icon: BookOpen, kind: "new" },
    { id: "documentPointing", icon: Wand2, kind: "improved" },
    { id: "whiteboardTriangle", icon: Pencil, kind: "new" },
    { id: "ownFormats", icon: Type, kind: "improved" },
    { id: "boardNarrow", icon: SquareKanban, kind: "improved" },
    { id: "openCodeLimits", icon: Gauge, kind: "improved" },
    { id: "savedCopyRetry", icon: RefreshCw, kind: "improved" },
    { id: "routineResults", icon: Timer, kind: "new" },
    { id: "pauseTriesAll", icon: Power, kind: "fixed" },
  ] },
  { version: "0.1.238", items: [
    { id: "pageBesideChat", icon: FileText, kind: "new" },
    { id: "pageChanges", icon: CircleCheck, kind: "new" },
    { id: "composerStop", icon: Send, kind: "improved" },
    { id: "plusMenu", icon: Plus, kind: "improved" },
    { id: "sheetTools", icon: Table2, kind: "improved" },
    { id: "whiteboardTools", icon: Pencil, kind: "improved" },
    { id: "formatSelected", icon: Type, kind: "improved" },
    { id: "threadReply", icon: Bell, kind: "new" },
    { id: "typeOffline", icon: History, kind: "new" },
    { id: "askedAbove", icon: Eye, kind: "new" },
    { id: "boardWaits", icon: SquareKanban, kind: "improved" },
    { id: "tourPhone", icon: MapPin, kind: "fixed" },
  ] },
  { version: "0.1.237", items: [
    { id: "helperTasks", icon: Workflow, kind: "new" },
    { id: "manyThreads", icon: Server, kind: "fixed" },
    { id: "boardGoals", icon: SquareKanban, kind: "new" },
    { id: "trackThread", icon: Flag, kind: "new" },
    { id: "documentTyping", icon: FileText, kind: "fixed" },
    { id: "inboxNumber", icon: Inbox, kind: "improved" },
    { id: "roomGroups", icon: AtSign, kind: "new" },
    { id: "helperFollow", icon: Send, kind: "new" },
    { id: "handoffWaits", icon: Timer, kind: "new" },
    { id: "waitingCardClear", icon: Eye, kind: "fixed" },
    { id: "inboxUnread", icon: Mail, kind: "improved" },
    { id: "importReasons", icon: Bug, kind: "improved" },
  ] },
  { version: "0.1.236", items: [
    { id: "sheets", icon: Table2, kind: "new" },
    { id: "documentsEverywhere", icon: FileText, kind: "improved" },
    { id: "pdfPreview", icon: BookOpen, kind: "new" },
    { id: "backupCompressed", icon: Archive, kind: "improved" },
    { id: "workNoticed", icon: ListChecks, kind: "new" },
    { id: "pairPlainHttp", icon: ShieldCheck, kind: "security" },
    { id: "teamFilesCap", icon: HardDrive, kind: "fixed" },
  ] },
  { version: "0.1.235", items: [
    { id: "documents", icon: FileText, kind: "new" },
    { id: "commandCodeAccounts", icon: KeyRound, kind: "new" },
    { id: "inboxNeedsYou", icon: Inbox, kind: "improved" },
    { id: "boardComingUp", icon: SquareKanban, kind: "improved" },
    { id: "panelPhoneActions", icon: Phone, kind: "improved" },
    { id: "cloneServer", icon: Server, kind: "new" },
    { id: "chatCleanup", icon: Trash2, kind: "new" },
    { id: "roomThreadFiles", icon: MessagesSquare, kind: "improved" },
    { id: "backupPasskeys", icon: Fingerprint, kind: "security" },
    { id: "formatToolbar", icon: Type, kind: "new" },
    { id: "deskStrip", icon: Bot, kind: "new" },
    { id: "annoyedMessages", icon: Gauge, kind: "new" },
  ] },
  { version: "0.1.234", items: [
    { id: "antigravityBackground", icon: Plug, kind: "fixed" },
    { id: "roomThreadSteps", icon: MessagesSquare, kind: "fixed" },
    { id: "clearHistory", icon: Trash2, kind: "new" },
    { id: "linkedServersManage", icon: Server, kind: "new" },
    { id: "ownEstates", icon: Landmark, kind: "new" },
    { id: "codexLateRefusal", icon: Timer, kind: "fixed" },
    { id: "browserSteadyView", icon: Globe, kind: "fixed" },
    { id: "usageCapDeleted", icon: Gauge, kind: "fixed" },
    { id: "chromeCopyEnds", icon: KeyRound, kind: "improved" },
  ] },
  { version: "0.1.233", items: [
    { id: "appUploads", icon: Send, kind: "fixed" },
    { id: "selfHostedBrowser", icon: Globe, kind: "fixed" },
    { id: "computerFacts", icon: Monitor, kind: "fixed" },
    { id: "savedLoginBrowser", icon: KeyRound, kind: "fixed" },
    { id: "moveInServer", icon: ArrowRightLeft, kind: "new" },
    { id: "elevenLabsImages", icon: ImagePlus, kind: "new" },
    { id: "antigravitySignOut", icon: Plug, kind: "fixed" },
    { id: "updateHoldEnds", icon: Server, kind: "improved" },
    { id: "linkedAgentEdit", icon: Pencil, kind: "new" },
    { id: "errorReference", icon: Bug, kind: "improved" },
    { id: "panelStatusContrast", icon: Eye, kind: "improved" },
  ] },
  { version: "0.1.232", items: [
    { id: "boxedBotUpdate", icon: ShieldCheck, kind: "security" },
    { id: "codexImageTurn", icon: Bug, kind: "fixed" },
    { id: "boxedBotSignIn", icon: FolderLock, kind: "fixed" },
    { id: "codexSavedResets", icon: RefreshCw, kind: "new" },
    { id: "imageZoom", icon: ImagePlus, kind: "new" },
    { id: "oneReplyAction", icon: MessagesSquare, kind: "improved" },
    { id: "groupTagAsk", icon: Users, kind: "improved" },
    { id: "groupMentionSkips", icon: AtSign, kind: "improved" },
    { id: "remoteOnlyQuiet", icon: EyeOff, kind: "improved" },
    { id: "linkedServerWork", icon: Server, kind: "new" },
    { id: "mcpBoxFolder", icon: Plug, kind: "improved" },
    { id: "threadUnreadSnooze", icon: Mail, kind: "improved" },
  ] },
  { version: "0.1.230", items: [
    { id: "continueAfterLimit", icon: Timer, kind: "new" },
    { id: "backupOutage", icon: LifeBuoy, kind: "new" },
    { id: "backupList", icon: ListChecks, kind: "improved" },
    { id: "defaultModelTrash", icon: Bot, kind: "fixed" },
    { id: "antigravityStays", icon: KeyRound, kind: "fixed" },
    { id: "chatDrafts", icon: Landmark, kind: "improved" },
    { id: "botsBackHere", icon: Monitor, kind: "improved" },
    { id: "poolResetsFirst", icon: Layers, kind: "improved" },
    { id: "rotateAccounts", icon: ArrowRightLeft, kind: "new" },
    { id: "limitResetEarly", icon: RefreshCw, kind: "fixed" },
    { id: "chatgptPlanSteady", icon: Plug, kind: "fixed" },
  ] },
  { version: "0.1.229", items: [
    { id: "antigravitySignInAgain", icon: KeyRound, kind: "fixed" },
    { id: "listFirst", icon: Gauge, kind: "improved" },
  ] },
  { version: "0.1.228", items: [
    { id: "roomThreadReply", icon: MessagesSquare, kind: "new" },
    { id: "roomThreadSummaries", icon: ListChecks, kind: "new" },
    { id: "panelPhoneSheet", icon: Phone, kind: "improved" },
    { id: "panelThreadKeys", icon: Keyboard, kind: "new" },
  ] },
  { version: "0.1.227", items: [
    { id: "trustedUsers", icon: ShieldCheck, kind: "new" },
    { id: "linkedServersList", icon: Server, kind: "new" },
    { id: "panelNarrow", icon: LayoutGrid, kind: "improved" },
  ] },
  { version: "0.1.226", items: [
    { id: "panelThreadActions", icon: ListChecks, kind: "new" },
    { id: "panelActivity", icon: Activity, kind: "new" },
    { id: "roomThreadPanel", icon: MessagesSquare, kind: "new" },
  ] },
  { version: "0.1.225", items: [
    { id: "estatesDrafts", icon: Landmark, kind: "new" },
    { id: "panelChat", icon: MessagesSquare, kind: "improved" },
  ] },
  { version: "0.1.224", items: [
    { id: "nextMessage", icon: Sparkles, kind: "new" },
    { id: "panelOnePane", icon: LayoutGrid, kind: "improved" },
    { id: "estates", icon: Landmark, kind: "improved" },
  ] },
  { version: "0.1.223", items: [
    { id: "departmentMention", icon: AtSign, kind: "new" },
    { id: "botStorage", icon: HardDrive, kind: "new" },
    { id: "singleThreadList", icon: LayoutGrid, kind: "fixed" },
    { id: "apiKeyUsage", icon: Gauge, kind: "fixed" },
    { id: "panelSections", icon: Inbox, kind: "improved" },
  ] },
  { version: "0.1.222", items: [
    { id: "viewSwitchMenu", icon: LayoutGrid },
    { id: "windowsMcpSpace", icon: Plug },
    { id: "omarchyLocalControl", icon: Monitor },
  ] },
  { version: "0.1.221", items: [
    { id: "macControlGrants", icon: Monitor },
    { id: "roomThreadPill", icon: MessagesSquare },
    { id: "linkedAgents", icon: Plug },
    { id: "needsYouFailures", icon: Bell },
  ] },
  { version: "0.1.220", items: [
    { id: "botDockHide", icon: EyeOff },
    { id: "storeUpdateButton", icon: Package },
    { id: "newThreadModel", icon: Bot },
  ] },
  { version: "0.1.219", items: [
    { id: "paletteAsk", icon: Send },
    { id: "botTaskMarks", icon: CircleCheck },
    { id: "runReviews", icon: Wand2 },
    { id: "forkPanel", icon: MessagesSquare },
  ] },
  { version: "0.1.218", items: [
    { id: "spendingOverview", icon: Gauge },
    { id: "runSummaryLine", icon: ListChecks },
    { id: "phoneBotAdmin", icon: Phone },
  ] },
  { version: "0.1.217", items: [
    { id: "glmCodingPlan", icon: KeyRound },
    { id: "paletteMessageSearch", icon: Search },
  ] },
  { version: "0.1.216", items: [
    { id: "opencodeSecurity", icon: ShieldCheck },
    { id: "workflowCardText", icon: Workflow },
  ] },
  { version: "0.1.215", items: [
    { id: "linkedServerName", icon: Server },
  ] },
  { version: "0.1.214", items: [
    { id: "antigravityMcp", icon: Plug },
  ] },
  { version: "0.1.213", items: [
    { id: "workflowRules", icon: Workflow },
    { id: "threadTrash", icon: Trash2 },
    { id: "skillDrafts", icon: ListChecks },
    { id: "mascotMovement", icon: Smile },
    { id: "modelMenuPosition", icon: SlidersHorizontal },
    { id: "antigravityCli", icon: Plug },
  ] },
  { version: "0.1.212", items: [
    { id: "settingsViews", icon: LayoutGrid },
    { id: "settingsChatPreview", icon: MessagesSquare },
    { id: "settingsSearch", icon: Search },
  ] },
  { version: "0.1.211", items: [
    { id: "antigravitySignedIn", icon: KeyRound },
    { id: "roomThreadRead", icon: MessagesSquare },
    { id: "paletteIcons", icon: Search },
  ] },
  { version: "0.1.210", items: [
    { id: "apiBotFileTools", icon: FolderLock },
    { id: "turnRuler", icon: History },
    { id: "botDock", icon: Bot },
    { id: "linuxUpdateWaits", icon: RefreshCw },
  ] },
  { version: "0.1.209", items: [
    { id: "whatsappKeepsAssignments", icon: Phone },
    { id: "bugReportReadable", icon: Bug },
    { id: "serverSetupKey", icon: Server },
  ] },
  { version: "0.1.208", items: [
    { id: "serverUpdateUnstuck", icon: RefreshCw },
    { id: "waylandNote", icon: Monitor },
    { id: "wapilotLogo", icon: Globe },
  ] },
  { version: "0.1.207", items: [
    { id: "nativeWhiteboard", icon: Pencil },
    { id: "paletteNavigation", icon: Search },
    { id: "paletteActions", icon: Wrench },
    { id: "physicalShortcuts", icon: Keyboard },
    { id: "creativeSkills", icon: Sparkles },
  ] },
  { version: "0.1.206", items: [
    { id: "gmailAttachment", icon: Mail },
    { id: "inboxKeepsThreads", icon: Inbox },
    { id: "securityFixes206", icon: ShieldCheck },
  ] },
  { version: "0.1.205", items: [
    { id: "limitMemberAccess", icon: Users },
    { id: "emojiShortcodes", icon: Smile },
    { id: "deleteEverything", icon: Trash2 },
    { id: "securityFixes205", icon: ShieldCheck },
  ] },
  { version: "0.1.204", items: [
    { id: "htmlPreviewErrors", icon: FileText },
    { id: "cloudCancelFeedback", icon: MessagesSquare },
    { id: "securityFixes204", icon: ShieldCheck },
  ] },
  { version: "0.1.203", items: [
    { id: "securityFixes203", icon: ShieldCheck },
  ] },
  { version: "0.1.202", items: [
    { id: "yourRhythm", icon: Activity },
    { id: "morningDeck", icon: ListChecks },
    { id: "paletteThreads", icon: Search },
    { id: "dataDirStart", icon: HardDrive },
    { id: "cloudClockState", icon: Timer },
  ] },
  { version: "0.1.201", items: [
    { id: "formatShortcuts", icon: Keyboard },
    { id: "laterBackups", icon: LifeBuoy },
    { id: "passkeySignIn", icon: Fingerprint },
    { id: "securityFixes201", icon: ShieldCheck },
  ] },
  { version: "0.1.200", items: [
    { id: "placesRail", icon: LayoutGrid },
    { id: "textPreview", icon: FileText },
    { id: "emailCodesSeira", icon: Mail },
    { id: "securityFixes", icon: ShieldCheck },
  ] },
  { version: "0.1.199", items: [
    { id: "modelForAllBots", icon: Bot },
    { id: "boardQuickTodo", icon: SquareKanban },
    { id: "hideThisComputer", icon: EyeOff },
    { id: "glanceMenu", icon: Eye },
    { id: "cloudComputerDocker", icon: Server },
  ] },
  { version: "0.1.198", items: [
    { id: "inviteSeats", icon: UserPlus },
    { id: "cloudTeamInvite", icon: Users },
    { id: "glanceSetting", icon: Eye },
    { id: "themeCard", icon: Sparkles },
  ] },
  { version: "0.1.197", items: [
    { id: "capacity", icon: Gauge },
    { id: "themeGallery", icon: Sparkles },
    { id: "aiThemes", icon: Wand2 },
    { id: "freeAiFirst", icon: Star },
    { id: "serverSelfUpdate", icon: RefreshCw },
  ] },
  { version: "0.1.196", items: [
    { id: "storeTools", icon: Wrench },
    { id: "inviteAnywhere", icon: UserPlus },
    { id: "boardTodos", icon: ListChecks },
    { id: "botSettings", icon: SlidersHorizontal },
    { id: "moveHideTarget", icon: ArrowRightLeft },
  ] },
  { version: "0.1.195", items: [
    { id: "githubNative", icon: Github },
    { id: "aiPoolEasy", icon: Layers },
    { id: "aiPoolBot", icon: Wand2 },
    { id: "renameDevices", icon: Pencil },
    { id: "taskSuggestions", icon: Lightbulb },
  ] },
  { version: "0.1.194", items: [
    { id: "inviteChosen", icon: UserPlus },
    { id: "peopleLimit", icon: KeyRound },
    { id: "emailCodes", icon: Mail },
    { id: "removedStaysOut", icon: UserMinus },
  ] },
  { version: "0.1.193", items: [
    { id: "browserSignIn", icon: Globe },
    { id: "backupSizes", icon: HardDrive },
    { id: "restoreChecklist", icon: ListChecks },
    { id: "placeCard", icon: MapPin },
  ] },
  { version: "0.1.192", items: [
    { id: "appIcon", icon: Smile },
    { id: "textSize", icon: Type },
    { id: "sleepWhenIdle", icon: Moon },
    { id: "glanceWayland", icon: Eye },
    { id: "backupCheck", icon: HardDrive },
  ] },
  { version: "0.1.191", items: [
    { id: "glance", icon: Eye },
    { id: "powerButton", icon: Power },
    { id: "uiMap", icon: MapPin },
    { id: "hermesExport", icon: ArrowRightLeft },
    { id: "backupParts", icon: Archive },
  ] },
  { version: "0.1.190", items: [
    { id: "inboxFirst", icon: Inbox },
    { id: "providerInUse", icon: EyeOff },
  ] },
  { version: "0.1.189", items: [
    { id: "windowRecovers", icon: AppWindow },
    { id: "updateCheckHonest", icon: RefreshCw },
    { id: "serverSetupGuide", icon: Server },
  ] },
  { version: "0.1.188", items: [
    { id: "boatGone", icon: Server },
    { id: "memoryForBots", icon: Gauge },
  ] },
  { version: "0.1.187", items: [
    { id: "callView", icon: Phone },
    { id: "chosenFolders", icon: FolderLock },
    { id: "providerMenu", icon: EyeOff },
    { id: "fullChat", icon: History },
    { id: "departmentAccess", icon: Building2 },
    { id: "pictures", icon: ImagePlus },
  ] },
  { version: "0.1.186", items: [
    { id: "installOwnServer", icon: Server },
    { id: "codexImages", icon: ImagePlus },
    { id: "aiSettings", icon: KeyRound },
    { id: "boardDone", icon: CircleCheck },
    { id: "appsFeatured", icon: Star },
    { id: "serverRename", icon: Pencil },
  ] },
  { version: "0.1.185", items: [
    { id: "teamSuggestion", icon: Users },
    { id: "usageRing", icon: Gauge },
    { id: "appsConnected", icon: Plug },
    { id: "phonePush", icon: Bell },
    { id: "socialRepliz", icon: Megaphone },
    { id: "linuxDesktop", icon: Monitor },
  ] },
  { version: "0.1.184", items: [
    { id: "aiImport", icon: ArrowRightLeft },
    { id: "board", icon: SquareKanban },
    { id: "botWorkflows", icon: Bot },
    { id: "turnActivity", icon: Activity },
    { id: "appsInChat", icon: AtSign },
    { id: "sendSetting", icon: Send },
  ] },
  { version: "0.1.183", items: [
    { id: "workflows", icon: Workflow },
    { id: "drawFromReply", icon: Wand2 },
    { id: "copyCode", icon: Copy },
    { id: "personLook", icon: Shuffle },
  ] },
  { version: "0.1.182", items: [
    { id: "seiraName", icon: Tag },
  ] },
  { version: "0.1.181", items: [
    { id: "aiPool", icon: Layers },
    { id: "connectOneClick", icon: Plug },
    { id: "backupName", icon: Archive },
    { id: "claudeAccounts", icon: Users },
    { id: "whatsNew", icon: Sparkles },
    { id: "flatpakEngine", icon: Package },
  ] },
  { version: "0.1.180", items: [
    { id: "bugReport", icon: Bug },
    { id: "longChats", icon: MessagesSquare },
    { id: "fasterStart", icon: Timer },
    { id: "liveYes", icon: Mic },
  ] },
];

export const MAX_RELEASE_NOTE_ITEMS = 6;
export const VERSIONS_KEY = "seira.versions";

export const releaseNoteKeys = (id: string) =>
  ({ title: `releaseNotes.items.${id}.title`, body: `releaseNotes.items.${id}.body` }) as { title: LocaleKey; body: LocaleKey };

export const releaseNotesHint = (version: string) => `release-notes:${version}`;
export const releaseNotesUrl = (version: string) => `${RELEASES_URL}/tag/v${version}`;

const numeric = (version: string): number[] | null => {
  const parts = version.trim().replace(/^v/, "").split(".");
  return parts.every(part => /^\d+$/.test(part)) ? parts.map(Number) : null;
};

/** Negative when `a` is older than `b`, positive when newer; null when either is not a numeric version such as "0.1.180". */
export function compareVersions(a: string, b: string): number | null {
  const left = numeric(a), right = numeric(b);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

const isRecord = (value: unknown): value is VersionRecord => {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.first === "string" && typeof item.last === "string" && (item.before === null || typeof item.before === "string");
};

function readRecord(): VersionRecord | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(VERSIONS_KEY) ?? "null");
    return isRecord(parsed) ? parsed : null;
  } catch { return null; }
}

function writeRecord(record: VersionRecord): void {
  try { localStorage.setItem(VERSIONS_KEY, JSON.stringify(record)); } catch {}
}

/** Keeps the versions this profile ran: `first` is "" for a profile that ran an unknown earlier version, `before` the version
 * run before `last`. Returns the record now stored; a second call with the same version changes nothing. */
export function noteVersion(current: string, usedBeforeNow: boolean): VersionRecord {
  const stored = readRecord();
  if (!stored) {
    const fresh = { first: usedBeforeNow ? "" : current, last: current, before: null };
    writeRecord(fresh);
    return fresh;
  }
  if (stored.last === current) return stored;
  const next = { ...stored, before: stored.last, last: current };
  writeRecord(next);
  return next;
}

export function releaseNotesView(record: VersionRecord, current: string, notes: readonly ReleaseNote[] = RELEASE_NOTES): ReleaseNotesView | null {
  const entry = notes.find(note => note.version === current);
  if (!entry || record.first === current) return null;
  const from = record.before !== null && (compareVersions(record.before, current) ?? 0) < 0 ? record.before : null;
  const merged = from === null ? [entry] : notes
    .filter(note => (compareVersions(note.version, from) ?? 0) > 0 && (compareVersions(note.version, current) ?? 1) <= 0)
    .sort((a, b) => (compareVersions(b.version, a.version) ?? 0));
  return { version: current, from, items: merged.flatMap(note => note.items).slice(0, MAX_RELEASE_NOTE_ITEMS) };
}

export type WhatsNewMenuAction = { kind: "popup"; view: ReleaseNotesView } | { kind: "link"; url: string };

/** Picks the notes the What's new menu item shows: the running version, else the newest older entry, else the releases page. */
export function whatsNewMenuAction(current: string, notes: readonly ReleaseNote[] = RELEASE_NOTES): WhatsNewMenuAction {
  const popup = (entry: ReleaseNote): WhatsNewMenuAction =>
    ({ kind: "popup", view: { version: entry.version, from: null, items: entry.items.slice(0, MAX_RELEASE_NOTE_ITEMS) } });
  const exact = notes.find(note => note.version === current);
  if (exact) return popup(exact);
  const older = notes.find(note => (compareVersions(note.version, current) ?? 1) < 0);
  if (older) return popup(older);
  if (numeric(current) === null) return notes[0] ? popup(notes[0]) : { kind: "link", url: RELEASES_URL };
  return { kind: "link", url: releaseNotesUrl(current) };
}
