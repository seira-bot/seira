import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

export function desktopAccountArgs(enabled, mas = process.mas) {
  if (mas) return ["--seira-mac-app-store=1"];
  return enabled ? ["--seira-company-desktop=1"] : [];
}

export function configureMacAppStore(app, runtime = process) {
  if (runtime.mas !== true) return;
  const { env } = runtime;
  env.SEIRA_MAC_APP_STORE = "1";
  env.SEIRA_FREE_ENGINE = "0";
  env.SEIRA_COMPOSIO_BROKER = "off";
  env.SEIRA_DISABLE_MODEL_MANIFEST_FETCH = "1";
  delete env.SEIRA_MAS_OPENCODE_PATH;
  env.SEIRA_DATA_DIR = path.join(app.getPath("userData"), "server-data");
  env.SEIRA_LAN = "0";
  delete env.SEIRA_WEBHOOK_PORT;
  delete env.SEIRA_WEBHOOK_SOCKET;
  delete env.SEIRA_TUNNEL_SOCKET;
  delete env.SEIRA_CLOUDFLARED_PATH;
  delete env.CUA_DRIVER_PATH;
  delete env.SEIRA_ADB_PATH;
  delete env.APPIMAGE;
  delete env.SEIRA_SERVER_RESOURCES_LINK;
}

export function inStoreContainer(folder, userData) {
  if (typeof folder !== "string" || !folder) return false;
  const relative = path.relative(userData, folder);
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

export function storeOpenCodePath(resourcesPath) {
  return path.join(resourcesPath, "..", "Helpers", "opencode");
}

export async function storeOpenCodeVersion(app, runtime = process) {
  if (!runtime.mas || !app.isPackaged || runtime.env.SEIRA_SMOKE_TEST !== "1") throw new Error("Store launch check only.");
  const home = await mkdtemp(path.join(app.getPath("userData"), "check-client-"));
  try {
    const { stdout } = await promisify(execFile)(storeOpenCodePath(runtime.resourcesPath), ["--version"], {
      cwd: home, timeout: 20_000, maxBuffer: 4096,
      env: {
        HOME: home, TMPDIR: home, PATH: "",
        XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
        OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      },
    });
    return stdout.trim();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export function storeSmokeResult({ dataDir, userData, pid, health, updates }) {
  return {
    container: userData.includes(path.sep + path.join("Library", "Containers") + path.sep) && inStoreContainer(dataDir, userData),
    updates,
    serverOwned: Number.isInteger(pid) && pid > 0 && health?.pid === pid && health.static === true,
  };
}
