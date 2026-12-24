import {
  Archive, ArrowLeftRight, Bot, CircleHelp, House, UserRound, Coins, CreditCard, LockKeyhole, Monitor, Palette, Server, SlidersHorizontal, Smartphone, Sparkles, Users,
  type LucideIcon,
} from "lucide-react";
import type { LocaleKey } from "@/locales";
import type { AppSettingsSection, SettingsPageId } from "@/state/store";

export type { SettingsPageId };
export type SettingsOwner = "place" | "account" | "app";

/** What this page can show, read once per render from the bridge, the server's config and the session. */
export interface SettingsContext {
  /** the desktop app's own window (any place in it), not a browser tab */
  desktop: boolean;
  macAppStore?: boolean;
  /** this computer's own page */
  here: boolean;
  /** main says this page is the app's home (home:page): This computer's page, or My Cloud's own page once it is home.
   * The one source for whether This app's rows (Open at login, Logs and diagnostics) and the account live here. */
  home: boolean;
  /** a Seira Cloud's page, personal or a team's */
  cloud: boolean;
  team: boolean;
  /** this app drives another computer (paired-client mode) */
  client: boolean;
  admin: boolean;
  adminDenied?: boolean;
  textSize?: boolean;
  talkShortcut?: boolean;
  /** the window has a rail, or the app knows two places or more */
  places: boolean;
  /** Plan & billing can be read here: the desktop's plan bridge, or a personal Cloud's owner in a browser */
  plan: boolean;
  organization: boolean;
  environments: boolean;
  installations: boolean;
  skills: boolean;
  helperTasks?: boolean;
  sharing?: boolean;
  phonePush?: boolean;
  updatesConsent: boolean;
  weeklyUsage: boolean;
  glance: boolean;
  deskStrip: boolean;
  together?: boolean;
  approvalHistory?: boolean;
  advanced: boolean;
}

export interface SettingsPage {
  id: SettingsPageId;
  owner: SettingsOwner;
  /** the nav label; an identity page's label is its owner's (the place's name, Your account, This app) */
  labelKey: LocaleKey;
  icon?: LucideIcon;
  synonyms: string[];
  when: (ctx: SettingsContext) => boolean;
}

const notClient = (ctx: SettingsContext) => !ctx.client;
const adminPage = (ctx: SettingsContext) => !ctx.client && !(ctx.team && !ctx.admin);
/** A page Simple mode leaves out: its everyday rows show elsewhere in Simple (Overview, This app, Plan & billing). */
const advancedOnly = (when: (ctx: SettingsContext) => boolean) => (ctx: SettingsContext) => ctx.advanced && when(ctx);
export const ADVANCED_PAGES: readonly SettingsPageId[] = ["bots", "desktops", "usage", "data"];

export const SETTINGS_PAGES: readonly SettingsPage[] = [
  { id: "overview", owner: "place", labelKey: "settings.page.overview", icon: House, synonyms: ["overview", "place", "status", "version", "sidebar"], when: () => true },
  { id: "phone", owner: "place", labelKey: "settings.section.phoneDevices", icon: Smartphone, when: notClient,
    synonyms: ["phone", "pair", "pairing", "qr", "code", "iphone", "android", "mobile", "tablet", "device", "devices", "wifi", "wi-fi", "anywhere", "relay", "remote", "companion", "tailscale", "connect your phone", "get the phone app", "pair a device", "this server", "remote access"] },
  { id: "ai", owner: "place", labelKey: "settings.group.ai", icon: Sparkles, when: adminPage,
    synonyms: ["ai", "models", "model providers", "providers", "engines", "api keys", "keys", "key", "claude", "codex", "openai", "anthropic", "ollama", "lm studio", "local model"] },
  { id: "bots", owner: "place", labelKey: "settings.page.bots", icon: Bot, when: advancedOnly(notClient),
    synonyms: ["all bots", "bots", "about you", "about me", "profile", "new bots", "defaults", "effort", "rules"] },
  { id: "desktops", owner: "place", labelKey: "settings.page.desktops", icon: Monitor, when: advancedOnly(ctx => !ctx.macAppStore && adminPage(ctx)),
    synonyms: ["bot desktops", "computer", "desktop", "desktops", "browser", "built-in browser", "proxy", "socks5"] },
  { id: "vault", owner: "place", labelKey: "settings.section.vault", icon: LockKeyhole, when: notClient,
    synonyms: ["vault", "password", "passwords", "login", "logins", "secrets", "1password", "2fa"] },
  { id: "usage", owner: "place", labelKey: "settings.page.spending", icon: Coins, when: advancedOnly(adminPage),
    synonyms: ["spending", "usage", "cost", "costs", "tokens", "money", "runs", "export csv"] },
  { id: "transfer", owner: "place", labelKey: "settings.page.importExport", icon: ArrowLeftRight, when: adminPage,
    synonyms: ["import", "export", "backup", "backups", "restore", "grok", "grok bot", "move from", "bring"] },
  { id: "data", owner: "place", labelKey: "settings.page.data", icon: Archive, when: advancedOnly(notClient),
    synonyms: ["data", "storage", "attachments", "activity", "audit", "trash", "deleted conversations"] },
  { id: "people", owner: "place", labelKey: "settings.section.people", icon: Users,
    when: (ctx) => !ctx.client && ctx.admin && (ctx.team || (ctx.here ? ctx.advanced : !ctx.cloud)),
    synonyms: ["people", "sharing", "team", "premium", "plan", "upgrade"] },
  { id: "installations", owner: "place", labelKey: "settings.section.workspaces", icon: Server, when: (ctx) => !ctx.client && ctx.installations,
    synonyms: ["installations", "fleet", "clients", "tenants"] },
  { id: "account", owner: "account", labelKey: "settings.page.account", icon: UserRound, when: () => true,
    synonyms: ["account", "sign in", "log in", "log out", "sign out", "email", "organization", "seira cloud"] },
  { id: "plan", owner: "account", labelKey: "settings.page.plan", icon: CreditCard, when: (ctx) => !ctx.client && ctx.plan,
    synonyms: ["plan", "billing", "subscription", "invoice", "receipt", "payment", "card", "upgrade", "trial", "cancel", "refund", "usage & billing", "seira cloud"] },
  { id: "general", owner: "app", labelKey: "settings.section.general", icon: SlidersHorizontal, when: () => true,
    synonyms: ["general", "language", "typing", "send", "enter", "notifications", "sounds", "analytics", "privacy"] },
  { id: "appearance", owner: "app", labelKey: "settings.section.appearance", icon: Palette, when: () => true,
    synonyms: ["appearance", "theme", "skin", "looks", "dark mode", "light mode", "font", "chat width", "layout", "threads", "pins"] },
  { id: "app", owner: "app", labelKey: "settings.page.updatesHelp", icon: CircleHelp, when: () => true,
    synonyms: ["this app", "help", "about"] },
];

