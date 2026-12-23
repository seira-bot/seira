// A .zip of a template folder for a browser, which can't be handed a folder.
import { zipFiles } from "./zip-write.ts";

export function zipFolder(folder: string, files: Record<string, string | Uint8Array>): Buffer {
  return zipFiles(Object.entries(files).map(([path, data]) => ({ name: `${folder}/${path}`, data })));
}
