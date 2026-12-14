import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, renameSync, rmdirSync, statSync, unlinkSync, type Stats } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { dirname } from "node:path";

const RETENTION_MS = 30 * 86_400_000;
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
const TAGGED = new Set([".pytest_cache", ".mypy_cache", ".ruff_cache"]);
const SKIP = new Set(["node_modules", "vendor", "venv", "site-packages", "tools", "engine-homes"]);
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

type Folder = { path: string; via: string; stat: Stats };
type Activity = { busy: boolean; activityAt: number | null };
type CheckedEntry = { name: string; stat: Stats; children?: CheckedEntry[] };

const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const outsideGit = (dir: Folder) => !present(`${dir.via}/.git`) && !present(`${dir.via}/HEAD`);

// Linux exposes the open directory through /proc. Resolve each child relative to that handle, never through a replaceable parent path.
async function withFolder(path: string, device: number, work: (folder: Folder) => Promise<void>): Promise<void> {
  const handle = await open(path, DIR_FLAGS);
  try {
    const stat = await handle.stat();
    if (stat.dev !== device || !stat.isDirectory()) return;
    await work({ path, via: `/proc/self/fd/${handle.fd}`, stat });
  } finally { await handle.close(); }
}

async function hasCacheTag(dir: Folder): Promise<boolean> {
  const path = `${dir.via}/CACHEDIR.TAG`;
  const tag = await lstat(path);
  if (!tag.isFile() || tag.nlink !== 1 || tag.dev !== dir.stat.dev) return false;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(tag, await handle.stat())) return false;
    const prefix = Buffer.alloc(CACHE_TAG.length);
    await handle.read(prefix, 0, prefix.length, 0);
    return prefix.toString() === CACHE_TAG;
  } finally { await handle.close(); }
}

function generatedFile(kind: string, path: string): boolean {
  if (TAGGED.has(kind) && (path === "CACHEDIR.TAG" || path === ".gitignore")) return true;
  switch (kind) {
    case "__pycache__": return /^[^/]+\.(?:cpython|pypy)-[\w-]+(?:\.opt-\d+)?\.pyc$/.test(path);
    case ".pytest_cache": return /^(?:README\.md|v\/cache\/(?:nodeids|lastfailed|stepwise))$/.test(path);
    case ".mypy_cache": return /^\d+\.\d+\/(?:[\w-]+\/)*(?:[\w-]+\.(?:data|meta)\.json|@plugins_snapshot\.json|cache\.db)$/.test(path);
    case ".ruff_cache": return /^[\d.]+\/\d+$/.test(path);
    case ".npm/_cacache": return /^(?:content-v2\/sha512\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{124}|index-v5\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{60})$/.test(path);
    case ".next/cache": return /^(?:webpack\/[\w-]+\/(?:index|\d+)\.pack(?:\.(?:gz|br))?(?:\.old)?|fetch-cache\/[a-f0-9]{64})$/.test(path);
    default: return false;
  }
}

function putBack(moved: string, original: string) {
  if (!present(moved)) return;
  const alternative = `${dirname(original)}/.seira-cache-recovery-${randomUUID()}`;
  renameSync(moved, present(original) ? alternative : original);
}

// Open subfolders remain writable after a rename. Remove only checked files and empty directories.
async function discard(folder: Folder, entries: CheckedEntry[], staging: Folder, ready: () => boolean): Promise<boolean> {
  for (const entry of entries) {
    const path = `${folder.via}/${entry.name}`;
    if (!ready()) return false;
    const stat = lstatSync(path);
    if (!same(entry.stat, stat) || stat.ctimeMs !== entry.stat.ctimeMs || stat.size !== entry.stat.size) return false;
    if (entry.children) {
      const children = entry.children;
      let empty = false;
      await withFolder(path, stat.dev, async (child) => {
        empty = same(child.stat, stat) && await discard(child, children, staging, ready);
      });
      if (!empty || !ready() || !same(stat, lstatSync(path))) return false;
      rmdirSync(path);
    } else {
      const isolated = `${staging.via}/file-${randomUUID()}`;
      renameSync(path, isolated);
      try {
        const moved = lstatSync(isolated);
        if (!same(stat, moved) || moved.nlink !== 1 || moved.mtimeMs !== stat.mtimeMs || moved.size !== stat.size) return false;
        unlinkSync(isolated);
      } finally {
        putBack(isolated, path);
      }
    }
  }
  return true;
}