export const OWNERS: readonly SettingsOwner[] = ["place", "account", "app"];

export const pageById = (id: SettingsPageId): SettingsPage => SETTINGS_PAGES.find((page) => page.id === id)!;

export function visiblePages(ctx: SettingsContext): SettingsPage[] {
  return SETTINGS_PAGES.filter((page) => page.when(ctx));
}

export interface SettingsTarget {
  page: SettingsPageId;
  anchor?: string;
}

/** Every older page name, as notices, links and the native menu still send them, and where it now lives. */
export const LEGACY_SETTINGS: Record<Exclude<AppSettingsSection, SettingsPageId>, (ctx: SettingsContext) => SettingsTarget> = {
  desktopWorkspaces: () => ({ page: "app", anchor: "your-computers" }),
  organization: () => ({ page: "account", anchor: "organization" }),
  cloudAccount: (ctx) => (ctx.plan ? { page: "plan", anchor: "plan" } : { page: "account" }),
  experimental: () => ({ page: "bots", anchor: "early" }),
  connections: () => ({ page: "ai", anchor: "ai-keys" }),
  decisionModel: () => ({ page: "ai", anchor: "routing" }),
  imageGeneration: () => ({ page: "ai", anchor: "images" }),
  engines: () => ({ page: "ai", anchor: "providers" }),
  aiPool: () => ({ page: "ai", anchor: "ai-pool" }),
  companion: () => ({ page: "phone" }),
  remote: (ctx) => (ctx.client ? { page: "app", anchor: "your-computers" } : { page: "phone" }),
  computer: () => ({ page: "desktops" }),
  logins: () => ({ page: "vault" }),
  botAccess: () => ({ page: "people", anchor: "bot-access" }),
  activity: () => ({ page: "data", anchor: "activity" }),
  backups: () => ({ page: "transfer", anchor: "take-out" }),
  workspaces: () => ({ page: "installations" }),
  skills: () => ({ page: "bots", anchor: "skills" }),
  import: () => ({ page: "transfer", anchor: "bring-in" }),
  updates: (ctx) => (ctx.desktop ? { page: "app", anchor: "updates" } : { page: "overview" }),
};

export const isSettingsPage = (id: string | null | undefined): id is SettingsPageId => SETTINGS_PAGES.some((page) => page.id === id);

/** True when a row or section is one Advanced mode adds (on a page Simple shows, or on an Advanced-only page). */
export function needsAdvanced(target: SettingsTarget, ctx: SettingsContext): boolean {
  if (ctx.advanced || !pageById(target.page).when({ ...ctx, advanced: true })) return false;
  if (!pageById(target.page).when(ctx)) return true;
  return Boolean(target.anchor && SETTINGS_INDEX.some((entry) => entry.page === target.page && entry.anchor === target.anchor && entry.advanced));
}

/** Where a request for Settings lands here: its page (or Overview when that page can't exist on this place) and the
 * section to scroll to. A page or row only Advanced mode shows comes back with `advanced`: the page can show those controls without changing the selected view. */
