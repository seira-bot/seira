// The encrypted file around a workspace backup's tar. Nothing is decompressed before the GCM tag of the whole file is checked, and never
// more than the length the header declares. docs/design/issue-1328-design.md has the format and the reason for each limit.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { closeSync, constants, createReadStream, createWriteStream, fsyncSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as nodeZlib from "node:zlib";
import { PublicError } from "./public-error.ts";
import { readBackupMagic } from "./workspace-backup-legacy.ts";
import { assertRestoreSpace, type FreeSpace, unpackSpaceNeeded } from "./workspace-backup-space.ts";

export const MAX_WORKSPACE_BACKUP_BYTES = 10 * 1024 ** 3;
export const MAX_WORKSPACE_BACKUP_UPLOAD_BYTES = MAX_WORKSPACE_BACKUP_BYTES + 256 * 1024 ** 2;
const MAGIC_V1 = Buffer.from("SEIRA-WORKSPACE-1\n");
const MAGIC_V2 = Buffer.from("SEIRA-WORKSPACE-2\n");
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The codec byte and the 8 bytes of the tar's length, between the magic and the salt. */
const V2_FIELDS_BYTES = 9;
const CODEC_NONE = 0;
const CODEC_ZSTD = 1;
/** The two empty blocks that end every tar. */
const MIN_TAR_BYTES = 1024;
const MAX_RATIO = 1_000;
const RATIO_FLOOR_BYTES = 1024 ** 3;
const ZSTD_LEVEL = 3;
const EXPORT_WINDOW_LOG = 21;
const IMPORT_WINDOW_LOG_MAX = 23;

const UNSUPPORTED = "This is not a supported encrypted workspace backup.";
const WRONG_LENGTH = "The backup's contents do not match the size it declares. Nothing was restored.";
export const STORED_NOTE = "This backup is almost empty space, so it was saved without compression.";

type Zstd = Pick<typeof nodeZlib, "createZstdCompress" | "createZstdDecompress" | "constants">;
export interface CodecDeps {
  /** Test seam: a runtime without zstd, or without its window limit. */
  zlib?: Partial<Zstd>;
  /** Test seam: the tar size up to which any ratio is accepted. */
  ratioFloor?: number;
  statfs?: FreeSpace;
}

/** The runtime's zstd, only when its decoder can be told how much memory a file may ask for. */
function zstdOf(zlib: Partial<Zstd>): Zstd | null {
  const limits = zlib.constants;
  return typeof zlib.createZstdCompress === "function" && typeof zlib.createZstdDecompress === "function" &&
    typeof limits?.ZSTD_d_windowLogMax === "number" && typeof limits.ZSTD_c_windowLog === "number" ? zlib as Zstd : null;
}

const ratioAllows = (tarBytes: number, payloadBytes: number, floor = RATIO_FLOOR_BYTES): boolean =>
  tarBytes <= Math.max(floor, MAX_RATIO * payloadBytes);

/** Passes exactly `total` bytes on. It fails before it passes a chunk that goes past them, and at the end when bytes are missing. */
export function exactBytes(total: number, message: string): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > total) callback(new Error(message)); else callback(null, chunk);
    },
    flush(callback) { callback(seen === total ? null : new Error(message)); },
  });
}

export function passwordKey(password: string, salt: Buffer): Promise<Buffer> {
  if (typeof password !== "string" || password.length < 12 || Buffer.byteLength(password) > 1024) {
    throw new Error("Use a backup password of at least 12 characters (at most 1024 bytes).");
  }
  return new Promise((resolveKey, reject) => {
    scrypt(password, salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 ** 2 }, (error, key) => {
      if (error) reject(error); else resolveKey(key);
    });
  });
}

export interface ArchiveSource {
  key: Buffer;
  salt: Buffer;
  /** The exact length of the tar that `blocks` gives. */
  tarBytes: number;
  /** The tar from its start. Called again when the file has to be written a second time. */
  blocks: () => AsyncIterable<Buffer> | Iterable<Buffer>;
}