export function createCacheRetention(root: string, rootIdentity: Stats, now: number) {
  const cutoff = now - RETENTION_MS;
  const idle = (task: Activity | null) => task !== null && !task.busy && task.activityAt !== null && Number.isFinite(task.activityAt) && task.activityAt <= cutoff;
  const result = { removed: 0, bytes: 0 };
  let entries = 0, remainingMs = 10_000, deadline = 0;
  const available = () => entries++ < 100_000 && Date.now() < deadline;

  async function inspect(cache: Folder, kind: string) {
    if (cache.stat.mtimeMs > cutoff || (TAGGED.has(kind) && !await hasCacheTag(cache))) return null;
    const digest = createHash("sha256");
    let bytes = 0, files = 0;
    async function walk(folder: Folder, prefix: string, depth: number, checked: CheckedEntry[]): Promise<boolean> {
      if (depth > 12) return false;
      for await (const entry of await opendir(folder.via)) {
        if (!available() || entry.name.includes("\ufffd")) return false;
        const path = `${folder.via}/${entry.name}`, name = prefix + entry.name;
        const stat = await lstat(path);
        if (stat.dev !== cache.stat.dev || stat.mtimeMs > cutoff) return false;
        if (stat.isDirectory()) {
          if (entry.name.startsWith(".")) return false;
          const children: CheckedEntry[] = [];
          let safe = false;
          await withFolder(path, stat.dev, async (child) => {
            safe = same(child.stat, stat) && await walk(child, name + "/", depth + 1, children);
          });
          if (!safe || !children.length) return false;
          checked.push({ name: entry.name, stat, children });
        } else {
          if (!stat.isFile() || stat.nlink !== 1 || !generatedFile(kind, name)) return false;
          checked.push({ name: entry.name, stat });
          files++;
          bytes += stat.size;
        }
        digest.update(JSON.stringify([name, stat.ino, stat.ctimeMs, stat.size]));
      }
      return true;
    }
    const checked: CheckedEntry[] = [];
    if (!await walk(cache, "", 0, checked) || !files) return null;
    return { bytes, checked, identity: digest.digest("hex") };
  }

  async function prune(botId: string, threadId: string, task: Activity, current: () => Activity | null) {
    if (process.platform !== "linux" || !idle(task) || !ID.test(botId) || !ID.test(threadId) || remainingMs <= 0 || entries >= 100_000) return;
    const start = Date.now();
    deadline = start + remainingMs;
    try {
      await withFolder(root, rootIdentity.dev, async (home) => {
        if (!same(home.stat, rootIdentity) || !outsideGit(home)) return;
        await withFolder(`${home.via}/.pruned`, home.stat.dev, async (privateDir) => {
          if (privateDir.stat.uid !== process.getuid?.() || (privateDir.stat.mode & 0o022)) return;
          const parents = [home];
          const unchanged = (folder: Folder) => same(folder.stat, lstatSync(folder.path));
          const safe = (cache: Folder) => idle(current()) && unchanged(privateDir) && parents.every((dir) => unchanged(dir) && outsideGit(dir))
            && statSync(cache.via).mtimeMs === cache.stat.mtimeMs;

          async function remove(cache: Folder, kind: string) {
            const before = await inspect(cache, kind);
            if (!before || !safe(cache) || !unchanged(cache)) return;
            const moved = `${privateDir.via}/cache-${randomUUID()}`;
            renameSync(cache.path, moved);
            try {
              // A writer can change the cache during the scan. Verify the tree again in the server's private folder.
              const after = await inspect(cache, kind);
              if (after?.identity !== before.identity || !safe(cache) || !same(cache.stat, lstatSync(moved))) return;
              const ready = () => available() && idle(current()) && unchanged(privateDir) && !present(cache.path) && same(cache.stat, lstatSync(moved));
              if (!await discard(cache, after.checked, privateDir, ready) || !ready()) return;
              rmdirSync(moved);
              result.removed++;
              result.bytes += before.bytes;
            } finally {
              putBack(moved, cache.path);
            }
          }

          async function scan(dir: Folder, depth: number, prefix = ""): Promise<void> {
            if (depth > 6 || !outsideGit(dir)) return;
            for await (const entry of await opendir(dir.via)) {
              if (!available()) return;
              if (!entry.isDirectory() || entry.name.includes("\ufffd") || SKIP.has(entry.name)) continue;
              const name = prefix + entry.name;
              const candidate = TAGGED.has(name) || name === "__pycache__" || name === ".npm/_cacache" || name === ".next/cache";
              const container = name === ".npm" || name === ".next";
              if (!candidate && !container && (prefix || name.startsWith("."))) continue;
              await withFolder(`${dir.via}/${entry.name}`, home.stat.dev, async (child) => {
                if (candidate) return remove(child, name);
                parents.push(child);
                try { await scan(child, depth + 1, container ? name + "/" : ""); }
                finally { parents.pop(); }
              }).catch(() => {});
            }
          }

          await withFolder(`${home.via}/${botId}`, home.stat.dev, async (bot) => {
            if (!outsideGit(bot)) return;
            await withFolder(`${bot.via}/${threadId}`, home.stat.dev, async (thread) => {
              parents.push(bot, thread);
              await scan(thread, 0);
            });
          });
        });
      });
    } catch { /* Missing handles and unreadable folders do not authorize removal. */ }
    finally { remainingMs -= Date.now() - start; }
  }
  return { prune, result };
}
