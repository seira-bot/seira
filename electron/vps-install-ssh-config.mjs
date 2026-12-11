// What the person's own ~/.ssh/config says about a host they typed: its real address, port, user and key files.
// Only Host blocks are read. Match and Include are skipped, so a host they cover gets the plain defaults.
import os from "node:os";
import path from "node:path";

const glob = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "i");

function matches(patterns, host) {
  let hit = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    if (!glob(negated ? pattern.slice(1) : pattern).test(host)) continue;
    if (negated) return false;
    hit = true;
  }
  return hit;
}

function words(line) {
  const out = [];
  for (const match of line.matchAll(/"([^"]*)"|(\S+)/g)) out.push(match[1] ?? match[2]);
  return out;
}

function expand(file, home) {
  if (file === "~") return home;
  if (file.startsWith("~/")) return path.join(home, file.slice(2));
  return path.isAbsolute(file) ? file : path.join(home, ".ssh", file);
}

/** OpenSSH semantics: the first value of each option wins, and IdentityFile adds up. */
export function resolveSshConfig(text, alias, home = os.homedir()) {
  const found = { hostName: null, port: null, user: null, identityFiles: [] };
  let active = true;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [first, ...rest] = words(line.replace(/^(\S+?)\s*=\s*/, "$1 "));
    const keyword = first.toLowerCase();
    if (keyword === "host") { active = matches(rest, alias); continue; }
    if (keyword === "match") { active = false; continue; }
    if (!active || !rest.length) continue;
    const value = rest[0];
    if (keyword === "hostname" && found.hostName === null) found.hostName = value.replaceAll("%h", alias);
    else if (keyword === "port" && found.port === null && /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535) found.port = Number(value);
    else if (keyword === "user" && found.user === null) found.user = value;
    else if (keyword === "identityfile" && value.toLowerCase() !== "none" && !value.includes("%")) found.identityFiles.push(expand(value, home));
  }
  return found;
}

export function defaultKeyFiles(home = os.homedir()) {
  return ["id_ed25519", "id_ecdsa", "id_rsa"].map((name) => path.join(home, ".ssh", name));
}