export function resolveSettingsTarget(requested: AppSettingsSection, ctx: SettingsContext, anchor?: string | null): SettingsTarget & { missing?: SettingsPageId; advanced?: true } {
  const blocked = requested === "desktops" && ctx.adminDenied && (anchor === "desktops" || anchor === "desktop-details");
  const target: SettingsTarget = isSettingsPage(requested) ? { page: requested, ...(anchor && !blocked ? { anchor } : {}) } : LEGACY_SETTINGS[requested](ctx);
  if (target.page === "app" && target.anchor === "typing") return { page: "general", anchor: "typing" };
  if (needsAdvanced(target, ctx)) return { ...target, advanced: true };
  if (pageById(target.page).when(ctx)) return target;
  return { page: "overview", missing: target.page };
}

/** A context with every page showing (Advanced mode), for tests and previews to narrow down. */
export const fullContext = (over: Partial<SettingsContext> = {}): SettingsContext => ({
  desktop: true, here: true, home: true, cloud: false, team: false, client: false, admin: true, places: false, plan: true,
  organization: false, environments: true, installations: false, skills: false, advanced: true,
  glance: true, deskStrip: true, talkShortcut: true, sharing: true, phonePush: true, updatesConsent: true, weeklyUsage: true, together: true, approvalHistory: true, ...over,
});

/** One row, section or page search can open. `label` beats `labelKey` where the name is not a string of the app's. */
export interface SettingsIndexEntry {
  id: string;
  page: SettingsPageId;
  anchor?: string;
  labelKey: LocaleKey;
  /** the row's own name on a Mac, where it says Mac rather than computer */
  macLabelKey?: LocaleKey;
  /** the section the row sits in, for its location line */
  sectionKey?: LocaleKey;
  synonyms?: string[];
  /** words for which this entry ranks first */
  topFor?: string[];
  advanced?: boolean;
  when?: (ctx: SettingsContext) => boolean;
  /** opens something outside Settings instead of a row */
  jump?: "apps" | "automations" | "shortcuts" | "bot";
}

const desk = (ctx: SettingsContext) => ctx.desktop && !ctx.client;
const hereOnly = (ctx: SettingsContext) => ctx.here;
const browserAdmin = (ctx: SettingsContext) => !ctx.desktop && ctx.admin;

