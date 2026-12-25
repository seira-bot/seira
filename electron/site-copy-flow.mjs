// One copy of signed-in sites, from the first question to the result. Every list and every choice stays here, in the main
// process: the window draws `state` and asks for one step at a time. What is sent is what the consent screen said, read
// again just before, and a second read never adds anything to it. The server compares it once more right before it writes.

/** SITE_COPY_LIMITS.sites in server/browser/site-copy-rules.ts; site-copy-flow.test.mjs keeps the two equal. */
export const MAX_SITES = 50;
/** The second click of a double click on the step before lands where Copy is. */
export const CONSENT_AFTER_MS = 500;

/** What the person agrees to, piece by piece, so the consent screen can name what changed. */
const AGREED = {
  server: ({ server, serverId }) => [server.name, server.origin, serverId],
  profile: ({ profile }) => [profile.name, profile.browserName],
  bot: ({ bot }) => [bot.name, bot.browser],
  bots: ({ bot }) => bot.shared.map(({ id, name }) => `${id} ${name}`).sort(),
  box: ({ boxed }) => boxed,
  sites: ({ sites }) => sites,
};
/** `told`: what the server says changed, also when it reads as before by now. */
const changesIn = (agreed, now, told) => Object.keys(AGREED).filter((what) => told.includes(what) || JSON.stringify(AGREED[what](agreed)) !== JSON.stringify(AGREED[what](now)));

const has = (list, id) => list.some((entry) => entry.id === id);

/**
 * @param {{
 *   server(): { name: string, origin: string } | null,
 *   open(): any,
 *   read(origin: string): Promise<any>,
 *   show(state: any): void,
 *   now?(): number,
 * }} deps `server()`: the saved server as it is now, null once it was forgotten. `open()`: a new copy to it
 * (site-copy-sender.mjs). `read(origin)`: readCopyServer. `show(state)`: the step to draw, or null once a copy that the
 * person left has ended with nothing sent. `now()`: a clock that never goes back.
 */
