// "Create a server for me": makes a server at a cloud provider with the person's API token, then installs on it with
// the same SSH session as "Install on my server". The token, the one-time SSH key and the server's host key live only
// in this session's fields. The host key is made here and handed to the new server through cloud-init, so the first
// connection is checked against it instead of asking the person to trust a fingerprint.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import net from "node:net";
import { fingerprint } from "./vps-install-hosts.mjs";

export const HETZNER_API = "https://api.hetzner.cloud/v1";
const NEED = { cores: 2, memory: 4, disk: 20 };
const IMAGE = "ubuntu-24.04";
const CALL_MS = 30_000;

export class CreateFailure extends Error {
  constructor(reason, sentence = null) {
    super(reason);
    this.reason = reason;
    this.sentence = sentence;
  }
}

const sshString = (value) => {
  const body = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
};

/** An ed25519 pair as OpenSSH text, and the public key's fingerprint in the form the install session pins. */
export function makeKeyPair() {
  // ssh2 1.17.0 generateKeyPairSync("ed25519") drops a leading zero byte of the public key (1 key in 256), and its
  // parseKey then refuses the pair, so the OpenSSH text is written here from Node's raw key.
  const pair = generateKeyPairSync("ed25519");
  const publicRaw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url");
  const seed = Buffer.from(pair.privateKey.export({ format: "jwk" }).d, "base64url");
  const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(publicRaw)]);
  const check = randomBytes(4);
  const secret = Buffer.concat([check, check, blob, sshString(Buffer.concat([seed, publicRaw])), sshString("")]);
  const padding = Buffer.from(Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, index) => index + 1));
  const count = Buffer.alloc(4);
  count.writeUInt32BE(1);
  const body = Buffer.concat([Buffer.from("openssh-key-v1\0"), sshString("none"), sshString("none"), sshString(""), count,
    sshString(blob), sshString(Buffer.concat([secret, padding]))]);
  const armor = "OPENSSH PRIVATE KEY";
  const privateKey = `-----BEGIN ${armor}-----\n${body.toString("base64").replace(/.{1,70}/g, "$&\n")}-----END ${armor}-----\n`;
  return { privateKey, publicKey: `ssh-ed25519 ${blob.toString("base64")}`, fingerprint: fingerprint(blob) };
}

/** cloud-init for the new server: it starts with the given host key, so the app knows it before connecting. */
export function cloudInit(hostKey) {
  const indent = (text) => text.trim().split("\n").map((line) => `    ${line}`).join("\n");
  return `#cloud-config
ssh_deletekeys: true
ssh_genkeytypes: []
ssh_keys:
  ed25519_private: |
${indent(hostKey.privateKey)}
  ed25519_public: ${hostKey.publicKey.trim()}
`;
}

/** The provider's API, reduced to what this flow needs. Errors come back as a CreateFailure the page words itself. */
export function hetzner({ token, fetchImpl = fetch, base = HETZNER_API }) {
  async function call(method, route, body) {
    let response;
    try {
      response = await fetchImpl(`${base}${route}`, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(CALL_MS),
      });
    } catch { throw new CreateFailure("providerUnreachable"); }
    const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
    if (response.ok) return data;
    const code = data?.error?.code;
    if (response.status === 401 || code === "unauthorized") throw new CreateFailure("token");
    if (response.status === 403 || code === "forbidden") throw new CreateFailure("tokenReadOnly");
    if (code === "resource_limit_exceeded") throw new CreateFailure("limit");
    if (code === "resource_unavailable" || code === "placement_error") throw new CreateFailure("unavailable");
    throw new CreateFailure("provider", typeof data?.error?.message === "string" ? data.error.message.slice(0, 300) : null);
  }

  return {
    /** Locations, and the plans that meet the installer's needs, cheapest first, with their monthly price per location. */
    async plans() {
      const [types, places] = await Promise.all([call("GET", "/server_types?per_page=50"), call("GET", "/locations?per_page=50")]);
      const locations = (places.locations ?? []).map((item) => ({ name: String(item.name), city: String(item.city ?? item.name), country: String(item.country ?? "") }));
      const plans = (types.server_types ?? [])
        .filter((item) => !item.deprecation && !item.deprecated && item.cores >= NEED.cores && item.memory >= NEED.memory && item.disk >= NEED.disk)
        .map((item) => ({
          name: String(item.name), cores: item.cores, memory: item.memory, disk: item.disk, architecture: item.architecture === "arm" ? "arm" : "x86",
          prices: Object.fromEntries((item.prices ?? []).map((price) => [String(price.location), String(price.price_monthly?.gross ?? "")]).filter(([, gross]) => gross)),
        }))
        .filter((item) => Object.keys(item.prices).length);
      const cheapest = (item) => Math.min(...Object.values(item.prices).map(Number));
      plans.sort((a, b) => cheapest(a) - cheapest(b));
      return { locations: locations.filter((place) => plans.some((plan) => place.name in plan.prices)), plans };
    },
    async addKey(name, publicKey) { return (await call("POST", "/ssh_keys", { name, public_key: publicKey })).ssh_key.id; },
    async removeKey(id) { await call("DELETE", `/ssh_keys/${encodeURIComponent(id)}`); },
    async createServer({ name, plan, location, keyId, userData }) {
      const made = await call("POST", "/servers", { name, server_type: plan, location, image: IMAGE, ssh_keys: [keyId], user_data: userData, start_after_create: true });
      return { id: made.server.id, name: made.server.name };
    },
    async server(id) {
      const found = (await call("GET", `/servers/${encodeURIComponent(id)}`)).server;
      return { status: found?.status, ip: found?.public_net?.ipv4?.ip ?? null };
    },
    async removeServer(id) { await call("DELETE", `/servers/${encodeURIComponent(id)}`); },
  };
}

