// The data folder's format marker, and the rule that makes an update safe to roll back: what version N writes, version
// N-1 can still read (docs/contributing.md, "Changing how data is stored"). A server that finds data in a format it cannot
// read refuses to start before it touches a file.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODE_BY_CHECK } from "../shared/error-codes.ts";
import { retryWhileLocked, writeFileDurably } from "./atomic.ts";
import { withLogCode } from "./log-code.ts";

/**
 * `writes`: the format this version leaves the data folder in. `reads`: the newest format it can read, which may be
 * one ahead. A change the previous release cannot read takes two releases: raise `reads` (and ship the code that reads
 * the new format) in one, raise `writes` in the next. server/data-format.test.ts fails on any other step.
 *
 * Format 2: a whiteboard can hold a triangle and a note with a text `size`.
 * Format 3: a document's blocks and writes can name a guest as their author, and `guest_wrote` marks such a document. An
 * older version ignores the mark and gives the text to bots as if it came from the chat. Guests' saves and undo list are
 * apart from everyone else's: a version that reads only the mark doesn't know what guests wrote after a person's last read.
 */
export const DATA_FORMAT = { writes: 2, reads: 3 } as const;

export const DATA_FORMAT_FILE = "data-format.json";
const DATA_FORMAT_CODE = ERROR_CODE_BY_CHECK["data.data-format"].code;

/**
 * The `format` in the marker while a clone holds this server (clone-move/record.ts): above anything a version reads, so a
 * version that doesn't know the hold refuses the folder. `dataFormat` beside it says what the data is in.
 */
export const HELD_FORMAT = 1_000_000_000;

export interface DataFormatMarker {
  /** The newest format a server has left this folder in. A folder without the file is format 1. */
  format: number;
  /** The version that wrote it. */
  writtenBy: string;
  writtenAt: string;
  /** True while a clone holds this server. */
  held: boolean;
}

function markerText({ format, writtenBy, writtenAt, held }: DataFormatMarker): string {
  return `${JSON.stringify(held ? { format: HELD_FORMAT, dataFormat: format, writtenBy, writtenAt } : { format, writtenBy, writtenAt }, null, 2)}\n`;
}

/** `message` is whole sentences for the server's owner, and the only line the server prints before it exits. */
export class DataFormatError extends Error {
  override name = "DataFormatError";
}

/** The marker in the folder; null when there is none, "unreadable" when there is one whose format cannot be told. */
function markerIn(dataDir: string): DataFormatMarker | null | "unreadable" {
  const file = join(dataDir, DATA_FORMAT_FILE);
  if (!existsSync(file)) return null;
  try {
    // A byte-order mark is what some editors put in front of JSON; the format behind it is still readable.
    const marker = JSON.parse(retryWhileLocked(() => readFileSync(file, "utf8")).replace(/^\uFEFF/, "")) as Partial<DataFormatMarker & { dataFormat: number }> | null;
    const held = marker?.format === HELD_FORMAT;
    // A hold that lost the real number stays a hold, in a format nothing reads.
    const format = held && !Number.isInteger(marker.dataFormat) ? HELD_FORMAT : held ? marker.dataFormat : marker?.format;
    if (marker && typeof format === "number" && Number.isInteger(format) && format >= 1) {
      return { format, held, writtenBy: typeof marker.writtenBy === "string" ? marker.writtenBy : "unknown", writtenAt: typeof marker.writtenAt === "string" ? marker.writtenAt : "" };
    }
  } catch {
  }
  return "unreadable";
}

/**
 * Null when the folder has no marker. A marker that cannot be read (empty or NUL-filled after a power loss, not
 * readable by this user) is format 1 while no version writes anything newer (`writes` 1): there is then no newer format
 * it could have recorded, and refusing would stop a healthy install. Once a version writes format 2 its format is
 * unknown, and this throws.
 */
export function readDataFormat(dataDir: string, writes: number = DATA_FORMAT.writes): DataFormatMarker | null {
  const marker = markerIn(dataDir);
  if (marker !== "unreadable") return marker;
  const file = join(dataDir, DATA_FORMAT_FILE);
  if (writes <= 1) {
    console.warn(withLogCode(DATA_FORMAT_CODE, `[data-format] ${file} cannot be read; taking the data as format 1, the only format any version has written.`));
    return null;
  }
  throw new DataFormatError(`Seira startup failed: ${file} cannot be read, so this version cannot tell whether it understands the data in ${dataDir}. Nothing was changed. ${UNREADABLE_ADVICE}`);
}

