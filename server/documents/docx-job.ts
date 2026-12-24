import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { DocxRefused, readDocx, type DocxContent, type DocxRefusalCode } from "./docx-read.ts";

const READ_MS = 10_000;
const MEMORY_MB = 768;
export type DocxReply = { content: DocxContent } | { code: DocxRefusalCode | null };

function workerSource(): URL {
  for (const name of ["./docx-read.worker.ts", "./docx-read.worker.js", "./documents/docx-read.worker.js"]) {
    const url = new URL(name, import.meta.url);
    if (existsSync(url)) return url;
  }
  return new URL("./docx-read.worker.js", import.meta.url);
}

async function readBeside(archive: string, ms: number): Promise<DocxContent> {
  const worker = new Worker(workerSource(), { workerData: { archive }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB } });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<DocxContent>((resolve, reject) => {
      timer = setTimeout(() => reject(new DocxRefused("docx_too_big")), ms);
      worker.once("message", (reply: DocxReply) => {
        if ("content" in reply) resolve(reply.content);
        else reject(reply.code ? new DocxRefused(reply.code) : new Error("Reading the Word file failed."));
      });
      worker.once("error", (error: Error & { code?: string }) => reject(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? new DocxRefused("docx_too_big") : error));
      worker.once("exit", () => reject(new Error("Reading the Word file stopped early.")));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

let reading: Promise<unknown> = Promise.resolve();

/** Reads a Word file beside the server, which keeps answering meanwhile, one file at a time. Security: a file that takes
 * more time or memory than a full document needs is refused, whatever makes it slow. */
export function readDocxFile(bytes: Uint8Array, limits: { ms?: number } = {}): Promise<DocxContent> {
  const work = reading.then(() => readDocx(bytes, (archive) => readBeside(archive, limits.ms ?? READ_MS)));
  reading = work.catch(() => undefined);
  return work;
}
