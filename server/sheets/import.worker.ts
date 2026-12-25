import { parentPort, workerData } from "node:worker_threads";

import { importSheetFile, SheetImportError } from "./import.ts";

const { file, name } = workerData as { file: Uint8Array; name: string };
try {
  parentPort?.postMessage({ tabs: await importSheetFile(Buffer.from(file.buffer, file.byteOffset, file.byteLength), name) });
} catch (error) {
  parentPort?.postMessage({ code: error instanceof SheetImportError ? error.code : null });
}
