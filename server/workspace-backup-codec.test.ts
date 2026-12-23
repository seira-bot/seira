import { createCipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import * as zlib from "node:zlib";
import { Header } from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimedTarBytes, exactBytes, MAX_WORKSPACE_BACKUP_UPLOAD_BYTES, openArchive, STORED_NOTE, writeArchive, type CodecDeps } from "./workspace-backup-codec.ts";
import { createWorkspaceBackupSnapshot, stagedWorkspaceData, stageWorkspaceBackup } from "./workspace-backup.ts";

const PASSWORD = "fixture-backup-password-only";
const MIB = 1024 ** 2;
const V2_HEADER_BYTES = 55;
const { ZSTD_c_enableLongDistanceMatching, ZSTD_c_windowLog } = zlib.constants;
const scratch: string[] = [];
const folder = () => { const path = mkdtempSync(join(tmpdir(), "seira-backup-codec-")); scratch.push(path); return path; };
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
const keyFor = (salt: Buffer) => scryptSync(PASSWORD, salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * MIB });

/** A version 2 file with the right password, whatever its header claims. */
function sealed(payload: Buffer, header: { tarBytes: number | bigint; codec?: number }): string {
  const salt = randomBytes(16), iv = randomBytes(12), fields = Buffer.alloc(9);
  fields.writeUInt8(header.codec ?? 1, 0);
  fields.writeBigUInt64BE(BigInt(header.tarBytes), 1);
  const opening = Buffer.concat([Buffer.from("SEIRA-WORKSPACE-2\n"), fields, salt, iv]);
  const cipher = createCipheriv("aes-256-gcm", keyFor(salt), iv);
  cipher.setAAD(opening);
  const path = join(folder(), "x.seirabackup");
  writeFileSync(path, Buffer.concat([opening, cipher.update(payload), cipher.final(), cipher.getAuthTag()]));
  return path;
}
async function refused(file: string, message: RegExp, deps: CodecDeps = {}, password = PASSWORD) {
  const target = folder();
  await expect(stageWorkspaceBackup(target, file, { password }, deps)).rejects.toThrow(message);
  expect(readdirSync(join(target, ".backups"))).toEqual([]);
}
/** A password too short for the key derivation: only a refusal that comes before the derivation can name another reason. */
const refusedBeforeTheKey = (file: string, message: RegExp, deps?: CodecDeps) => refused(file, message, deps, "short");

function textWorkspace(): string {
  const root = folder();
  mkdirSync(join(root, "workspaces", "bot"), { recursive: true });
  writeFileSync(join(root, "workspaces", "bot", "notes.md"), "A line of synthetic notes that repeats.\n".repeat(20_000));
  writeFileSync(join(root, "workspaces", "bot", `${"long-name-".repeat(14)}.txt`), "synthetic");
  writeFileSync(join(root, "workspaces", "bot", "image.bin"), randomBytes(100_001));
  writeFileSync(join(root, "empty.md"), "");
  return root;
}
const magicOf = (path: string) => readFileSync(path).subarray(0, 18).toString("latin1");