/** Writes the encrypted file. `sha256` is the hash of the whole file; `stored` means that compression was given up for this one. */
export async function writeArchive(path: string, source: ArchiveSource, deps: CodecDeps = {}): Promise<{ sha256: string; stored: boolean }> {
  if (source.tarBytes > MAX_WORKSPACE_BACKUP_UPLOAD_BYTES) throw new Error("The workspace exceeds the 10 GB backup limit.");
  const zstd = zstdOf(deps.zlib ?? nodeZlib);
  if (!zstd) return { sha256: (await writeOnce(path, source, MAGIC_V1, null)).sha256, stored: false };
  const packed = await writeOnce(path, source, v2Opening(CODEC_ZSTD, source.tarBytes), zstd);
  if (ratioAllows(source.tarBytes, packed.payloadBytes, deps.ratioFloor)) return { sha256: packed.sha256, stored: false };
  // The import refuses such a ratio, because a small file must not make a server unpack gigabytes.
  rmSync(path);
  return { sha256: (await writeOnce(path, source, v2Opening(CODEC_NONE, source.tarBytes), null)).sha256, stored: true };
}

function v2Opening(codec: number, tarBytes: number): Buffer {
  const fields = Buffer.alloc(V2_FIELDS_BYTES);
  fields.writeUInt8(codec, 0);
  fields.writeBigUInt64BE(BigInt(tarBytes), 1);
  return Buffer.concat([MAGIC_V2, fields]);
}

async function writeOnce(path: string, source: ArchiveSource, opening: Buffer, zstd: Zstd | null): Promise<{ sha256: string; payloadBytes: number }> {
  // Every write has its own IV: a second write under the same key must never repeat one.
  const iv = randomBytes(IV_BYTES);
  const header = Buffer.concat([opening, source.salt, iv]);
  const cipher = createCipheriv("aes-256-gcm", source.key, iv);
  cipher.setAAD(header);
  writeFileSync(path, header, { mode: 0o600, flag: "wx" });
  const hash = createHash("sha256").update(header);
  let payloadBytes = 0;
  const tap = new Transform({ transform(chunk: Buffer, _encoding, callback) { payloadBytes += chunk.length; hash.update(chunk); callback(null, chunk); } });
  const counted = exactBytes(source.tarBytes, "The workspace changed size during backup. Stop its writers and retry.");
  const input = Readable.from(source.blocks());
  const output = createWriteStream(path, { flags: "a", mode: 0o600 });
  if (zstd) {
    const { ZSTD_c_compressionLevel, ZSTD_c_windowLog, ZSTD_c_checksumFlag } = zstd.constants;
    const compress = zstd.createZstdCompress({ params: { [ZSTD_c_compressionLevel]: ZSTD_LEVEL, [ZSTD_c_windowLog]: EXPORT_WINDOW_LOG, [ZSTD_c_checksumFlag]: 1 } });
    await pipeline(input, counted, compress, cipher, tap, output);
  } else await pipeline(input, counted, cipher, tap, output);
  const tag = cipher.getAuthTag();
  const fd = openSync(path, "a");
  try { writeSync(fd, tag); fsyncSync(fd); } finally { closeSync(fd); }
  return { sha256: hash.update(tag).digest("hex"), payloadBytes };
}

/** Checks and decrypts the file at `inputPath`, and writes its tar to `tarPath`. A failure can leave files beside `tarPath`: the caller removes that folder. */
export async function openArchive(inputPath: string, tarPath: string, password: string, deps: CodecDeps = {}): Promise<void> {
  const file = await open(inputPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const fd = file.fd;
  let key: Buffer | undefined;
  try {
    const stat = await file.stat();
    const size = stat.size;
    if (!stat.isFile() || size < MAGIC_V1.length + SALT_BYTES + IV_BYTES + TAG_BYTES || size > MAX_WORKSPACE_BACKUP_UPLOAD_BYTES) throw new Error("Invalid or oversized workspace backup file.");
    const magic = readBackupMagic(fd, [MAGIC_V1, MAGIC_V2]);
    const saltAt = magic.length + (magic === MAGIC_V2 ? V2_FIELDS_BYTES : 0);
    const header = Buffer.alloc(saltAt + SALT_BYTES + IV_BYTES);
    const tag = Buffer.alloc(TAG_BYTES);
    const payloadBytes = size - header.length - TAG_BYTES;
    if (payloadBytes < 0 || readSync(fd, header, 0, header.length, 0) !== header.length ||
      readSync(fd, tag, 0, tag.length, size - TAG_BYTES) !== tag.length) throw new Error(UNSUPPORTED);
    // Refusals only: the header is not authenticated yet, so nothing is created or allocated from what it declares.
    const packed = magic === MAGIC_V2 ? packedTar(header.subarray(magic.length, saltAt), payloadBytes, deps) : null;
    key = await passwordKey(password, header.subarray(saltAt, saltAt + SALT_BYTES));
    const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(saltAt + SALT_BYTES));
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    const payload = packed ? `${tarPath}.zst` : tarPath;
    try {
      await pipeline(bytesOf(file, header.length, size - TAG_BYTES), decipher,
        createWriteStream(payload, { flags: "wx", mode: 0o600 }));
    } catch (error) {
      throw diskFull(error) ?? new Error("The backup password is incorrect, or the backup file is damaged. Nothing was restored.");
    }
    if (!packed) return;
    assertRestoreSpace(dirname(tarPath), unpackSpaceNeeded(payloadBytes, packed.tarBytes), deps.statfs);
    await unpack(payload, tarPath, packed);
    rmSync(payload);
  } finally { key?.fill(0); await file.close(); }
}