/** What gets a server with a damaged marker going again. A backup does not hold the marker, and a folder without one starts. */
export const UNREADABLE_ADVICE = `If no newer Seira has run on this data, delete ${DATA_FORMAT_FILE} and start Seira again. If one has, or you are not sure, install the newest Seira first, then do the same.`;

/** Throws, having changed nothing, when a newer version left the data in a format `reads` does not cover. */
export function checkDataFormat(dataDir: string, version: string, reads: number = DATA_FORMAT.reads, writes: number = DATA_FORMAT.writes): void {
  const marker = readDataFormat(dataDir, writes);
  if (marker && marker.format > reads) throw newerData(dataDir, version, marker);
}

function newerData(dataDir: string, version: string, marker: DataFormatMarker): DataFormatError {
  return new DataFormatError(
    `Seira startup failed: the data in ${dataDir} was written by a newer Seira (${marker.writtenBy}), in a format this version (${version}) cannot read. Nothing was changed. `
    + `Install Seira ${marker.writtenBy} or newer, or put back the copy of the data taken before that update.`,
  );
}

/**
 * Records that this version has run on the folder. Never lowers a marker: an older version that could read the data
 * leaves it. Throws only DataFormatError, for data it cannot read; a marker it cannot write (a read-only folder, a file
 * Windows holds open past the retries) is said in the log and the start goes on, since the data itself is fine.
 */
export function stampDataFormat(
  dataDir: string,
  version: string,
  format: { writes: number; reads: number } = DATA_FORMAT,
  write: (path: string, text: string) => void = writeFileDurably,
): void {
  const marker = readDataFormat(dataDir, format.writes);
  if (marker && marker.format > format.reads) throw newerData(dataDir, version, marker);
  if (marker && marker.format >= format.writes) return;
  const file = join(dataDir, DATA_FORMAT_FILE);
  try {
    write(file, markerText({ format: format.writes, writtenBy: version, writtenAt: new Date().toISOString(), held: marker?.held ?? false }));
  } catch (error) {
    console.warn(`[data-format] could not write ${file} (${error instanceof Error ? error.message : String(error)}); starting without it.`);
  }
}

export function dataFormatHeld(dataDir: string): boolean {
  const marker = markerIn(dataDir);
  return marker !== null && marker !== "unreadable" && marker.held;
}

/** Marks the folder as held by a clone, or no longer held. Throws when that isn't safely on disk. */
export function holdDataFormat(dataDir: string, held: boolean, version: string): void {
  const marker = readDataFormat(dataDir);
  if ((marker?.held ?? false) === held) return;
  writeFileDurably(join(dataDir, DATA_FORMAT_FILE), markerText({ format: marker?.format ?? DATA_FORMAT.writes, writtenBy: version, writtenAt: new Date().toISOString(), held }));
}

export interface ReleasedDataFormat {
  version: string;
  writes: number;
  reads: number;
}

/**
 * Why `current` may not follow `released` (the last release's formats), or null. The last release must be able to read
 * what this one writes, and no number goes down or skips.
 */
export function dataFormatStepProblem(current: { writes: number; reads: number }, released: ReleasedDataFormat): string | null {
  if (current.reads < current.writes) return `reads (${current.reads}) is below writes (${current.writes}): a version reads what it writes`;
  if (current.writes < released.writes || current.reads < released.reads) return `the data format went down from release ${released.version} (writes ${released.writes}, reads ${released.reads})`;
  if (current.writes > released.reads) {
    return `writes is ${current.writes}, and release ${released.version} reads only up to ${released.reads}: rolling back to it would leave data it cannot read. `
      + `Raise reads to ${current.writes} now, with the code that reads the new format, and raise writes in the release after that one`;
  }
  if (current.reads > released.reads + 1) return `reads went from ${released.reads} to ${current.reads}: one format at a time`;
  return null;
}

/**
 * At start: `check` before anything in the folder is created, migrated or locked, `stamp` once the folder is this
 * server's (after a pending restore, which may bring another marker). Unreadable data ends the process with the one
 * plain line, last in the log, where an updater looks for why the new version did not start.
 */
export function dataFormatAtStart(step: "check" | "stamp", dataDir: string, version: string): void {
  try {
    if (step === "check") checkDataFormat(dataDir, version);
    else stampDataFormat(dataDir, version);
  } catch (error) {
    if (!(error instanceof DataFormatError)) throw error;
    console.error(withLogCode(DATA_FORMAT_CODE, error.message));
    process.exit(1);
  }
}
