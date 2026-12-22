// Writes the text of a GitHub release from the What's new entry of that version (docs/releasing.md, "Release notes").
// The Release workflow runs it in a job that can write, so it imports only node: modules and reads two files as data.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const KINDS = { new: "New", improved: "Improved", fixed: "Fixed", security: "Security" };
/** The docs changelog shows only the text above this line. The list that GitHub generates goes below it. */
export const ALL_CHANGES = "<!-- all-changes -->";

const NOTES_FILE = new URL("../src/lib/release-notes.ts", import.meta.url);
const LOCALE_FILE = new URL("../src/locales/en.json", import.meta.url);

export function noteItems(source, version) {
  const start = source.indexOf(`{ version: "${version}", items: [`);
  if (start === -1) return [];
  const end = source.indexOf("] }", start);
  return [...source.slice(start, end).matchAll(/\{ id: "([^"]+)"([^}]*)\}/g)].map(([, id, rest]) => ({ id, kind: /\bkind: "([^"]+)"/.exec(rest)?.[1] }));
}

/** Plain text for GitHub Markdown: no formatting, no mention of a GitHub account, no link to an issue. */
export const plain = (text) => text.trim().replace(/[\\`*_[\]<>~|]/g, "\\$&").replace(/([@#])(?=\w)/g, "$1<!-- -->");

export function releaseBody(version, { notesSource, locale }) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error(`The version must look like 1.2.3, not "${version ?? ""}".`);
  const items = noteItems(notesSource, version);
  if (items.length === 0) throw new Error(`RELEASE_NOTES has no entry for ${version}.`);
  const text = (id, part) => {
    const value = locale[`releaseNotes.items.${id}.${part}`];
    if (typeof value !== "string" || value.trim() === "") throw new Error(`The release note "${id}" has no English ${part}.`);
    return plain(value);
  };
  const line = ({ id }) => {
    const title = text(id, "title"), body = text(id, "body");
    return body.replace(/\.$/, "") === title ? `- **${title}**` : `- **${title}**: ${body}`;
  };
  const section = (heading, list) => (list.length === 0 ? [] : [`## ${heading}\n\n${list.map(line).join("\n")}`]);
  const sections = items.every(({ kind }) => Object.hasOwn(KINDS, kind ?? ""))
    ? Object.entries(KINDS).flatMap(([kind, heading]) => section(heading, items.filter((item) => item.kind === kind)))
    : section("What's new", items);
  return `${sections.join("\n\n")}\n\n${ALL_CHANGES}\n`;
}

function main(argv) {
  const at = argv.indexOf("--version");
  try {
    process.stdout.write(releaseBody(at === -1 ? undefined : argv[at + 1], {
      notesSource: readFileSync(NOTES_FILE, "utf8"),
      locale: JSON.parse(readFileSync(LOCALE_FILE, "utf8")),
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
