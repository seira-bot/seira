import path from "node:path";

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

export function storeSmokeResult({ dataDir, userData, pid, health, updates }) {
  return {
    container: userData.includes(path.sep + path.join("Library", "Containers") + path.sep) && inStoreContainer(dataDir, userData),
    updates,
    serverOwned: Number.isInteger(pid) && pid > 0 && health?.pid === pid && health.static === true,
  };
}
