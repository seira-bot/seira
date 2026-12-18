/**
 * Writes docs/errors and the docs site's error code page from shared/error-codes.ts and server/user-errors.ts. Run with `pnpm gen:error-docs`.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { errorCodesSitePage, errorDocPages } from "../server/error-docs.ts";

const dir = fileURLToPath(new URL("../docs/errors/", import.meta.url));
mkdirSync(dir, { recursive: true });
const pages = errorDocPages();
for (const name of readdirSync(dir)) if (name.endsWith(".md") && !pages.has(name)) rmSync(join(dir, name));
for (const [name, text] of pages) writeFileSync(join(dir, name), text);
writeFileSync(fileURLToPath(new URL("../apps/docs/content/docs/troubleshooting/error-codes.mdx", import.meta.url)), errorCodesSitePage());
