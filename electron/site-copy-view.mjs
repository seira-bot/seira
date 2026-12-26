// The words of each step of a copy of signed-in sites (site-copy-flow.mjs), ready to draw. The window's page writes none.
import { MAX_SITES } from "./site-copy-flow.mjs";

const TOO_MUCH = "native.siteCopy.problem.tooMuch";
const PREPARE = "native.siteCopy.problem.prepare";
const ANSWER = "native.siteCopy.problem.badAnswer";
const SITES_GONE = "native.siteCopy.problem.sitesGone";
const OWNER = "native.siteCopy.problem.notOwner";
const SIGNED_OUT = "native.home.signedOut";
/** More bots than this in one browser are counted beside a choice. The consent screen names every one. */
const SHARED_NAMED = 5;
/** One text for every `problem` of site-copy-sender.mjs, its reader, readCopyServer and the flow. */
export const PROBLEMS = Object.freeze({
  platform: "native.siteCopy.problem.platform",
  unknownServer: "native.siteCopy.problem.unknownServer",
  notHttps: "native.siteCopy.problem.notHttps",
  certificate: "native.siteCopy.problem.certificate",
  unreachable: "native.siteCopy.problem.unreachable",
  signedOut: SIGNED_OUT,
  notOwner: OWNER,
  oldServer: "native.home.updateServer",
  httpsUnseen: "native.siteCopy.problem.httpsUnseen",
  newBrowser: "native.siteCopy.problem.newBrowser",
  browserOff: "native.siteCopy.problem.browserOff",
  noBot: "native.siteCopy.problem.noBot",
  longList: "native.siteCopy.problem.longList",
  noProfile: "native.siteCopy.problem.noProfile",
  gone: "native.siteCopy.problem.gone",
  browser: "native.siteCopy.problem.browser",
  failed: "native.siteCopy.problem.failed",
  closed: "native.siteCopy.problem.closed",
  shape: PREPARE,
  otherSite: PREPARE,
  tooMany: TOO_MUCH,
  tooLarge: TOO_MUCH,
  badSite: SITES_GONE,
  sensitive: "native.siteCopy.problem.sensitive",
  nothing: "native.siteCopy.problem.nothing",
  badKey: ANSWER,
  badAnswer: ANSWER,
  changed: "native.siteCopy.problem.changed",
  expired: "native.siteCopy.problem.expired",
  notReceived: "native.siteCopy.problem.notReceived",
  refused: "native.siteCopy.problem.refused",
  unconfirmed: "native.siteCopy.problem.unconfirmed",
});
/** A refusal with a reason to name. Any other names its code. */
const REFUSED = Object.freeze({ 401: SIGNED_OUT, 403: OWNER, 413: TOO_MUCH });
const CHANGED = Object.freeze({
  server: "native.siteCopy.changed.server",
  profile: "native.siteCopy.changed.profile",
  bot: "native.siteCopy.changed.bot",
  bots: "native.siteCopy.changed.bots",
  box: "native.siteCopy.changed.box",
  sites: "native.siteCopy.changed.sites",
});

