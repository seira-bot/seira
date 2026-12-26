import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import type { DocumentBlock } from "../../shared/document.ts";
import type { SecretFinding } from "../../shared/document-guests.ts";
import { heldSecretSpans, scrubHeldSecrets } from "../../shared/redact.ts";
import { once, typedTexts, type GuestsKnow, type SecretCheck, type SecretCheckReply } from "./secret-check.ts";

const CHECK_MS = 15_000;
const MEMORY_MB = 512;
/** Checks that run or wait at once. Each holds its document in memory. */
const WAITING = 12;

export type RunSecretCheck = (input: SecretCheck) => Promise<SecretCheckReply>;

function workerSource(): URL {
  for (const name of ["./secret-check.worker.ts", "./secret-check.worker.js", "./documents/secret-check.worker.js"]) {
    const url = new URL(name, import.meta.url);
    if (existsSync(url)) return url;
  }
  return new URL("./secret-check.worker.js", import.meta.url);
}

async function checkBeside(input: SecretCheck, ms: number): Promise<SecretCheckReply> {
  const worker = new Worker(workerSource(), { workerData: input, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB } });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<SecretCheckReply>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("it took too long")), ms);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("it stopped early")));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

let checking: Promise<unknown> = Promise.resolve();
let waiting = 0;

/** Checks a document beside the server, which keeps answering meanwhile, one document at a time. */
export async function runSecretCheck(input: SecretCheck, limits: { ms?: number } = {}): Promise<SecretCheckReply> {
  if (waiting >= WAITING) throw new Error("too many wait");
  waiting++;
  const work = checking.then(() => checkBeside(input, limits.ms ?? CHECK_MS)).finally(() => { waiting--; });
  checking = work.catch(() => undefined);
  return work;
}

/** The blocks with text that guests don't know, and null for such a title. */
export function newTo(know: GuestsKnow, doc: { title: string; blocks: readonly DocumentBlock[] }): Array<string | null> {
  const known = new Set(know.blocks.flatMap(typedTexts));
  return [...(doc.title === know.title ? [] : [null]), ...doc.blocks.filter((block) => typedTexts(block).some((text) => !known.has(text))).map((block) => block.id)];
}

/** What looks like a password or a key in `where`, except what guests know already. Security: the secrets this server holds
 * have no look, and only this thread knows them. */
export async function newSecrets(know: GuestsKnow, doc: { title: string; blocks: readonly DocumentBlock[] }, where: ReadonlyArray<string | null>, run: RunSecretCheck = runSecretCheck): Promise<SecretFinding[]> {
  const { found, texts } = await run({ title: doc.title, blocks: doc.blocks, where, known: know }), together = texts.map(({ text }) => text).join("\n");
  if (scrubHeldSecrets(together) === together) return found;
  const held = texts.flatMap(({ block, text }) => heldSecretSpans(text).map(([from, to]) => ({ block, text: text.slice(from, to) })));
  return once([...found, ...(await run({ title: "", blocks: [], where: [], known: know, compare: held })).found]);
}
