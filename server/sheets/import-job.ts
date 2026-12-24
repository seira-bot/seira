import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { SheetImportError, type ImportedTab, type SheetImportCode } from "./import.ts";

const READ_MS = 10_000;
const MEMORY_MB = 768;

function workerSource(): URL {
  for (const name of ["./import.worker.ts", "./import.worker.js", "./sheets/import.worker.js"]) {
    const url = new URL(name, import.meta.url);
    if (existsSync(url)) return url;
  }
  return new URL("./import.worker.js", import.meta.url);
}

/** Reads an Excel or CSV file beside the server, which keeps answering meanwhile. Security: a file that takes more time
 * or memory than a full sheet needs is refused, whatever makes it slow. */
export async function readSheetFile(file: Buffer, name: string, limits: { ms?: number; memoryMb?: number } = {}): Promise<ImportedTab[]> {
  const worker = new Worker(workerSource(), {
    workerData: { file, name }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb ?? MEMORY_MB },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ImportedTab[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new SheetImportError("file_too_big")), limits.ms ?? READ_MS);
      worker.once("message", (reply: { tabs?: ImportedTab[]; code?: SheetImportCode | null }) => {
        if (reply.tabs) resolve(reply.tabs);
        else reject(reply.code ? new SheetImportError(reply.code) : new Error("Reading the file failed."));
      });
      worker.once("error", (error: Error & { code?: string }) => reject(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? new SheetImportError("file_too_big") : error));
      worker.once("exit", () => reject(new Error("Reading the file stopped early.")));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
