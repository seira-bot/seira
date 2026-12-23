// Loaded with --import in isolated fixtures when SEIRA_TEST_WHATSAPP_PROGRAM names a file: the server then accepts that
// file, by its hash, as the WhatsApp program for this computer. The install, its check and the start do not change.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
const dataDir = process.env.SEIRA_DATA_DIR, program = process.env.SEIRA_TEST_WHATSAPP_PROGRAM;
if (!dataDir || dataDir !== process.env.HOME || !program) {
  throw new Error("The WhatsApp release seam requires an explicitly isolated fixture");
}
const bytes = readFileSync(program);
const { standalonePlatformKey } = await import(new URL("../engine-standalone.ts", import.meta.url).href);
const target = standalonePlatformKey();
globalThis.__seiraTestWhatsAppRelease = {
  format: 1,
  version: "0.0.1",
  builds: { [target]: { url: `https://github.com/seira-bot/seira/releases/download/wa-0.0.1/seira-wa-${target}`, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length } },
  previous: {},
};
const module = new URL("../whatsapp/release.ts", import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== module) return result;
    const source = String(result.source), anchor = "=> parseWhatsAppRelease(manifestFile);";
    if (source.split(anchor).length !== 2) throw new Error("WhatsApp release seam changed");
    return { ...result, source: source.replace(anchor, "=> parseWhatsAppRelease(globalThis.__seiraTestWhatsAppRelease);") };
  },
});
