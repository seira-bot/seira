// The fake server that the install flow tests run against: a real ssh2 server in this process whose exec handler runs
// each command with the local shell in a scratch folder, with stub `id`, `sudo` and `docker` first on PATH, and a fake
// bundled installer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInstallSession } from "./vps-install.mjs";
import { createSavedHosts, fingerprint } from "./vps-install-hosts.mjs";

export const SUDO_STUB = `#!/bin/sh
[ "\${FAKE_SUDO:-none}" = tty ] && { echo "sudo: sorry, you must have a tty to run sudo" >&2; exit 1; }
if [ "$1" = "-S" ]; then mode=S; shift; shift; shift; else mode=n; shift; fi
if [ "$mode" = n ]; then
  [ "\${FAKE_SUDO:-none}" = nopass ] || { echo "sudo: a password is required" >&2; exit 1; }
  exec "$@"
fi
[ "\${FAKE_SUDO:-none}" = none ] && { echo "alice is not in the sudoers file." >&2; exit 1; }
IFS= read -r pass
[ "$pass" = "$FAKE_SUDO_PASSWORD" ] || { echo "Sorry, try again." >&2; exit 1; }
[ "$1" = "-v" ] && exit 0
exec "$@"
`;
export const ID_STUB = `#!/bin/sh
if [ "$1" = "-u" ]; then echo "\${FAKE_UID:-0}"; else exec /usr/bin/id "$@"; fi
`;
export const INSTALLER = `#!/bin/sh
echo "$*" >> "$BOX/runs.log"
mode=install; email=""
while [ $# -gt 0 ]; do
  case "$1" in --check) mode=check;; --account-email) shift; email="$1";; esac
  shift
done
if [ "$mode" = check ]; then
  echo "::seira check os ok Debian is supported"
  if [ -f "$BOX/disk-bad" ]; then echo "::seira check disk fix Free up 20 GB of disk space"; echo "::seira checks fix"; exit 1; fi
  echo "::seira check disk ok Plenty of disk space"
  if [ -f "$BOX/leak" ]; then echo "::seira check account ok $(cat "$BOX/leak")"; fi
  if [ -f "$BOX/docker-bad" ]; then echo "::seira check docker-install fix Docker is not installed"; echo "::seira checks fix"; exit 1; fi
  if [ -f "$BOX/untested" ]; then echo "::seira check os fix This server runs Rocky Linux 9"; echo "::seira check apparmor-install fix AppArmor's tools are missing"; echo "::seira checks fix"; exit 1; fi
  if [ -f "$BOX/docker-broken" ]; then echo "::seira check docker fix Docker is stopped"; echo "::seira checks fix"; exit 1; fi
  echo "::seira checks ok"
  exit 0
fi
echo "::seira step docker start"
echo "::seira step docker done"
echo "::seira step signin start"
tries=0
while :; do
  echo "::seira ask code $email"
  IFS= read -r line
  echo "$line" >> "$BOX/stdin.log"
  tries=$((tries + 1))
  [ "$line" = "code 00000000" ] && [ "$tries" -lt 3 ] || break
done
case "$line" in "code "[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;; *) echo "::seira step signin fail The code was not accepted"; echo "::seira fail The code was not accepted"; exit 1;; esac
echo "::seira step signin done"
if [ -f "$BOX/image-fails" ]; then echo "::seira step image start"; echo "::seira step image fail Docker could not pull the image"; echo "::seira fail Docker could not pull the image"; exit 1; fi
if [ -f "$BOX/drop" ]; then sleep 1; fi
tunnel=c-0123456789abcdef0123456789abcdef.example.test
[ -f "$BOX/plain-host" ] && tunnel=abc.example.test
[ -f "$BOX/other-suffix" ] && tunnel=c-0123456789abcdef0123456789abcdef.other.test
echo "::seira address https://$tunnel"
if [ -f "$BOX/no-link" ]; then
  step=pair
  [ -f "$BOX/other-step" ] && step=start
  echo "::seira step $step start"
  echo "::seira step $step fail To sign in as the first admin, open https://$tunnel/pair and sign in with an emailed code as: me@example.com"
  if [ -f "$BOX/no-link-fails" ]; then echo "::seira fail The disk is full"; exit 1; fi
  [ -f "$BOX/no-done" ] || echo "::seira done"
  exit 0
fi
echo "::seira step pair done"
if [ -f "$BOX/other-origin" ]; then echo "::seira pair https://c-fedcba9876543210fedcba9876543210.example.test/pair#code=PAIR-CODE-1"
else echo "::seira pair https://$tunnel/pair#code=PAIR-CODE-1"; fi
echo "::seira done"
`;