export const SETTINGS_INDEX: readonly SettingsIndexEntry[] = [
  { id: "pair", page: "phone", anchor: "pair", labelKey: "phone.pair.button", sectionKey: "phone.pair.section", topFor: ["phone", "pair", "pairing", "qr", "iphone", "android", "this server", "pair a device", "connect your phone"],
    synonyms: ["code", "mobile", "tablet", "companion", "get the phone app"] },
  { id: "paired", page: "phone", anchor: "paired", labelKey: "devices.paired", synonyms: ["devices", "remove", "revoke", "pair again", "rename"] },
  { id: "phone-push", page: "phone", anchor: "phone-push", labelKey: "phone.push.title", when: (ctx) => ctx.phonePush === true, topFor: ["push", "push notifications", "phone notifications"], synonyms: ["notifications", "alerts", "app closed", "locked phone"] },
  { id: "wifi", page: "phone", anchor: "reach", labelKey: "devices.route.wifi", sectionKey: "phone.reach.title", when: hereOnly, synonyms: ["wifi", "wi-fi", "lan", "local network"] },
  { id: "relay", page: "phone", anchor: "reach", labelKey: "devices.route.relay", sectionKey: "phone.reach.title", when: hereOnly, synonyms: ["anywhere", "relay", "away"] },
  { id: "keep-awake", page: "phone", anchor: "reach", labelKey: "remote.keepAwake", sectionKey: "phone.reach.title", when: hereOnly, synonyms: ["sleep", "awake", "overnight", "scheduled"] },
  { id: "wake-automations", page: "phone", labelKey: "settings.search.wakeAutomations", jump: "automations", when: hereOnly, topFor: ["sleep", "overnight", "scheduled"], synonyms: ["awake"] },
  { id: "always-on", page: "phone", anchor: "always-on", labelKey: "alwaysOn.title", macLabelKey: "alwaysOn.titleMac", sectionKey: "alwaysOn.section", when: hereOnly,
    topFor: ["always on", "always-on", "home server", "spare computer", "mac mini"], synonyms: ["mini", "server at home", "run all day", "24/7", "open at login", "awake"] },
  { id: "add-always-on", page: "phone", anchor: "always-on", labelKey: "alwaysOn.add.title", sectionKey: "alwaysOn.section", when: hereOnly,
    topFor: ["add a mac mini", "add mac mini", "add a computer", "add always-on computer"], synonyms: ["mac mini", "mini", "home server", "spare computer", "move my bots"] },
  { id: "other-computers", page: "phone", anchor: "computers", labelKey: "devices.computers.title", when: hereOnly, topFor: ["tailscale", "other computers", "another computer", "other computer", "my other computer"],
    synonyms: ["computer", "computers", "laptop", "desktop", "mac", "pc", "share", "tailnet", "connect to a server"] },
  { id: "tailscale", page: "phone", anchor: "more-ways", labelKey: "devices.moreWays", sectionKey: "phone.reach.title", when: hereOnly, advanced: true, synonyms: ["tailscale", "https", "tailnet"] },
  { id: "domain", page: "overview", anchor: "address", labelKey: "settings.overview.address", advanced: true, when: (ctx) => !ctx.here && !ctx.cloud && !ctx.client && ctx.admin, synonyms: ["address", "domain", "dns", "https", "custom domain"] },
  { id: "dashboard", page: "overview", anchor: "dashboard", labelKey: "ownerHandoff.title", advanced: true, when: (ctx) => !ctx.here && !ctx.cloud && !ctx.client && ctx.admin, synonyms: ["dashboard", "hand-off", "handoff", "one click", "hand-off key"] },
  { id: "estates", page: "overview", anchor: "estates", labelKey: "estateConnection.title", advanced: true, when: (ctx) => !ctx.here && !ctx.cloud && !ctx.client && ctx.admin, synonyms: ["estates service", "connect estates", "publish", "where new estates go"] },
  { id: "sidebar-color", page: "overview", anchor: "sidebar", labelKey: "placeLook.sidebarColor", sectionKey: "settings.overview.sidebarTitle", synonyms: ["color", "colour", "tint", "cloud color"] },
  { id: "sidebar-picture", page: "overview", anchor: "sidebar", labelKey: "placeLook.sidebarPicture", sectionKey: "settings.overview.sidebarTitle", topFor: ["wallpaper", "background", "sidebar image"], synonyms: ["picture", "banner", "image"] },
  { id: "show-helper", page: "overview", anchor: "sidebar", labelKey: "settings.search.showHelper", sectionKey: "settings.overview.sidebarTitle", synonyms: ["helper", "starter", "default bot"] },
  { id: "providers", page: "ai", anchor: "providers", labelKey: "settings.ai.providers", topFor: ["ollama", "lm studio", "local model", "model providers"], synonyms: ["models", "engines", "claude", "codex", "sign in", "subscription", "cli", "kimi", "cursor", "z.ai", "zai", "glm coding plan", "hidden providers", "unhide"] },
  { id: "all-bots-model", page: "ai", anchor: "all-bots-model", labelKey: "settings.ai.allBotsModel", topFor: ["change model", "every bot"],
    synonyms: ["bulk", "switch provider", "move all bots", "set model for all", "change provider"] },
  { id: "keys", page: "ai", anchor: "ai-keys", labelKey: "settings.ai.otherServices", topFor: ["api keys", "api key"], synonyms: ["keys", "key", "openai", "anthropic", "xai", "openrouter", "router", "base url", "mistral", "groq", "cerebras", "deepseek", "opencode", "composio", "elevenlabs"] },
  { id: "backup-model", page: "ai", anchor: "backup-model", labelKey: "settings.recovery.title", sectionKey: "settings.ai.backupModel", advanced: true, synonyms: ["backup model", "fallback", "recovery"] },
  { id: "account-rotation", page: "ai", anchor: "account-rotation", labelKey: "settings.rotation.title", advanced: true, synonyms: ["rotate accounts", "several accounts", "second account", "multi account", "usage limit"] },
  { id: "ai-pool", page: "ai", anchor: "ai-pool", labelKey: "settings.pool.title", sectionKey: "settings.ai.pool", synonyms: ["ai pool", "share usage", "usage limit", "balance", "spread", "round robin", "take turns", "reserve"] },
  { id: "limit-reached", page: "ai", anchor: "limit-reached", labelKey: "settings.limitReached.continue", sectionKey: "settings.limitReached.title", synonyms: ["usage limit", "limit reached", "limit resets", "continue after limit", "resume work", "carry on"] },
  { id: "saved-resets", page: "ai", anchor: "limit-reached", labelKey: "settings.savedResets.use", sectionKey: "settings.limitReached.title", synonyms: ["codex reset", "saved reset", "usage limit reset", "always keep"] },
  { id: "routing", page: "ai", anchor: "routing", labelKey: "settings.ai.routing", advanced: true, synonyms: ["decision and extraction", "decision", "extraction", "routing", "who answers", "jev", "typesafe", "cloudflare", "workers ai", "system one", "decision key"] },
  { id: "images", page: "ai", anchor: "images", labelKey: "settings.ai.images", advanced: true, synonyms: ["image generation", "images", "generate", "picture", "image key", "picture key", "gpt image", "nano banana", "elevenlabs images"] },
  { id: "about-you", page: "bots", anchor: "about-you", labelKey: "settings.bots.aboutYou", topFor: ["name", "my name", "photo", "avatar", "picture", "profile", "profile picture", "about me"], synonyms: ["rules", "rules for every bot"] },
  { id: "away-emails", page: "bots", anchor: "about-you", labelKey: "settings.profile.awayEmails", sectionKey: "settings.bots.aboutYou", synonyms: ["away", "emails", "email me"] },
  { id: "your-rhythm", page: "bots", anchor: "your-rhythm", labelKey: "rhythm.page.title", when: (ctx) => !ctx.team, topFor: ["rhythm", "my rhythm", "forget my rhythm"], synonyms: ["morning brief", "brief time", "when i am here", "active hours", "heat map", "first here", "last here", "meetings"] },
  { id: "run-review", page: "bots", anchor: "run-review", labelKey: "runReview.title", advanced: true,
    synonyms: ["review wasteful runs", "review and improve", "wasteful", "needs a look", "review written by", "improve runs", "causes", "review bot work"] },
  { id: "new-bots", page: "bots", anchor: "new-bots", labelKey: "settings.bots.newBots", synonyms: ["defaults", "effort", "reasoning", "preset", "share as preset"] },
  { id: "helper-models", page: "bots", anchor: "helper-models", labelKey: "settings.helperModels.title", when: (ctx) => ctx.helperTasks === true,
    synonyms: ["helper tasks", "helpers", "subagents", "subagent groups", "allowed models"] },
  { id: "limits", page: "bots", anchor: "limits", labelKey: "settings.simple.more.limits", when: adminPage, advanced: true, synonyms: ["limits", "timeout", "tool time limit", "memory for bots", "bot memory", "memory limit", "ram", "keep warm"] },
  { id: "parallel", page: "bots", anchor: "parallel", labelKey: "settings.threads.title", sectionKey: "settings.simple.more.limits", when: adminPage, advanced: true, synonyms: ["parallel threads", "parallel", "threads", "concurrency"] },
  { id: "group-turns", page: "bots", anchor: "group-turns", labelKey: "settings.roomTurns.title", sectionKey: "settings.simple.more.limits", when: adminPage, advanced: true, synonyms: ["group turns", "group", "turns"] },
  { id: "skills", page: "bots", anchor: "skills", labelKey: "skills.library.title", when: (ctx) => ctx.skills, synonyms: ["skills", "library"] },
  { id: "early", page: "bots", anchor: "early", labelKey: "settings.bots.early", advanced: true, synonyms: ["experimental", "early", "preview", "write their own skills"] },
  { id: "all-bots", page: "bots", labelKey: "settings.page.bots", topFor: ["all bots"] },
  { id: "browser", page: "desktops", anchor: "browser", labelKey: "settings.experimental.browser", synonyms: ["browser", "profiles", "browser profiles", "open sites", "new browser"] },
  { id: "browser-search-engine", page: "desktops", anchor: "browser", labelKey: "settings.browser.searchEngine", synonyms: ["search engine", "google", "duckduckgo", "bing", "brave", "ecosia", "search"] },
  { id: "desktop-kinds", page: "desktops", anchor: "desktops", labelKey: "settings.desktops.title", when: (ctx) => !ctx.adminDenied, synonyms: ["vps", "own server", "cloud desktops", "desktop", "vm"] },
  { id: "private-desktop", page: "desktops", anchor: "desktops", labelKey: "settings.desktops.private", when: (ctx) => !ctx.adminDenied && !ctx.cloud, synonyms: ["private desktop", "sandbox", "docker", "podman", "container"] },
  { id: "saved-steps", page: "desktops", anchor: "automation", labelKey: "settings.savedSteps.title", advanced: true, synonyms: ["repeat", "saved steps", "without ai"] },
  { id: "vault", page: "vault", labelKey: "settings.section.vault", topFor: ["password", "passwords", "login", "logins"], synonyms: ["secrets", "1password", "2fa", "totp"] },
  { id: "spending", page: "usage", labelKey: "settings.page.spending", topFor: ["spending", "cost", "costs", "tokens", "money"], synonyms: ["usage"] },
  { id: "grok-move", page: "transfer", anchor: "grok-move", labelKey: "settings.import.grokTitle", sectionKey: "settings.data.bringIn", topFor: ["grok", "grok bot", "move from"], synonyms: ["import", "bring", "another app"] },
  { id: "ai-apps", page: "transfer", anchor: "bring-in", labelKey: "settings.import.appsTitle", sectionKey: "settings.data.bringIn", synonyms: ["import", "bring", "skills", "mcp", "claude code", "codex", "cursor", "gemini"] },
  { id: "ai-import", page: "transfer", anchor: "ai-import", labelKey: "aiImport.title", sectionKey: "settings.data.bringIn", topFor: ["move from another ai", "chatgpt", "claude.ai", "hermes", "openclaw"], synonyms: ["import", "bring", "memories", "persona", "chat history", "switch", "paste memory"] },
  { id: "backup-import", page: "transfer", anchor: "bring-in", labelKey: "backup.import", sectionKey: "settings.data.bringIn", topFor: ["restore"], synonyms: ["import", "bring", "backup", "backups", "bring back"] },
  { id: "bring-in", page: "transfer", anchor: "bring-in", labelKey: "settings.data.bringIn", synonyms: ["import", "move from", "bring"] },
  { id: "backup-export", page: "transfer", anchor: "take-out", labelKey: "backup.export", sectionKey: "settings.data.takeOut", topFor: ["backup", "backups", "export"], synonyms: ["full backup", "download"] },
  { id: "take-out", page: "transfer", anchor: "take-out", labelKey: "settings.data.takeOut", synonyms: ["export", "backup"] },
  { id: "move", page: "transfer", anchor: "move", labelKey: "settings.data.move", when: hereOnly, topFor: ["keep here", "move back", "bring back", "move to cloud"] },
  { id: "clone", page: "transfer", anchor: "clone", labelKey: "cloneServer.title", advanced: true, when: (ctx) => !ctx.here && !ctx.cloud && !ctx.client && ctx.admin, synonyms: ["clone", "new server", "another server", "migrate", "copy server"] },
  { id: "storage", page: "data", anchor: "storage", labelKey: "settings.data.storage", when: adminPage, synonyms: ["attachments", "clear attachments"] },
  { id: "storage-report", page: "data", anchor: "storage-report", labelKey: "settings.storage.title", when: adminPage, synonyms: ["disk space", "space used", "storage per bot", "bot size", "clear chat history", "old conversations", "automatic cleanup", "free up space", "update downloads", "temporary files"] },
  { id: "cleanup", page: "data", anchor: "cleanup", labelKey: "settings.threadCleanup.title", when: adminPage, synonyms: ["event log", "cleanup", "retention"] },
  { id: "approval-history", page: "data", anchor: "approval-history", labelKey: "settings.data.approvalHistory.title", when: (ctx) => adminPage(ctx) && ctx.approvalHistory === true, synonyms: ["approval history", "decision log"] },
  { id: "trash", page: "data", anchor: "trash", labelKey: "settings.trash.title", topFor: ["trash", "bin", "recycle bin"], synonyms: ["deleted", "deleted threads", "deleted conversations", "restore", "undelete", "recover"] },
  { id: "activity", page: "data", anchor: "activity", labelKey: "settings.section.activity", when: browserAdmin, topFor: ["activity", "audit", "audit log"], synonyms: ["history", "who did what"] },
  { id: "members", page: "people", anchor: "members", labelKey: "settings.people.members", when: (ctx) => ctx.here ? ctx.sharing === true : !ctx.cloud, synonyms: ["members", "invite", "roles", "admins"] },
  { id: "linked-servers", page: "people", anchor: "linked-servers", labelKey: "linkedServers.title", when: (ctx) => ctx.admin && (ctx.here ? ctx.sharing === true : !ctx.cloud), topFor: ["linked servers"], synonyms: ["seira", "peer servers"] },
  { id: "linked-agents", page: "people", anchor: "linked-agents", labelKey: "linkedAgents.title", when: (ctx) => ctx.admin && (ctx.here ? ctx.sharing === true : !ctx.cloud), topFor: ["linked agents", "a2a"], synonyms: ["agents", "peer", "peers", "token", "other apps"] },
  { id: "bot-access", page: "people", anchor: "bot-access", labelKey: "settings.section.botAccess", when: (ctx) => ctx.team, synonyms: ["bot access", "who can", "share", "permissions"] },
  { id: "account", page: "account", labelKey: "settings.page.account", topFor: ["sign in", "log in", "log out", "sign out", "email"], synonyms: ["account", "seira cloud"] },
  { id: "organization", page: "account", anchor: "organization", labelKey: "settings.section.organization", when: (ctx) => ctx.organization, synonyms: ["company", "organisation", "managed"] },
  { id: "emails", page: "account", anchor: "emails", labelKey: "settings.account.emails", when: (ctx) => desk(ctx) && ctx.updatesConsent, synonyms: ["newsletter", "product updates", "email updates"] },
  { id: "plan", page: "plan", anchor: "plan", labelKey: "settings.page.plan", topFor: ["billing", "subscription", "invoice", "receipt", "payment", "card", "upgrade", "plan", "trial", "cancel", "cancel plan", "cancel subscription", "cancel trial", "unsubscribe", "refund"], synonyms: ["usage & billing", "manage subscription"] },
  { id: "together", page: "plan", anchor: "together", labelKey: "together.switch.title", sectionKey: "settings.page.plan", when: (ctx) => desk(ctx) && ctx.together === true, synonyms: ["together", "one list", "both places", "cloud bots", "sidebar"] },
  { id: "this-week", page: "plan", anchor: "this-week", labelKey: "settings.plan.thisWeek", sectionKey: "settings.page.plan", when: (ctx) => desk(ctx) && ctx.weeklyUsage, synonyms: ["usage", "weekly", "limits", "cloud desktop hours", "voice replies"] },
  { id: "updates", page: "app", anchor: "updates", labelKey: "settings.updates.title", when: (ctx) => ctx.desktop, synonyms: ["update", "version", "check for updates", "release"] },
  { id: "your-computers", page: "app", anchor: "your-computers", advanced: true, labelKey: "settings.app.computers", when: desk, synonyms: ["servers", "connect to a server", "environments", "switch"] },
  { id: "help", page: "app", anchor: "help", labelKey: "sidebar.menu.helpShort", synonyms: ["help center", "feedback"] },
  { id: "tour", page: "app", anchor: "tour", labelKey: "settings.welcome.appTour", sectionKey: "sidebar.menu.helpShort", when: (ctx) => !ctx.client && !ctx.team, synonyms: ["tour", "welcome tour"] },
  { id: "diagnostics", page: "app", anchor: "diagnostics", labelKey: "settings.app.diagnostics", sectionKey: "sidebar.menu.helpShort", when: desk, synonyms: ["diagnostics", "logs"] },
  { id: "start-over", page: "app", anchor: "start-over", labelKey: "settings.startOver.group", when: desk, synonyms: ["reset", "delete everything", "factory reset", "uninstall", "clean install"] },
  { id: "language", page: "general", anchor: "language", labelKey: "settings.language.title", synonyms: ["language", "translate", "bahasa"] },
  { id: "send-key", page: "general", anchor: "send-key", labelKey: "settings.sendKey.title", synonyms: ["send key", "enter", "return", "shift+enter", "new line", "keyboard"] },
  { id: "talk", page: "general", anchor: "talk", labelKey: "settings.search.talk", when: (ctx) => desk(ctx) && ctx.here && ctx.talkShortcut === true, topFor: ["voice", "microphone", "mic", "dictation", "talk"] },
  { id: "notifications", page: "general", anchor: "notifications", labelKey: "notifications.title", topFor: ["notifications", "notify", "alerts", "sounds"], synonyms: ["mute", "silent", "chime"] },
  { id: "startup", page: "general", anchor: "startup", labelKey: "settings.general.startup", when: desk, synonyms: ["open at login", "startup", "launch"] },
  { id: "analytics", page: "general", anchor: "privacy", labelKey: "settings.general.privacy", synonyms: ["analytics", "usage analytics", "privacy", "telemetry"] },
  { id: "advanced-mode", page: "appearance", anchor: "view", labelKey: "settings.interfaceMode.title", topFor: ["view", "simple", "advanced", "panel", "simple mode", "advanced mode", "panel mode", "tampilan"], synonyms: ["compare views", "more settings", "chat preview", "interface mode"] },
  { id: "glance", page: "appearance", anchor: "glance", labelKey: "settings.glanceSwitch.title", sectionKey: "settings.appearance.look", when: (ctx) => desk(ctx) && ctx.glance, synonyms: ["glance", "tray", "bot activity"] },
  { id: "desk-strip", page: "appearance", anchor: "desk-strip", labelKey: "settings.deskStrip.title", sectionKey: "settings.appearance.look", when: (ctx) => desk(ctx) && ctx.deskStrip, synonyms: ["always on top", "agent dock", "strip", "floating bots"] },
  { id: "light-dark", page: "appearance", anchor: "look", labelKey: "settings.theme.lightOrDark", topFor: ["dark mode", "night mode", "light mode"], synonyms: ["dark", "light", "system"] },
  { id: "theme", page: "appearance", anchor: "look", labelKey: "settings.theme.title", synonyms: ["skin", "looks", "themes"] },
  { id: "bubbles", page: "appearance", anchor: "bubbles", labelKey: "settings.userBubbles.simpleTitle", synonyms: ["message color", "my messages", "bubbles"] },
  { id: "text-size", page: "appearance", anchor: "text-size", labelKey: "settings.textSize.title", when: (ctx) => desk(ctx) && ctx.textSize !== false, topFor: ["text size", "font size"], synonyms: ["zoom", "bigger text", "larger text", "smaller text"] },
  { id: "tool-calls", page: "appearance", anchor: "tool-calls", labelKey: "settings.toolCalls.title", sectionKey: "settings.appearance.chat", when: notClient, synonyms: ["tool calls"] },
  { id: "run-card", page: "appearance", anchor: "run-card", labelKey: "settings.runCard.rowTitle", sectionKey: "settings.appearance.chat", advanced: true, synonyms: ["this run", "run card"] },
  { id: "font", page: "appearance", anchor: "font", labelKey: "settings.font.title", sectionKey: "settings.appearance.chat", advanced: true, topFor: ["font", "typeface"] },
  { id: "chat-width", page: "appearance", anchor: "chat-width", labelKey: "settings.chatWidth.title", sectionKey: "settings.appearance.chat", advanced: true, topFor: ["chat width"] },
  { id: "pinned-panels", page: "appearance", anchor: "pinned-panels", labelKey: "webPanels.settings.title", advanced: true, topFor: ["pinned panels", "web panels"] },
  { id: "layout", page: "appearance", anchor: "appearance", labelKey: "settings.appearance.layout", advanced: true, synonyms: ["show your computers", "rail", "window frame", "title bar", "threads", "tools layout", "pinned", "circles", "universal pins"] },
  { id: "apps", page: "overview", labelKey: "settings.search.apps", jump: "apps", synonyms: ["apps", "gmail", "slack", "calendar", "notion", "connect app", "integrations", "treg", "twitter", "x twitter"] },
  { id: "bot-settings", page: "overview", labelKey: "settings.search.bot", jump: "bot", synonyms: ["approvals", "safety", "routines", "memory", "bot's notifications"] },
  { id: "shortcuts", page: "app", labelKey: "sidebar.menu.shortcuts", jump: "shortcuts", synonyms: ["keyboard shortcuts", "hotkeys", "cheat sheet"] },
];

