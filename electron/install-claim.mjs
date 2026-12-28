import { announcedOrigin, pairingLink, parseSeiraLine } from "./vps-install.mjs";

export const INSTALL_SCRIPT_URL = "https://raw.githubusercontent.com/seira-bot/seira/main/deploy/install.sh";
export const POLL_MS = 2_000;
export const SLOW_POLL_MS = 10_000;
export const SLOW_AFTER_ERRORS = 3;

const TOKEN = /^sic_[A-Za-z0-9_-]{43}$/;
const CLAIM_ID = /^icl_[A-Za-z0-9_-]{1,64}$/;
const STATUSES = ["waiting", "signed_in", "done", "expired", "revoked"];
const ENDED = ["done", "expired", "revoked"];
const EVENT_CHANNEL = "server-install:claim-event";

const INSTALL_CLAIM_WRAPPER = [
  'IFS= read -r claim || exit 1;',
  'installer=$(curl -fsSL "$1") || exit 1;',
  'case "$installer" in',
  '*"# seira-install-claim-stdin-v1"*) ;;',
  '*) printf "%s\\n" "This installer does not support install claims. Try again later." >&2; exit 1;;',
  'esac;',
  'printf "%s\\n" "$claim" "$installer" | sudo sh -s -- --tunnel',
].join(" ");

// The paste shell passes the token to the wrapper on stdin. The wrapper checks the installer before it calls sudo.
export const claimCommand = (token) =>
  `printf '%s\\n' 'SEIRA_CLAIM_TOKEN=${token}' | sh -c '${INSTALL_CLAIM_WRAPPER}' sh ${INSTALL_SCRIPT_URL}`;

const failureReason = (status) => (status === 401 ? "signedOut" : status === 501 || status === 404 ? "unsupported" : status === 429 ? "busy" : "failed");

/**
 * One open install claim: creates it, follows the installer's progress from Seira Cloud and connects to the server.
 * The claim token and the lines it carries never leave this module except as the command and parsed events.
 * `request({ method, path, signal })` resolves `{ status, data? }` and rejects on a network error; `path` follows
 * `install-claims`.
 */