function portOpen(host, port, ms) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(ms, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const RETRYABLE = new Set(["unreachable", "timeout", "hostKeyChanged", "dropped"]);

/**
 * One "create a server for me" run. `startInstall(request)` begins the install session on the new server and returns
 * that session; its events come to `onInstallEvent`, which returns false for a failure this run will try again.
 * @param {{
 *   api: ReturnType<typeof hetzner>,
 *   emit(event: { type: string, [key: string]: unknown }): void,
 *   startInstall(request: object, onEvent: (event: any) => boolean): any,
 *   sshPort?: number, waitMs?: number, pollMs?: number, tries?: number, hostOf?: (ip: string) => string,
 *   keyPairs?: () => [ReturnType<typeof makeKeyPair>, ReturnType<typeof makeKeyPair>],
 * }} deps
 */
export function createCloudRun({ api, emit, startInstall, sshPort = 22, waitMs = 300_000, pollMs = 3_000, tries = 5, hostOf = (ip) => ip,
  keyPairs = () => [makeKeyPair(), makeKeyPair()] }) {
  let server = null, session = null, cancelled = false, installing = false, creating = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(check) {
    const end = Date.now() + waitMs;
    while (!cancelled && Date.now() < end) {
      const found = await check();
      if (found) return found;
      await sleep(pollMs);
    }
    if (cancelled) return null;
    throw new CreateFailure("bootTimeout");
  }

  function failed(error) {
    const failure = error instanceof CreateFailure ? error : new CreateFailure("provider");
    emit({ type: "failed", reason: `create.${failure.reason}`, step: null, sentence: failure.sentence, ...(server ? { server: server.name } : {}) });
  }

  return {
    session: () => session,
    serverName: () => server?.name ?? null,

    async start({ plan, location, email }) {
      const [access, hostKey] = keyPairs();
      const label = `seira-${randomBytes(3).toString("hex")}`;
      let keyId = null;
      try {
        emit({ type: "phase", phase: "creating" });
        keyId = await api.addKey(`${label}-install`, access.publicKey);
        if (cancelled) return;
        creating = api.createServer({ name: label, plan, location, keyId, userData: cloudInit(hostKey) });
        server = await creating;
        if (cancelled) return;
        emit({ type: "created", server: server.name });
      } catch (error) {
        if (!cancelled) failed(error);
        return;
      } finally {
        if (keyId !== null) await api.removeKey(keyId).catch(() => {});
      }
      try {
        emit({ type: "phase", phase: "booting" });
        const ip = await waitFor(async () => { const state = await api.server(server.id); return state.status === "running" && state.ip ? state.ip : null; });
        if (!ip) return;
        await waitFor(() => portOpen(hostOf(ip), sshPort, 3_000));
        if (cancelled) return;
        installing = true;
        for (let attempt = 1; attempt <= tries && !cancelled; attempt += 1) {
          let again = false, canRetry = true;
          const ended = new Promise((resolve) => {
            session = startInstall({ address: `${hostOf(ip)}:${sshPort}`, user: "root", email, method: "key", keyBuffer: Buffer.from(access.privateKey),
              hostFingerprint: hostKey.fingerprint, dropAuthorizedKey: access.publicKey.trim().split(/\s+/)[1] }, (event) => {
              if (event.type === "connected" || event.type === "installed") server = null;
              if (event.type === "checks" || (event.type === "phase" && event.phase === "upload")) canRetry = false;
              if (event.type === "failed" && canRetry && attempt < tries && RETRYABLE.has(event.reason) && !cancelled) { again = true; resolve(); return false; }
              if (["failed", "connected", "installed", "cancelled"].includes(event.type)) resolve();
              return true;
            });
          });
          await ended;
          if (!again) return;
          await sleep(pollMs);
        }
      } catch (error) {
        if (!cancelled) failed(error);
      }
    },

    /**
     * Stops the run, waiting for a server being created. A server that never got as far as the install is removed again,
     * since nothing is on it yet. Answers the name of a server that is still at the provider, or null.
     */
    async cancel() {
      cancelled = true;
      if (creating) await creating.catch(() => undefined);
      await session?.cancel();
      if (server && !installing) {
        try { await api.removeServer(server.id); server = null; } catch { /* left for the person to remove */ }
      }
      return server?.name ?? null;
    },

    async removeServer() {
      if (!server) return false;
      try { await api.removeServer(server.id); server = null; return true; } catch { return false; }
    },
  };
}