export interface SearchHit {
  entry: SettingsIndexEntry;
  resolvedLabel?: string;
  /** the row exists only on another place on the rail */
  elsewhere: boolean;
  score: number;
  /** The destination needs the additional controls on that page. */
  advanced?: boolean;
}

const PAGE_TOP: Partial<Record<SettingsPageId, readonly string[]>> = {
  phone: ["phone", "phones", "pair", "pairing", "qr", "phone pairing", "mobile"],
};

const LOCAL_ONLY_WORDS = ["wifi", "wi-fi", "lan", "local network", "tailscale"];

const norm = (text: string) => text.toLocaleLowerCase().replace(/\s+/g, " ").trim();

function score(query: string, label: string, words: readonly string[], topFor: readonly string[]): number {
  if (topFor.includes(query)) return 100;
  const title = norm(label);
  if (title === query) return 90;
  if (title.startsWith(query)) return 80;
  if (title.split(/[\s,·&/]+/).some((word) => word.startsWith(query))) return 70;
  if (query.split(" ").every((part) => title.includes(part))) return 60;
  if (words.some((word) => word === query)) return 50;
  if (words.some((word) => word.startsWith(query) || (query.length > 3 && word.includes(query)))) return 40;
  return 0;
}

export function canSearchSettingsPage(page: SettingsPageId, ctx: SettingsContext): boolean {
  return !ctx.adminDenied || (page !== "ai" && page !== "usage" && page !== "transfer");
}

