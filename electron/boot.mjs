// The app name decides the settings folder and the saved-key store item, so it is chosen here, before main.mjs or any
// module it imports asks Electron for the settings folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { app, dialog, safeStorage, shell } from "electron";

import { describeDataDirLease } from "./data-dir-lease.mjs";
import { RESET_MARKER_FILE, completeReset, finishReset, leaseHeldBy } from "./delete-everything.mjs";
import { LEGACY_APP_NAME } from "./legacy-names.mjs";
import { configureMacAppStore } from "./mac-app-store.mjs";
import { OLD_KEY_READER, runOldKeyReader } from "./old-key.mjs";
import { chooseSettingsFolder } from "./settings-folder.mjs";

if (!process.mas && process.argv.some(entry => entry.startsWith("--seira-glance-visor="))) {
  const { runGlanceVisorHost } = await import("./glance-visor-host.mjs");
  const { BrowserWindow, ipcMain, screen } = await import("electron");
  // Electron 43: "ready" waits until the ESM entry, top-level await included, has run, so awaiting the host here never ends.
  void runGlanceVisorHost({ app, BrowserWindow, ipcMain, screen });
} else if (!process.mas && process.argv.some(entry => entry.startsWith(`${OLD_KEY_READER}=`))) {
  runOldKeyReader({ app, safeStorage });
} else {
  const appData = app.getPath("appData");
  const outcome = await finishReset({
    argv: process.argv,
    packaged: app.isPackaged,
    markerFile: path.join(appData, RESET_MARKER_FILE),
    home: app.getPath("home"),
    appData,
    appName: app.getName(),
    protect: [app.getAppPath(), path.dirname(process.execPath)],
    leaseHeld: leaseHeldBy(describeDataDirLease),
    log: line => console.warn(`[desktop] ${line}`),
  });
  if (outcome?.after === "quit") {
    // Chromium writes its own files into the settings folder when the app gets ready, which would bring that folder back.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "seira-reset-"));
    app.setPath("userData", scratch);
    app.setPath("crashDumps", path.join(scratch, "Crashpad"));
    // Electron 43: awaiting "ready" at the top level never ends.
    void app.whenReady().then(async () => {
      const { createDesktopText } = await import("./desktop-prefs.mjs");
      await completeReset({ outcome, trashItem: folder => shell.trashItem(folder), dialog, t: createDesktopText(app).t, log: line => console.warn(`[desktop] ${line}`) });
    }).catch(error => console.warn(`[desktop] reset: ${error?.stack || error}`)).finally(() => app.quit());
  } else {
    if (process.mas) {
      await import("./legacy-env-boot.mjs");
      configureMacAppStore(app);
    } else {
      const choice = chooseSettingsFolder({ appData, name: app.getName(), log: line => console.warn(`[desktop] ${line}`) });
      if (choice.name === LEGACY_APP_NAME) app.setName(LEGACY_APP_NAME);
    }
    await import("./main.mjs");
  }
}