export function createInstallClaim({ request, emit, addServer, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let id = null, cursor = 0, status = null, timer = null, errors = 0, stopped = true, generation = 0;
  let controller = new AbortController();
  let announced = "", lastStep = null, paired = false, noLink = null;
  const checks = [];

  const stopPolling = () => { stopped = true; if (timer !== null) clearTimer(timer); timer = null; };
  const schedule = (delay) => {
    if (stopped) return;
    timer = setTimer(() => { timer = null; void tick(); }, delay);
    timer?.unref?.();
  };
  const setStatus = (next) => {
    if (next === status) return;
    status = next;
    emit({ type: "claimStatus", status: next });
  };

  async function connect(url) {
    const link = pairingLink(url, announced);
    let ok = false;
    if (link) { try { const outcome = await addServer(link); ok = outcome === true || outcome === undefined || (typeof outcome === "object" && outcome?.outcome === "connected"); } catch { ok = false; } }
    return ok;
  }

  async function handleLine(line) {
    if (typeof line !== "string" || line.length > 1000) return;
    const event = parseSeiraLine(line);
    if (!event) return;
    if (event.type === "check") {
      checks.push({ id: event.id, level: event.level, sentence: event.sentence });
      emit({ type: "check", id: event.id, level: event.level, sentence: event.sentence });
    } else if (event.type === "checks") emit({ type: "checks", result: event.result, items: checks.slice() });
    else if (event.type === "step") {
      if (event.state === "start") lastStep = event.id;
      if (event.state === "fail" && event.id === "pair") noLink = { sentence: event.sentence || null };
      emit({ type: "step", id: event.id, state: event.state, sentence: event.sentence || null });
    } else if (event.type === "address") announced = event.url;
    else if (event.type === "pair" && !paired) {
      paired = true;
      if (await connect(event.url)) { stopPolling(); setStatus("done"); emit({ type: "connected" }); }
      else { stopPolling(); emit({ type: "failed", reason: "pairFailed", step: "pair", sentence: null }); }
    } else if (event.type === "fail") {
      stopPolling();
      emit({ type: "failed", reason: "installer", step: lastStep, sentence: event.sentence || null });
    }
  }

  async function tick() {
    if (stopped) return;
    const mine = generation;
    let answer;
    try { answer = await request({ method: "GET", path: `/${id}?after=${cursor}`, signal: controller.signal }); }
    catch {
      if (stopped || mine !== generation) return;
      errors += 1;
      schedule(errors >= SLOW_AFTER_ERRORS ? SLOW_POLL_MS : POLL_MS);
      return;
    }
    if (stopped || mine !== generation) return;
    if (answer.status === 404) { stopPolling(); setStatus("revoked"); return; }
    if (answer.status === 401) { stopPolling(); emit({ type: "claimStatus", status: "signed_out" }); return; }
    const data = answer.data;
    const next = data?.claim?.status;
    if (answer.status !== 200 || !STATUSES.includes(next) || !Array.isArray(data.events)) {
      errors += 1;
      schedule(errors >= SLOW_AFTER_ERRORS ? SLOW_POLL_MS : POLL_MS);
      return;
    }
    errors = 0;
    setStatus(next);
    let advanced = 0;
    for (const item of data.events) {
      if (stopped || mine !== generation) return;
      if (!Number.isSafeInteger(item?.seq) || item.seq <= cursor) continue;
      cursor = item.seq;
      advanced += 1;
      await handleLine(item.line);
    }
    if (stopped || mine !== generation) return;
    if (Number.isSafeInteger(data.next) && data.next > cursor) cursor = data.next;
    if (ENDED.includes(next)) {
      stopPolling();
      if (next === "done" && !paired) {
        const address = announcedOrigin(announced);
        emit(noLink && address ? { type: "installed", address, ...noLink } : { type: "failed", reason: "pairFailed", step: "pair", sentence: null });
      }
      return;
    }
    schedule(advanced >= 200 ? 1 : POLL_MS);
  }

  return {
    async start() {
      await this.cancel();
      generation += 1; cursor = 0; status = null; errors = 0; announced = ""; lastStep = null; paired = false; noLink = null; checks.length = 0;
      controller = new AbortController();
      let answer;
      try { answer = await request({ method: "POST", path: "", signal: controller.signal }); } catch { return { ok: false, reason: "failed" }; }
      const claim = answer.data?.claim, token = answer.data?.token;
      if (answer.status !== 200 || !CLAIM_ID.test(String(claim?.id)) || !TOKEN.test(String(token)) || !Number.isFinite(claim?.expiresAt)) {
        return { ok: false, reason: failureReason(answer.status === 200 ? 0 : answer.status) };
      }
      id = claim.id;
      status = STATUSES.includes(claim.status) ? claim.status : "waiting";
      stopped = false;
      schedule(POLL_MS);
      return { ok: true, command: claimCommand(token), expiresAt: claim.expiresAt };
    },

    async cancel() {
      const open = id;
      const revoke = open !== null && status !== "done";
      stopPolling();
      generation += 1;
      controller.abort();
      id = null;
      if (!revoke) return;
      try { await request({ method: "DELETE", path: `/${open}`, signal: AbortSignal.timeout(10_000) }); } catch { /* the claim ends by itself */ }
    },

    open: () => id !== null && !stopped,
  };
}

/** The page's side: one claim at a time, tied to the page that asked for it. */
export function installInstallClaim({ ipcMain, guard, account, add }) {
  let active = null;
  const request = async ({ method, path, signal }) => {
    const client = account();
    if (!client?.installClaim) return { status: 401 };
    return client.installClaim(method, path, signal);
  };
  const end = async () => {
    const current = active;
    active = null;
    current?.unwatch();
    await current?.claim.cancel();
  };
  ipcMain.handle("server-install:claim-start", guard(async (event) => {
    await end();
    const sender = event.sender;
    const claim = createInstallClaim({
      request,
      emit: (message) => { if (!sender.isDestroyed()) sender.send(EVENT_CHANNEL, message); },
      addServer: add,
    });
    const stop = () => { if (active?.claim === claim) void end(); else void claim.cancel(); };
    const navigated = (details, _url, _inPlace, isMainFrame) => { if ((details?.isMainFrame ?? isMainFrame) !== false) stop(); };
    sender.once("destroyed", stop);
    sender.on?.("did-start-navigation", navigated);
    const unwatch = () => {
      sender.removeListener?.("destroyed", stop);
      sender.removeListener?.("did-start-navigation", navigated);
    };
    active = { claim, unwatch };
    return claim.start();
  }));
  ipcMain.handle("server-install:claim-cancel", guard(async () => { await end(); return true; }));
}
