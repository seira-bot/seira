import { createHash } from "node:crypto";
import type { Plugin, Rollup } from "vite";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** `app-files.json`: what the app's first screen needs, for the copy that the desktop app keeps of a server's page
 * (src/lib/app-files.ts). `build` changes with the page and with every file in the list; the page carries it in a meta tag.
 * `page` is the digest of the page itself, so nothing that answers in the server's place is kept as the page. */
export function appFilesList(): Plugin {
  return {
    name: "app-files-list",
    apply: "build",
    enforce: "post",
    // After Vite's own plugin has written the page.
    generateBundle: { order: "post", handler(_options, bundle) {
      const chunks = Object.values(bundle).filter((output): output is Rollup.OutputChunk => output.type === "chunk");
      const entry = chunks.find((chunk) => chunk.isEntry && chunk.name === "index");
      const app = chunks.find((chunk) => chunk.moduleIds.some((id) => id.replaceAll("\\", "/").endsWith("/src/App.tsx")));
      const page = bundle["index.html"];
      if (!entry || !app || page?.type !== "asset") return this.error(`app-files.json: not in this build: ${[!entry && "the entry", !app && "the App chunk", page?.type !== "asset" && "the page"].filter(Boolean).join(", ")}`);
      const files = new Set<string>(), waiting = [entry.fileName, app.fileName];
      for (let name = waiting.pop(); name !== undefined; name = waiting.pop()) {
        if (files.has(name)) continue;
        files.add(name);
        const output = bundle[name];
        if (output?.type !== "chunk") continue;
        waiting.push(...output.imports, ...(output.viteMetadata?.importedCss ?? []), ...(output.viteMetadata?.importedAssets ?? []));
      }
      const paths = [...files].filter((name) => name.startsWith("assets/")).sort().map((name) => `/${name}`);
      const html = typeof page.source === "string" ? page.source : new TextDecoder().decode(page.source);
      const build = sha256(JSON.stringify([html, paths]));
      page.source = html.replace("</head>", () => `  <meta name="seira-app-files" content="${build}" />\n  </head>`);
      const list = { build, page: sha256(page.source), files: paths };
      this.emitFile({ type: "asset", fileName: "app-files.json", source: JSON.stringify(list) });
    } },
  };
}