/** Search over pages and rows. Rows that can't exist on this place but can on another place on the rail come back
 * marked `elsewhere`; with one place there are none. */
export function searchSettings(rawQuery: string, ctx: SettingsContext, label: (entry: SettingsIndexEntry) => string,
  pageLabel: (page: SettingsPage) => string): SearchHit[] {
  const query = norm(rawQuery);
  if (!query) return [];
  const hits: SearchHit[] = [];
  // Search finds everything Advanced mode would show; what Simple leaves out comes back marked `advanced`.
  const every = { ...ctx, advanced: true };
  const simpleHides = (page: SettingsPageId) => !pageById(page).when(ctx);
  for (const page of visiblePages(every)) {
    if (!canSearchSettingsPage(page.id, ctx)) continue;
    // A place with no Same Wi-Fi of its own doesn't offer its phone page for "wifi": This computer's row does.
    if (page.id === "phone" && !ctx.here && LOCAL_ONLY_WORDS.includes(query)) continue;
    // A page named by the word itself ("phone", "pair") comes before its own rows.
    const top = PAGE_TOP[page.id] ?? [];
    const value = top.includes(query) ? 101 : score(query, pageLabel(page), page.synonyms, []) - 1;
    if (value > 0) hits.push({ entry: { id: `page:${page.id}`, page: page.id, labelKey: page.labelKey }, elsewhere: false, score: value, advanced: simpleHides(page.id) || undefined });
  }
  for (const entry of SETTINGS_INDEX) {
    if (ctx.macAppStore && ["apps", "backup-model", "account-rotation", "routing", "images", "tool-time"].includes(entry.id)) continue;
    if (!canSearchSettingsPage(entry.page, ctx)) continue;
    const resolvedLabel = label(entry);
    const value = score(query, resolvedLabel, entry.synonyms ?? [], entry.topFor ?? []);
    if (!value) continue;
    const pageHere = pageById(entry.page).when(every);
    const here = pageHere && (entry.when?.(every) ?? true);
    const advanced = !ctx.advanced && (Boolean(entry.advanced) || simpleHides(entry.page));
    if (here) hits.push({ entry, resolvedLabel, elsewhere: false, score: value, advanced: advanced || undefined });
    else if (ctx.places && ctx.desktop && entry.when === hereOnly && !ctx.here) hits.push({ entry, elsewhere: true, score: value });
  }
  const seen = new Set<string>();
  return hits
    .sort((a, b) => Number(a.elsewhere) - Number(b.elsewhere) || b.score - a.score)
    .filter((hit) => {
      const key = `${hit.elsewhere}:${hit.entry.page}:${hit.entry.anchor ?? ""}:${hit.entry.labelKey}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