/** The bytes from `start` up to `end`. A stream would close the file under its owner when the pipeline fails. */
async function* bytesOf(file: FileHandle, start: number, end: number): AsyncGenerator<Buffer> {
  for (let at = start; at < end;) {
    const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(256 * 1024, end - at)), 0, null, at);
    if (!bytesRead) throw new Error(UNSUPPORTED);
    at += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

const diskFull = (error: unknown): PublicError | null =>
  (error as NodeJS.ErrnoException).code === "ENOSPC" ? new PublicError("The disk is full. Free some space and try again. Nothing was restored.", 507) : null;

/** The tar's length as a compressed file's header claims it, or null for every other file. Nobody has checked it yet: use it only to refuse. */
export function claimedTarBytes(path: string): number | null {
  const start = Buffer.alloc(MAGIC_V2.length + V2_FIELDS_BYTES);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { if (readSync(fd, start, 0, start.length, 0) !== start.length) return null; } finally { closeSync(fd); }
  if (!start.subarray(0, MAGIC_V2.length).equals(MAGIC_V2) || start.readUInt8(MAGIC_V2.length) !== CODEC_ZSTD) return null;
  const claimed = start.readBigUInt64BE(MAGIC_V2.length + 1);
  return claimed > BigInt(MAX_WORKSPACE_BACKUP_UPLOAD_BYTES) ? null : Number(claimed);
}

/** What a version 2 header says about its payload: null when the payload is the tar itself. Throws for a header that no export writes. */
function packedTar(fields: Buffer, payloadBytes: number, deps: CodecDeps): { tarBytes: number; zstd: Zstd } | null {
  const codec = fields.readUInt8(0);
  const declared = fields.readBigUInt64BE(1);
  if (codec !== CODEC_NONE && codec !== CODEC_ZSTD) throw new Error("This backup needs a newer Seira to restore.");
  if (declared < BigInt(MIN_TAR_BYTES) || declared > BigInt(MAX_WORKSPACE_BACKUP_UPLOAD_BYTES)) throw new Error(WRONG_LENGTH);
  const tarBytes = Number(declared);
  if (codec === CODEC_NONE) {
    if (tarBytes !== payloadBytes) throw new Error(WRONG_LENGTH);
    return null;
  }
  if (!ratioAllows(tarBytes, payloadBytes, deps.ratioFloor)) throw new Error("This backup declares far more data than its size allows. Nothing was restored.");
  const zstd = zstdOf(deps.zlib ?? nodeZlib);
  if (!zstd) throw new Error("This backup needs a newer Seira to restore.");
  return { tarBytes, zstd };
}

async function unpack(payload: string, tarPath: string, { tarBytes, zstd }: { tarBytes: number; zstd: Zstd }): Promise<void> {
  const decompress = zstd.createZstdDecompress({ params: { [zstd.constants.ZSTD_d_windowLogMax]: IMPORT_WINDOW_LOG_MAX } });
  try {
    await pipeline(createReadStream(payload), decompress, exactBytes(tarBytes, WRONG_LENGTH), createWriteStream(tarPath, { flags: "wx", mode: 0o600 }));
  } catch (error) {
    // The decoder's own codes. A disk error keeps its text.
    if (!/^Z(?:STD)?_/.test((error as NodeJS.ErrnoException).code ?? "")) throw diskFull(error) ?? error;
    throw new Error("The compressed data in this backup is damaged or not supported. Nothing was restored.", { cause: error });
  }
}
