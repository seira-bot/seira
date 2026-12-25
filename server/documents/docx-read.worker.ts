import { parentPort, workerData } from "node:worker_threads";

import type { DocxReply } from "./docx-job.ts";
import { docxRefusal, readPackage } from "./docx-read.ts";

const { archive } = workerData as { archive: string };
let reply: DocxReply;
try {
  reply = { content: await readPackage(archive) };
} catch (error) {
  reply = { code: docxRefusal(error)?.code ?? null };
}
parentPort?.postMessage(reply);