export function createSiteCopyFlow({ server, open, read, show, now = () => performance.now() }) {
  let copy = null, state = null, place = server(), turn = 0, askedAt = 0, sending = false, left = false, dead = false;
  // Offered again after Back and Start again. Each new consent screen still asks.
  let picked = { profile: null, bot: null, sites: [] };

  const set = (next) => { state = { ...next, server: place }; show(state); };
  const stop = ({ problem, status = null, message = null }) => {
    copy?.close();
    set({ step: "stopped", problem, status, message, bot: state?.terms?.bot ?? null });
  };

  function choose({ facts, profiles }, notice = null) {
    set({ step: "choose", facts, profiles, notice, busy: false,
      profile: has(profiles, picked.profile) ? picked.profile : profiles[0].id,
      bot: has(facts.bots, picked.bot) ? picked.bot : facts.bots.length === 1 ? facts.bots[0].id : null });
  }

  function pick({ facts, profiles, sites }, notice = null) {
    set({ step: "sites", facts, profiles, sites, notice, source: profiles.find(({ id }) => id === picked.profile),
      chosen: sites.filter(({ site, refused }) => !refused && picked.sites.includes(site)).map(({ site }) => site) });
  }

  const termsOf = ({ facts, profiles }) => ({ server: place, serverId: facts.id, boxed: facts.boxed, sites: picked.sites,
    bot: facts.bots.find(({ id }) => id === picked.bot), profile: profiles.find(({ id }) => id === picked.profile) });

  function consent({ facts, profiles, sites }, changed = []) {
    askedAt = now();
    set({ step: "consent", facts, profiles, sites, terms: termsOf({ facts, profiles }), changed });
  }

  async function begin() {
    const mine = ++turn;
    copy?.close();
    copy = null;
    const saved = server();
    place = saved ?? place;
    set({ step: "loading" });
    if (!saved) return stop({ problem: "unknownServer" });
    const opened = open();
    if (!opened.ok) return stop(opened);
    copy = opened;
    // The server first: a server that can't take a copy is no reason to look at this computer's browsers.
    const facts = await read(opened.origin);
    if (mine !== turn) return;
    if (!facts.ok) return stop(facts);
    const profiles = await opened.profiles();
    if (mine !== turn) return;
    if (!profiles.ok) return stop(profiles);
    if (!profiles.value.length) return stop({ problem: "noProfile" });
    choose({ facts, profiles: profiles.value });
  }

  /** Everything the consent screen said, from where it came. `gone`: its bot or its browser profile is not there any more. */
  async function readAgain() {
    const saved = server();
    if (saved?.origin !== place.origin) return { ok: false, problem: "unknownServer" };
    place = saved;
    const facts = await read(place.origin);
    if (!facts.ok) return facts;
    const profiles = await copy.profiles();
    if (!profiles.ok) return profiles;
    if (!profiles.value.length) return { ok: false, problem: "noProfile" };
    const found = { ok: true, facts, profiles: profiles.value };
    if (!has(facts.bots, picked.bot) || !has(profiles.value, picked.profile)) return { ...found, gone: true };
    const listed = await copy.sites(picked.profile);
    return listed.ok ? { ...found, sites: listed.value.sites, listing: listed.value.listing } : listed;
  }

  /** Reads everything again. Null when it is not as `agreed`, and then the screen says what is so now. */
  async function confirm(agreed, told = []) {
    const mine = turn, found = await readAgain();
    if (mine !== turn) return null;
    if (!found.ok) { stop(found); return null; }
    if (found.gone) { choose(found, { problem: "gone" }); return null; }
    picked.sites = agreed.sites.filter((site) => found.sites.some((entry) => entry.site === site && !entry.refused));
    if (!picked.sites.length) { pick(found, { problem: "badSite" }); return null; }
    const terms = termsOf(found), changed = changesIn(agreed, terms, told);
    if (!changed.length) return { terms, listing: found.listing };
    consent(found, changed);
    return null;
  }

  async function send() {
    if (now() - askedAt < CONSENT_AFTER_MS) return;
    const agreed = state.terms;
    set({ ...state, step: "copying" });
    const confirmed = await confirm(agreed);
    if (!confirmed) return;
    const { terms, listing } = confirmed;
    sending = true;
    const sent = await copy.send({ target: { bot: terms.bot.id }, listing, sites: terms.sites, seen: { bots: terms.bot.shared.map(({ id }) => id), boxed: terms.boxed } });
    sending = false;
    if (left && !sent.ok && sent.problem !== "unconfirmed") return show(null);
    left = false;
    if (sent.ok) return set({ step: "done", terms, result: sent });
    if (sent.problem !== "changed" || dead) return stop(sent);
    // One copy sends once, so the screen that asks again needs a new one.
    const opened = open();
    if (!opened.ok) return stop(opened);
    copy = opened;
    await confirm(terms, sent.changed);
  }

  const steps = {
    choose: {
      async choose({ profile, bot }) {
        const { facts, profiles } = state, mine = turn;
        if (!has(profiles, profile) || !has(facts.bots, bot)) return;
        picked = { profile, bot, sites: profile === picked.profile ? picked.sites : [] };
        set({ ...state, profile, bot, notice: null, busy: true });
        const listed = await copy.sites(profile);
        if (mine !== turn) return;
        if (listed.ok) pick({ facts, profiles, sites: listed.value.sites });
        // One profile that can't be read leaves the others to choose from.
        else if (listed.problem === "browser") choose({ facts, profiles }, listed);
        else stop(listed);
      },
    },
    sites: {
      back: () => choose(state),
      sites({ sites }) {
        const chosen = Array.isArray(sites) ? state.sites.filter(({ site, refused }) => !refused && sites.includes(site)).map(({ site }) => site) : [];
        if (!chosen.length || chosen.length !== sites.length || chosen.length > MAX_SITES) return;
        picked.sites = chosen;
        consent(state);
      },
    },
    consent: { back: () => pick(state), copy: send },
    stopped: { again: begin },
  };

  return {
    begin,
    /** A step the window asks for. One that does not belong to the step on screen does nothing. */
    async act(action) {
      const known = steps[state?.step];
      if (!state?.busy && known && Object.hasOwn(known, action?.do)) await known[action.do](action);
    },
    /** The window is closing: true when it may go. False while the sign-ins may be on their way: the copy is told to stop, and
     * `show` says how it ended, so nobody is left to think that nothing was sent. */
    leave() {
      copy?.close();
      left = sending;
      if (!sending) turn += 1;
      return !sending;
    },
    /** The window's page crashed. True while a copy is under way: it is told to stop, and `show` says how it ended. */
    crashed() {
      if (state?.step !== "copying") return false;
      copy.close();
      dead = true;
      if (!sending) { turn += 1; stop({ problem: "closed" }); }
      return true;
    },
    /** The person opened the window again before that copy ended. */
    returned() { left = false; },
    sending: () => sending,
  };
}
