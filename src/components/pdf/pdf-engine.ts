// Loaded only when a person opens a PDF. The legacy build is the one that runs in the phone browsers we support.
import library from "pdfjs-dist/legacy/build/pdf.min.mjs?raw";
import workerModule from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw";
import frame from "./pdf-frame.mjs?raw";

/** The decoders for scanned images and the character maps of Asian fonts. The frame can ask for these files only. */
const files = import.meta.glob<string>([
  "/node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm",
  "/node_modules/pdfjs-dist/cmaps/*.bcmap",
], { eager: true, query: "?url", import: "default" });
const urls = new Map(Object.entries(files).map(([path, url]) => [path.slice(path.lastIndexOf("/") + 1), url]));

const fetched = new Map<string, Promise<Uint8Array | null>>();

async function fetchFile(url: string): Promise<Uint8Array | null> {
  const response = await fetch(url).catch(() => null);
  return response?.ok ? new Uint8Array(await response.arrayBuffer()) : null;
}

/** One request for each file, however often a frame asks. A failed one can be asked for again. */
export function pdfEngineFile(name: unknown): Promise<Uint8Array | null> {
  const url = typeof name === "string" ? urls.get(name) : undefined;
  if (!url) return Promise.resolve(null);
  const file = fetched.get(url) ?? fetchFile(url).catch(() => null).then((bytes) => {
    if (!bytes) fetched.delete(url);
    return bytes;
  });
  fetched.set(url, file);
  return file;
}

/** A browser starts only a classic worker in a frame without an origin, so the build's two module features go. The
 * address they use is the default for files that the app hands over instead. */
const worker = workerModule
  .replace(/export\s*\{\s*WorkerMessageHandler\s*\};?\s*$/, "")
  .replaceAll("import.meta.url", "self.location.href");

export { frame, library, worker };
