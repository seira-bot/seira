// Started by run.mjs with the copy of the Electron binary. It writes what Electron reports, then exits.
import fs from "node:fs";

import { app } from "electron";

const report = process.argv.find((entry) => entry.startsWith("--report="))?.slice("--report=".length);
if (report) fs.writeFileSync(report, JSON.stringify({ packaged: app.isPackaged, execPath: process.execPath }));
app.exit(report ? 0 : 2);