describe("a compressed export", () => {
  it("restores every file, is smaller than its data, and reports its own hash", async () => {
    const root = textWorkspace();
    const made = await createWorkspaceBackupSnapshot(root, { password: PASSWORD });
    const bytes = readFileSync(made.path);
    expect(magicOf(made.path)).toBe("SEIRA-WORKSPACE-2\n");
    expect(bytes[18]).toBe(1);
    expect(made.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(bytes.length).toBeLessThan(made.summary.bytes / 4);
    expect(made.summary.warnings).not.toContain(STORED_NOTE);

    const target = folder();
    const staged = await stageWorkspaceBackup(target, made.path, { password: PASSWORD });
    const { data } = stagedWorkspaceData(target, staged.id);
    for (const path of ["empty.md", ...readdirSync(join(root, "workspaces", "bot")).map((name) => `workspaces/bot/${name}`)]) {
      expect(readFileSync(join(data, path)).equals(readFileSync(join(root, path)))).toBe(true);
    }
    expect(readdirSync(join(target, ".backups", staged.id)).sort()).toEqual(["ready.json", "staged"]);
  });

  it("declares the exact length of the tar, long names included", async () => {
    const made = await createWorkspaceBackupSnapshot(textWorkspace(), { password: PASSWORD });
    const tar = join(folder(), "archive.tar");
    await openArchive(made.path, tar, PASSWORD);
    expect(Number(readFileSync(made.path).readBigUInt64BE(19))).toBe(statSync(tar).size);
  });

  it("writes the earlier format on a runtime without zstd or without its window limit, and restores it", async () => {
    const { ZSTD_d_windowLogMax: _limit, ...unlimited } = zlib.constants;
    for (const runtime of [{}, { ...zlib, constants: unlimited as typeof zlib.constants }]) {
      const made = await createWorkspaceBackupSnapshot(textWorkspace(), { password: PASSWORD }, undefined, { zlib: runtime });
      expect(magicOf(made.path)).toBe("SEIRA-WORKSPACE-1\n");
      expect((await stageWorkspaceBackup(folder(), made.path, { password: PASSWORD })).summary.files).toBe(made.summary.files);
    }
  });

  it("saves data that shrinks too far without compression, says so, and restores it", async () => {
    const root = folder();
    writeFileSync(join(root, "disk.img"), Buffer.alloc(32 * MIB));
    const made = await createWorkspaceBackupSnapshot(root, { password: PASSWORD }, undefined, { ratioFloor: MIB });
    const bytes = readFileSync(made.path);
    expect(bytes[18]).toBe(0);
    expect(bytes.length).toBe(Number(bytes.readBigUInt64BE(19)) + V2_HEADER_BYTES + 16);
    expect(made.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(made.summary.warnings).toContain(STORED_NOTE);
    expect((await stageWorkspaceBackup(folder(), made.path, { password: PASSWORD }, { ratioFloor: MIB })).summary.files).toBe(1);
  });

  it("never uses one IV for both writes", async () => {
    const path = join(folder(), "x.seirabackup"), headers: string[] = [], salt = randomBytes(16);
    const blocks = function* () {
      headers.push(readFileSync(path).subarray(43, V2_HEADER_BYTES).toString("hex"));
      yield Buffer.alloc(8 * MIB);
    };
    expect((await writeArchive(path, { key: keyFor(salt), salt, tarBytes: 8 * MIB, blocks }, { ratioFloor: MIB })).stored).toBe(true);
    headers.push(readFileSync(path).subarray(43, V2_HEADER_BYTES).toString("hex"));
    expect(headers).toHaveLength(3);
    expect(headers[1]).toBe(headers[2]);
    expect(headers[0]).not.toBe(headers[1]);
  });

  it.each([1023, 1025])("fails when the tar has %i bytes instead of the declared 1024", async (length) => {
    const salt = randomBytes(16);
    for (const runtime of [undefined, {}]) {
      const source = { key: keyFor(salt), salt, tarBytes: 1024, blocks: () => [Buffer.alloc(length)] };
      await expect(writeArchive(join(folder(), "x"), source, { zlib: runtime })).rejects.toThrow(/changed size during backup/);
    }
  });

  it("refuses a tar that no import accepts, before it writes a file", async () => {
    const directory = folder();
    const source = { key: randomBytes(32), salt: randomBytes(16), tarBytes: MAX_WORKSPACE_BACKUP_UPLOAD_BYTES + 1, blocks: () => [] };
    await expect(writeArchive(join(directory, "x"), source)).rejects.toThrow(/10 GB backup limit/);
    expect(readdirSync(directory)).toEqual([]);
  });
});

describe("an import of a version 2 file", () => {
  it("stops a decompression bomb at the declared length", async () => {
    const frame = zlib.zstdCompressSync(Buffer.alloc(64 * MIB));
    const bomb = sealed(Buffer.concat(Array.from({ length: 64 }, () => frame)), { tarBytes: MIB });
    await refused(bomb, /do not match the size it declares/);
    const work = folder();
    await expect(openArchive(bomb, join(work, "archive.tar"), PASSWORD)).rejects.toThrow(/do not match the size/);
    expect(statSync(join(work, "archive.tar")).size).toBeLessThanOrEqual(MIB);
  });

  it("never passes on a chunk that goes past the length", async () => {
    const passed: Buffer[] = [];
    const counter = exactBytes(4, "too long");
    counter.on("data", (chunk: Buffer) => passed.push(chunk));
    const failure = new Promise((resolve) => counter.once("error", resolve));
    counter.write(Buffer.from("abc"));
    counter.write(Buffer.from("def"));
    expect(await failure).toMatchObject({ message: "too long" });
    expect(Buffer.concat(passed).toString()).toBe("abc");
  });

  it("refuses a payload that ends before the declared length", () =>
    refused(sealed(zlib.zstdCompressSync(Buffer.alloc(2048)), { tarBytes: 4096 }), /do not match the size it declares/));

  it("refuses a cut or damaged frame", async () => {
    const frame = zlib.zstdCompressSync(randomBytes(4096));
    await refused(sealed(frame.subarray(0, frame.length - 100), { tarBytes: 4096 }), /damaged or not supported/);
    await refused(sealed(randomBytes(4096), { tarBytes: 4096 }), /damaged or not supported/);
  });

  it.each([
    ["more than an import may hold", MAX_WORKSPACE_BACKUP_UPLOAD_BYTES + 1],
    ["a number past what a file size can be", 2n ** 64n - 1n],
    ["less than an empty tar", 1023],
  ])("refuses a declared length of %s before the key is derived", (_name, tarBytes) =>
    refusedBeforeTheKey(sealed(Buffer.alloc(2048), { tarBytes }), /do not match the size it declares/));

  it("refuses a ratio that no export writes before the key is derived", () =>
    refusedBeforeTheKey(sealed(Buffer.alloc(128 * 1024), { tarBytes: 4 * 1024 ** 3 }), /declares far more data/));

  it("refuses an unknown codec before the key is derived", () =>
    refusedBeforeTheKey(sealed(Buffer.alloc(2048), { tarBytes: 2048, codec: 2 }), /needs a newer Seira/));

  it("refuses an uncompressed payload of another length before the key is derived", () =>
    refusedBeforeTheKey(sealed(Buffer.alloc(2048), { tarBytes: 4096, codec: 0 }), /do not match the size it declares/));

  it("refuses a compressed file on a runtime that cannot limit the decoder's memory", async () => {
    const { ZSTD_d_windowLogMax: _limit, ...unlimited } = zlib.constants;
    const file = sealed(zlib.zstdCompressSync(Buffer.alloc(2048)), { tarBytes: 2048 });
    for (const runtime of [{}, { ...zlib, constants: unlimited as typeof zlib.constants }]) await refusedBeforeTheKey(file, /needs a newer Seira/, { zlib: runtime });
  });

  it("refuses a frame that asks for a window over 8 MiB", async () => {
    const half = randomBytes(9 * MIB);
    const tar = Buffer.concat([half, half]);
    const wide = zlib.zstdCompressSync(tar, { params: { [ZSTD_c_windowLog]: 27, [ZSTD_c_enableLongDistanceMatching]: 1 } });
    await refused(sealed(wide, { tarBytes: tar.length }), /damaged or not supported/);
  });

  it("refuses a compressed payload inside the compressed payload", async () => {
    for (const inner of [zlib.gzipSync(randomBytes(4096)), zlib.zstdCompressSync(randomBytes(4096))]) {
      await refused(sealed(zlib.zstdCompressSync(inner), { tarBytes: inner.length }), /Compressed payloads are not supported/);
    }
  });

  it("refuses a header changed after the export", async () => {
    const made = await createWorkspaceBackupSnapshot(textWorkspace(), { password: PASSWORD });
    const original = readFileSync(made.path);
    const change = (edit: (bytes: Buffer) => void) => { const bytes = Buffer.from(original); edit(bytes); const path = join(folder(), "x"); writeFileSync(path, bytes); return path; };
    await refused(change((bytes) => { bytes[26] ^= 1; }), /password is incorrect, or the backup file is damaged/);
    await refused(change((bytes) => { bytes[18] = 0; bytes.writeBigUInt64BE(BigInt(bytes.length - V2_HEADER_BYTES - 16), 19); }), /password is incorrect, or the backup file is damaged/);
  });

  it("starts no decoder before the tag of the whole file is checked", async () => {
    const bytes = readFileSync(sealed(zlib.zstdCompressSync(Buffer.alloc(2048)), { tarBytes: 2048 }));
    const decoder = vi.fn(zlib.createZstdDecompress);
    const open = (path: string) => openArchive(path, join(folder(), "archive.tar"), PASSWORD, { zlib: { ...zlib, createZstdDecompress: decoder } });
    const path = join(folder(), "x");
    writeFileSync(path, bytes);
    await open(path);
    expect(decoder).toHaveBeenCalledTimes(1);
    decoder.mockClear();
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(path, bytes);
    await expect(open(path)).rejects.toThrow(/password is incorrect, or the backup file is damaged/);
    expect(decoder).not.toHaveBeenCalled();
  });

  it("names a full disk, not a damaged backup", async () => {
    const file = sealed(zlib.zstdCompressSync(Buffer.alloc(2048)), { tarBytes: 2048 });
    const full = () => new Transform({ transform: (_chunk, _encoding, done) => done(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })) });
    await expect(openArchive(file, join(folder(), "archive.tar"), PASSWORD, { zlib: { ...zlib, createZstdDecompress: full as never } })).rejects.toMatchObject({ message: expect.stringContaining("The disk is full"), status: 507 });
  });

  it("tells the unpacked size of a compressed file only", async () => {
    expect(claimedTarBytes(sealed(Buffer.alloc(64), { tarBytes: 5000 }))).toBe(5000);
    expect(claimedTarBytes(sealed(Buffer.alloc(64), { tarBytes: 5000, codec: 0 }))).toBeNull();
    expect(claimedTarBytes(sealed(Buffer.alloc(64), { tarBytes: 2n ** 64n - 1n }))).toBeNull();
    const other = join(folder(), "x");
    for (const bytes of [Buffer.from("SEIRA-WORKSPACE-1\n".padEnd(80, "\x01")), Buffer.alloc(3)]) { writeFileSync(other, bytes); expect(claimedTarBytes(other)).toBeNull(); }
  });

  it("refuses a file cut inside its header", async () => {
    const path = join(folder(), "x");
    writeFileSync(path, readFileSync(sealed(Buffer.alloc(2048), { tarBytes: 2048 })).subarray(0, 65));
    await refusedBeforeTheKey(path, /not a supported encrypted workspace backup/);
  });

  it("checks the disk before it unpacks", async () => {
    const made = await createWorkspaceBackupSnapshot(textWorkspace(), { password: PASSWORD });
    const tarBytes = Number(readFileSync(made.path).readBigUInt64BE(19));
    const free = (bytes: number) => ({ statfs: () => ({ bavail: bytes, bsize: 1 }) });
    // The payload is gone before the files come out of the tar, so its bytes count as free by then.
    const needed = tarBytes * 2 - (statSync(made.path).size - V2_HEADER_BYTES - 16) + 64 * MIB;
    await refused(made.path, /Opening this backup needs about \d+ MB of free disk space, and \d+ MB is free/, free(needed - 1));
    await expect(openArchive(made.path, join(folder(), "archive.tar"), PASSWORD, free(needed - 1))).rejects.toMatchObject({ status: 507 });
    expect((await stageWorkspaceBackup(folder(), made.path, { password: PASSWORD }, free(needed))).summary.files).toBe(4);
  });

  it("refuses more entries than an import may hold", async () => {
    const block = (path: string) => { const bytes = Buffer.alloc(512); new Header({ path, type: "Directory", size: 0, mode: 0o700 }).encode(bytes); return bytes; };
    const tar = Buffer.concat([...Array.from({ length: 100_003 }, (_, index) => block(`data/${index}`)), Buffer.alloc(1024)]);
    await refused(sealed(zlib.zstdCompressSync(tar), { tarBytes: tar.length }), /unsafe, duplicate or unsupported entries/);
  });
});