/** @param {any} state @param {{ t(key: string, params?: Record<string, string | number>): string, listFormat(names: string[]): string, intlTag(): string }} text */
export function siteCopyView(state, text) {
  const { t } = text;
  const server = state.server?.name ?? "", address = state.server?.origin ?? "";
  const names = (bots) => text.listFormat(bots.map(({ name }) => name));
  const sharing = ({ id, shared }) => (shared.length === 1 ? null : shared.length > SHARED_NAMED ? t("native.siteCopy.choose.sharedMany", { count: shared.length - 1 })
    : t("native.siteCopy.choose.shared", { bots: names(shared.filter((bot) => bot.id !== id)) }));
  const counted = (count, one, other, more = {}) => t(count === 1 ? one : other, { count, ...more });
  const trouble = ({ problem, status, message, bot }) => t((problem === "refused" && REFUSED[status]) || PROBLEMS[problem] || PROBLEMS.failed,
    { server, name: server, address, bot: bot?.name ?? "", status: status ?? "", reason: message ?? "" });
  const notice = state.notice ? trouble(state.notice) : null;
  const cancel = t("native.common.cancel"), close = t("native.common.close"), back = t("settings.sites.import.back");

  const steps = {
    loading: () => ({ title: t("native.siteCopy.window"), lines: [t("native.siteCopy.checking", { server })], buttons: { close: cancel } }),
    choose: () => ({
      title: t("native.siteCopy.choose.title", { server }), lead: t("native.siteCopy.choose.lead", { server }), notice, busy: state.busy,
      from: { label: t("native.siteCopy.choose.from"), rows: state.profiles.map(({ id, name, browserName, lastUsed }) => ({
        value: id, name, aside: lastUsed ? `${browserName} · ${t("settings.sites.import.lastUsed")}` : browserName, checked: id === state.profile })) },
      to: { label: t("native.siteCopy.choose.to", { server }), foot: state.facts.leftOut ? t("native.siteCopy.choose.leftOut") : null, rows: state.facts.bots.map((bot) => ({
        value: bot.id, name: bot.name, checked: bot.id === state.bot, note: sharing(bot) })) },
      buttons: { close: cancel, next: t(state.busy ? "settings.sites.import.working" : "settings.sites.import.continue") },
    }),
    sites: () => ({
      title: t("native.siteCopy.sites.title"), notice, max: MAX_SITES,
      lead: state.sites.length ? t("native.siteCopy.sites.lead", { profile: state.source.name }) : t("settings.sites.import.empty"),
      search: t("settings.sites.import.search"), noMatch: t("settings.sites.import.noMatch"),
      foot: state.sites.some(({ refused }) => refused) ? t("native.siteCopy.sites.refused") : null,
      // The sites that can't be chosen come last.
      rows: [...state.sites].sort((a, b) => Number(Boolean(a.refused)) - Number(Boolean(b.refused))).map(({ site, refused }) => ({
        value: site, name: site, off: Boolean(refused), checked: state.chosen.includes(site), aside: refused ? t(`settings.sites.import.kind.${refused}`) : null })),
      count: { none: t("native.siteCopy.sites.none"), one: t("native.siteCopy.sites.countOne"), other: t("native.siteCopy.sites.count"), max: t("native.siteCopy.sites.max", { count: MAX_SITES }) },
      buttons: { back, close: cancel, next: t("settings.sites.import.continue") },
    }),
    consent: () => {
      const { terms: { bot, profile, boxed, sites } } = state, { host } = new URL(address);
      return {
        title: counted(sites.length, "native.siteCopy.consent.titleOne", "native.siteCopy.consent.title", { server }),
        notice: state.changed.length ? t("native.siteCopy.consent.changed", { what: text.listFormat(state.changed.map((what) => t(CHANGED[what]))) }) : null,
        facts: [
          { label: t("native.siteCopy.consent.from"), value: t("native.siteCopy.consent.fromValue", { profile: profile.name, browser: profile.browserName }) },
          { label: t("native.siteCopy.consent.to"), value: t("native.siteCopy.consent.toValue", { bot: bot.name, server, host }) },
          { label: t("native.siteCopy.consent.bots"), value: names(bot.shared) },
          { label: t("native.siteCopy.consent.sites"), items: sites },
        ],
        // The host, because the server chose its name.
        warnings: [t("native.siteCopy.consent.control", { host }), ...(boxed ? [] : [t("native.siteCopy.consent.unboxed", { server })])],
        buttons: { back, close: cancel, next: counted(sites.length, "native.siteCopy.consent.copyOne", "native.siteCopy.consent.copy") },
      };
    },
    copying: () => ({ title: t("native.siteCopy.copying.title", { server }), lines: [t("native.siteCopy.copying.lead")], buttons: { close: cancel } }),
    done: () => {
      const { terms: { bot, sites }, result } = state, all = result.sites === sites.length;
      return {
        title: all ? counted(result.sites, "native.siteCopy.done.titleOne", "native.siteCopy.done.title", { server }) : t("native.siteCopy.done.titleSome", { count: result.sites, total: sites.length, server }),
        lines: [
          ...(result.skipped > 0 ? [counted(result.skipped, "native.siteCopy.done.skippedOne", "native.siteCopy.done.skipped")] : []),
          t("native.siteCopy.done.notSignedIn", { bot: bot.name }), t("native.siteCopy.done.signOut", { bot: bot.name, server }),
        ],
        primary: "close", buttons: { close },
      };
    },
    stopped: () => {
      const maybe = state.problem === "unconfirmed";
      // Look there first: starting over is not the next step while the copy may have arrived.
      return { title: t(maybe ? "native.siteCopy.stopped.maybe" : "native.siteCopy.stopped.title"), lines: [trouble(state)], primary: maybe ? "close" : "again", buttons: { close, again: t("native.siteCopy.again") } };
    },
  };
  return { step: state.step, lang: text.intlTag(), ...steps[state.step]() };
}