const require = createRequire(import.meta.url);
export const { Server, utils } = require("./vendor/ssh2.cjs");
export const here = path.dirname(fileURLToPath(import.meta.url));

// ssh2 1.17.0 writes about one ed25519 public key in 200 with a short length field that its own parser refuses.
export function keyPair(kind, options) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const pair = utils.generateKeyPairSync(kind, options);
    if (typeof utils.parseKey(pair.public)?.getPublicSSH === "function") return pair;
  }
  throw new Error(`no readable ${kind} key after 50 tries`);
}

process.env.SEIRA_TUNNEL_HOST_SUFFIX = ".example.test";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(check, what, ms = 8_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
    await sleep(15);
  }
}

export async function world(options = {}) {
  const root = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seira-vps-"));
  const stub = path.join(root, "bin"), box = path.join(root, "box");
  mkdirSync(stub); mkdirSync(box);
  writeFileSync(path.join(stub, "sudo"), SUDO_STUB, { mode: 0o755 });
  writeFileSync(path.join(stub, "id"), ID_STUB, { mode: 0o755 });
  if (options.uname !== undefined) writeFileSync(path.join(stub, "uname"), options.uname === null ? "#!/bin/sh\necho \"'uname' is not recognized as an internal or external command\" >&2\nexit 1\n" : `#!/bin/sh\necho ${options.uname}\n`, { mode: 0o755 });
  writeFileSync(path.join(stub, "docker"), '#!/bin/sh\necho "docker $*" >> "$BOX/docker.log"\nprintf "Pairing code 654321\\nLink           https://c-0123456789abcdef0123456789abcdef.example.test/pair#code=PAIR-CODE-2\\n"\n', { mode: 0o755 });
  const installer = path.join(root, "install.sh");
  writeFileSync(installer, options.installer ?? INSTALLER);
  const hostKeys = options.hostKeyPair ? [options.hostKeyPair] : (options.hostKeys ?? ["ed25519"]).map((kind) => keyPair(kind, kind === "rsa" ? { bits: 2048 } : kind === "ecdsa" ? { bits: 256 } : undefined));
  const hostBlob = utils.parseKey(hostKeys[0].public).getPublicSSH();
  const log = [];
  const state = { closed: 0, authMethods: [], connections: 0, clients: new Set() };
  const accountKey = options.publicKey ? utils.parseKey(options.publicKey) : null;
  const onClient = (client) => {
    state.connections += 1;
    if (state.refuse) { client.on("error", () => {}); client.end(); return; }
    state.clients.add(client);
    client.on("authentication", (ctx) => {
      state.authMethods.push(ctx.method);
      if (options.otp && ctx.username === (options.login ?? "alice") && ctx.method === "keyboard-interactive") {
        return ctx.prompt([{ prompt: "Password: ", echo: false }], (first) => {
          if (first[0] !== options.password) return ctx.reject();
          return ctx.prompt([{ prompt: "Verification code: ", echo: true }], (second) => (second[0] === options.otp ? ctx.accept() : ctx.reject()));
        });
      }
      if (options.otp) return ctx.reject(["keyboard-interactive"]);
      if (ctx.username === (options.login ?? "alice") && ctx.method === "password" && options.password !== undefined && ctx.password === options.password) return ctx.accept();
      if (ctx.username === (options.login ?? "alice") && ctx.method === "publickey" && accountKey && (ctx.key.algo === accountKey.type || (accountKey.type === "ssh-rsa" && ["rsa-sha2-256", "rsa-sha2-512"].includes(ctx.key.algo))) && timingSafeEqual(ctx.key.data, accountKey.getPublicSSH())) {
        if (!ctx.signature || accountKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      return ctx.reject(["password", "publickey"]);
    });
    client.on("error", () => {});
    client.on("close", () => { state.closed += 1; state.clients.delete(client); });
    client.on("ready", () => client.on("session", (accept) => {
      const session = accept();
      session.on("exec", (acceptExec, _reject, info) => {
        let command = info.command.replaceAll("/tmp/seira-install", `${box}/seira-install`);
        log.push({ kind: "exec", command: info.command });
        if (options.corruptUpload && command.startsWith("cat > ")) command = `${command}; echo tampered >> ${command.slice(6)}`;
        const stream = acceptExec();
        const child = spawn("sh", ["-c", command], { cwd: box, env: { ...process.env, PATH: `${stub}:${process.env.PATH}`, BOX: box, HOME: box, SEIRA_INSTALL_DIR: `${box}/opt-seira`, FAKE_UID: options.uid ?? "0", FAKE_SUDO: options.sudo ?? "none", FAKE_SUDO_PASSWORD: options.sudoPassword ?? "" } });
        stream.pipe(child.stdin);
        child.stdin.on("error", () => {});
        child.stdout.pipe(stream, { end: false });
        child.stderr.on("data", (chunk) => stream.stderr.write(chunk));
        child.on("close", (code) => { stream.exit(code ?? 1); stream.end(); });
        stream.on("close", () => child.kill("SIGTERM"));
      });
    }));
  };
  let server = new Server({ hostKeys: hostKeys.map((key) => key.private) }, onClient);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const dataDir = path.join(root, "data"), knownHosts = path.join(root, "known_hosts");
  mkdirSync(dataDir);
  return {
    root, box, port, installer, dataDir, knownHosts, log, state, hostBlob,
    address: `127.0.0.1:${port}`,
    fingerprint: fingerprint(hostBlob),
    folders: () => readdirSync(box).filter((name) => name.startsWith("seira-install.")),
    /** The same address answering with another host key, as a server does after its keys are made again. */
    async restart(hostKeyPair) {
      for (const client of state.clients) { client.end(); client._sock?.destroy(); }
      await new Promise((resolve) => server.close(resolve));
      server = new Server({ hostKeys: [hostKeyPair.private] }, onClient);
      await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    },
    async close() {
      for (const folder of readdirSync(box).filter((name) => name.startsWith("seira-install."))) {
        const pid = Number(existsSync(path.join(box, folder, "pid")) ? readFileSync(path.join(box, folder, "pid"), "utf8") : 0);
        if (pid > 1) try { process.kill(-pid, "SIGKILL"); } catch { /* already ended */ }
      }
      for (const client of state.clients) client.end(); await new Promise((resolve) => server.close(resolve)); rmSync(root, { recursive: true, force: true }); },
  };
}

export function harness(w, extra = {}) {
  const events = [], added = [];
  const session = createInstallSession({
    emit: (event) => events.push(event),
    addServer: async (url) => { added.push(url); w.log.push({ kind: "add", closedBefore: w.state.closed }); return { outcome: "connected" }; },
    installer: w.installer, savedHosts: createSavedHosts({ dir: w.dataDir }), knownHostsFile: w.knownHosts, agent: null, ...extra,
  });
  const has = (type) => events.some((event) => event.type === type);
  return { session, events, added, has, wait: (type, ms) => until(() => events.find((event) => event.type === type), () => `${type} (saw ${JSON.stringify(events)}; server saw ${JSON.stringify(w.log)})`, ms) };
}

export const request = (w, extra = {}) => ({ address: w.address, user: "alice", email: "me@example.com", method: "password", password: "pw", ...extra });

export async function toChecks(w, h, extra = {}) {
  void h.session.start(request(w, extra));
  const first = await until(() => h.events.find((event) => ["hostKey", "checks", "failed"].includes(event.type)), "the host key question or the checks");
  if (first.type === "hostKey") assert.equal(h.session.acceptHostKey(), true);
  return h.wait("checks");
}
