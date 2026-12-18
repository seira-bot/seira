# Issue 1328 — design: compression of the workspace export

Part of #396. This note is a design only. No product code changes with it. One implementation issue is made from it after review.

## Decision

Compress the tar with zstd (level 3, window 2 MiB) before AES-256-GCM, in a new container version `SEIRA-WORKSPACE-2`. The header carries the codec and the exact length of the tar. Both are in the GCM additional data, so they are authenticated with the rest of the file. On import, nothing is decompressed until the GCM tag has been checked. The decompressor then writes at most the declared length, and stops at the first byte past it. Files made by earlier versions (`SEIRA-WORKSPACE-1` and the legacy magic) are read exactly as today, and a compressed payload inside them is still refused.

Compression does not solve the size problem in #396 alone. On the install that #396 reports, most of the 2.07 GB was rendered video and media in conversation work folders, which zstd cannot shrink. Leaving out work folders (already on `main`) is the larger win. Compression shrinks what is left by about four times.

## What the code does today

All references are to `server/workspace-backup.ts` and `server/workspace-backup-stream.ts` on `main`.

- **Export.** Pass 1 reads every file for its size and SHA-256. Pass 2 (`archiveBlocks`) streams `manifest.json`, `data/` and every entry as a plain tar straight into `createCipheriv("aes-256-gcm")`. The file is `MAGIC | salt (16) | IV (12) | ciphertext | tag (16)`, with `MAGIC = "SEIRA-WORKSPACE-1\n"`. The header is the GCM additional data. The key comes from scrypt (N = 2^17, r = 8). The export reports the SHA-256 of the whole encrypted file.
- **Import.** `decryptArchive` checks the file size (at most `MAX_WORKSPACE_BACKUP_UPLOAD_BYTES`, 10 GiB + 256 MiB), reads the magic, derives the key, and streams the ciphertext into `archive.tar`. GCM `final()` checks the tag at the end. On a bad tag the file is removed and nothing is parsed. `inspectTar` then refuses a payload that starts with the gzip or zstd magic, so that `tar` never auto-decompresses. It lists the tar with these limits: only `File` and `Directory`, no traversal, no duplicate or case-twin names, at most 100,002 entries, and at most 10 GiB + 16 MiB of entry bytes. `tar.x` extracts into `staged/`. `validateStaged` checks every file against the manifest (size and SHA-256).
- **Limits.** `MAX_WORKSPACE_BACKUP_BYTES` = 10 GiB of file data, `MAX_WORKSPACE_BACKUP_FILES` = 100,000, `MAX_METADATA_BYTES` = 16 MiB.
- **Disk.** Export: `assertBackupSpace` checks for the data size, the database copies, and 64 MiB of margin. Import has no disk check. It holds the upload, `archive.tar` and `staged/` at the same time, so it needs about three times the tar size.

The tar is never compressed today, so the size of the export is the size of the data.

## Measurements

The workload here is synthetic, from this repository. Machine: 4 vCPU container, Node 24.24.0 (`process.versions.zstd` 1.6.0), the built-in `node:zlib`, one thread, buffers in memory. The scripts are not committed. They build three inputs:

- **text**: 47.7 MiB of `docs/**/*.md` and `server/**/*.ts`, which stands in for memory, instructions and JSON.
- **messages.db**: 226.7 MiB of SQLite. It has the `messages` schema of the server tests and an FTS5 index, with 120,000 rows made from those paragraphs.
- **media**: 141.6 MiB of the PNG, MP4 and GIF files under `docs/`.

Output size is a percentage of the input. Speeds are MiB/s of input. Other jobs were using the machine during the runs, so treat the speeds as lower bounds and compare them only with each other.

| Codec | text size | messages.db size | media size | Compress MiB/s (text / db / media) | Decompress MiB/s (text / db / media) |
| --- | --- | --- | --- | --- | --- |
| gzip level 1 | 29.6% | 30.3% | 93.1% | 74 / 101 / 34 | 173 / 279 / 137 |
| gzip level 6 | 24.5% | 27.3% | 92.8% | 33 / 52 / 29 | 221 / 313 / 177 |
| zstd level 1 | 27.6% | 28.5% | 93.9% | 199 / 372 / 378 | 273 / 551 / 866 |
| **zstd level 3** | **24.6%** | **26.2%** | **92.0%** | **138 / 214 / 160** | **443 / 543 / 579** |
| zstd level 9 | 20.4% | 23.5% | 90.7% | 37 / 60 / 60 | 482 / 469 / 479 |
| brotli quality 4 | 22.4% | 24.2% | 92.2% | 64 / 91 / 80 | 321 / 318 / 172 |

For comparison, AES-256-GCM ran at 633 MiB/s on the same machine. zstd level 3 is therefore the slowest step of an export, but it stays above the speed of a typical disk read or upload.

Worst-case expansion, measured on 1 GiB of zeros:

| Codec | Compressed size | Ratio |
| --- | --- | --- |
| gzip level 6 | 1,043,656 bytes | 1,029:1 (deflate cannot exceed about 1,032:1) |
| zstd level 3 | 32,791 bytes | 32,745:1 |
| brotli quality 4 | 1,617 bytes | 664,033:1 |

So 4 GiB of zeros fits in a zstd file of 131,148 bytes. The format limits below must hold without help from the codec.

### Estimate for the reported install

These are estimates, not measurements of that install. In #396 the archive was 2.07 GB, and most of it was media in `task-workspaces/`. Take the media share as 70–90%, media at about 95% (video compresses less than the PNG-heavy sample), and the rest at about 26%:

| | Media share 70% | Media share 90% |
| --- | --- | --- |
| Full export, zstd level 3 | about 1.5 GB (−26%) | about 1.8 GB (−12%) |
| Work folders left out, no compression | about 0.6 GB | about 0.2 GB |
| Work folders left out, zstd level 3 | about 0.16 GB | about 0.05 GB |

At about 150–200 MiB/s, zstd level 3 adds about 10–15 s of CPU time to a 2 GB export on this machine. Decompression adds about 4–5 s.

## Options

| | A. gzip (deflate) stream | **B. zstd stream** | C. brotli stream | D. compress each file in the tar | E. no compression |
| --- | --- | --- | --- | --- | --- |
| Size (text and databases) | 25–27% at level 6 | 25–26% at level 3 | 22–24% | like A or B | 100% |
| Compression speed | 30–50 MiB/s, which makes a 2 GB export about a minute slower | 140–210 MiB/s | 65–90 MiB/s | like A or B | — |
| Worst-case ratio | about 1,032:1, a property of the codec | about 32,000:1 | about 660,000:1 | per file | 1:1 |
| Decoder memory | 32 KiB window | Set by `ZSTD_d_windowLogMax`: 8 MiB here | up to 16 MiB, or 1 GiB with large windows | per file | — |
| In `node:zlib` | yes | yes, in Node ≥ 22.15 / 23.8 | yes | yes | — |
| Change to the tar and its checks | none | none | none | The tar sizes stop matching the files. `tar.x` and `validateStaged` must be replaced with our own extractor. | none |

- **A (gzip)** has a ratio bounded by the codec itself, which is attractive. But it is three to five times slower than zstd and gives the same size. The format limits below are needed anyway, so the bounded ratio adds little.
- **C (brotli)** gives the smallest files at a similar speed to gzip. It has the worst bomb ratio and a large maximum window, and decompresses media slowly.
- **D (each file alone)** would let the exporter store media as is, and would bound the ratio of each file. But the tar entry sizes would stop matching the manifest, and `tar.x` would write compressed bytes to disk. It would need a new extractor and new parsing of untrusted input, which is the largest attack surface of the five.
- **E (no compression)** with work folders left out already solves most of #396. It stays the fallback (see Compatibility).
- **B (zstd)** stores incompressible blocks raw, so a media-heavy export costs little CPU for little gain. It is the fastest by a wide margin, and its decoder memory is bounded by one parameter.

Recommendation: **B**, at level 3 with `ZSTD_c_windowLog` 21 (2 MiB) and the content checksum on. Levels above 3 save another 2–4 points and cost three to four times the CPU time. The level is not part of the format, so it can change later without breaking compatibility.

## Container format v2

```
"SEIRA-WORKSPACE-2\n"   18 bytes
codec                    1 byte   0 = none, 1 = zstd; any other value is refused
tarBytes                 8 bytes  uint64 big-endian: exact length of the uncompressed tar
salt                    16 bytes
iv                      12 bytes
ciphertext               AES-256-GCM over the compressed tar
tag                     16 bytes
```

The additional data is the whole 55-byte header, as in v1. A changed codec byte or a changed `tarBytes` fails the tag check. The key derivation, the cipher, the tag position, the inner tar and the manifest (`summary.version: 1`) stay the same. The inner format does not change, so its version does not change.

**Compress, then encrypt.** The order is `archiveBlocks → zstd → AES-256-GCM → file`. Ciphertext does not compress, so the other order gains nothing. The SHA-256 that the export reports stays a hash of the encrypted file. Range download, resumable upload and the move-out grant work on those bytes and do not change.

**Known length.** `archiveBlocks` is deterministic from pass 1: each header, any PAX header, each size padded to 512 bytes, and the 1,024-byte end. So `tarBytes` is computed before the first byte is written, by one function that `archiveBlocks` shares. The export counts the bytes that go into the compressor. If the count is different, the export fails. Today a file that changes between the passes already stops the export.

## Import order and limits

Each step finishes before the next step starts.

1. **Header, not yet trusted.** Read the magic. For v2, read the codec and `tarBytes`. Refuse an unknown codec, `tarBytes` < 1,024, or `tarBytes` > `MAX_WORKSPACE_BACKUP_UPLOAD_BYTES`. Also apply the ratio rule (rule 3 below) to the payload length (file size − 55 − 16). These checks happen before scrypt, so a bad file costs no key derivation. They are not trusted yet. The tag check makes them binding.
2. **Authenticate.** Derive the key, decrypt into `payload.zst`, and check the tag at `final()`. This is the same code as `decryptArchive` today. The written plaintext is at most the size of the upload, which is already capped. On a bad tag the file is removed and nothing is decompressed.
3. **Disk check.** The header is now authenticated. Check that the data folder's disk has `tarBytes` × 2 + 64 MiB free (the tar and `staged/`). Otherwise stop with the same "needs about X GB, Y GB free" message as the export. v1 has no such check today.
4. **Decompress with limits** into `archive.tar` (`createZstdDecompress`, then a counting `Transform`, then the file):
   - **Size**: the counter fails the pipeline before writing the first chunk that would pass `tarBytes`. Streams apply backpressure, so at most one output chunk (16 KiB) is decoded past the limit, and none of it is written. If the stream ends short of `tarBytes`, the import also fails. The exact length holds the total under the v1 cap, `MAX_WORKSPACE_BACKUP_UPLOAD_BYTES`.
   - **Memory**: `ZSTD_d_windowLogMax` 23 (8 MiB) refuses a frame that asks for a larger window with "Frame requires too much memory for decoding", before it allocates. Exports use window 21, so this leaves room.
   - **Ratio**: `tarBytes` may be at most 1,000 × the compressed payload, or at most 1 GiB, whichever is larger. This is checked in step 1, and again on the authenticated values. Measured real data is 1.1–4:1, and the zero bomb is 32,745:1. The exact length and the disk check already bound CPU and disk. The ratio rule is defense in depth: a small file cannot claim a 10 GiB tar and keep the server busy for a minute. If an export of more than 1 GiB passes 1,000:1 (only nearly empty data, such as preallocated zero files), the exporter writes that export again with codec 0. This rare case is shown as a warning.
   - **No nesting**: after decompression, the gzip/zstd magic sniff in `inspectTar` runs on `archive.tar` as today. A compressed payload inside the compressed payload is refused.
   - `payload.zst` is removed when this step ends.
5. **Entry count and paths.** `inspectTar`, `tar.x` and `validateStaged` run unchanged on `archive.tar`. They keep the limits of 100,002 entries, 10 GiB + 16 MiB of entry bytes, `File`/`Directory` only, and checks of every name, size and SHA-256 against the manifest. Entry limits are enforced while the tar listing streams, before anything is extracted, as today.

The peak disk use on import is the upload, the payload and then the tar, and after that the upload, the tar and `staged/`. With compression the payload is no larger than the tar, so the peak is never above v1 for the same data.

zlib streams run on the libuv thread pool, so decoding does not block the event loop. The import continues to run under the backup maintenance lock.

An alternative to step 2 is to check the tag in one pass without writing, then decrypt again into the decompressor. This saves the payload write. It reads the upload twice, and it relies on the upload not changing between the two passes. That file is our own, with mode 0600, in `.backups/uploads/`. The saving is small, so the write-then-decompress order is the recommendation.

## Compatibility

| File | Read by a server with this design | Read by an older server |
| --- | --- | --- |
| Legacy magic, v1 (`SEIRA-WORKSPACE-1`) | yes, unchanged. A compressed payload inside is still refused. | yes |
| v2, codec 0 | yes | no: "This is not a supported encrypted workspace backup." |
| v2, codec 1 (zstd) | yes | no: same message |

- A move from a newer server to an older one is already refused today ("This backup was made by a newer Seira version"). v2 only changes the error message an older server shows. The new server in a move (#1324–#1327) is the one that restores, and it is the same version or newer.
- The exporter writes v1 (no compression) when `zlib.createZstdCompress` does not exist. The desktop server runs on Electron's Node, so the implementation checks for zstd at startup instead of assuming the Node version. A server without zstd refuses v2 codec 1 with a clear message ("This backup needs a newer Seira to restore").
- There is no user option for compression in the first version. If a target that cannot read v2 turns up, a "compatible export" switch can write v1.
- The export disk check (`backupSpaceNeeded`) remains an upper bound. zstd adds at most about 1/256 to incompressible data, which is covered by the 64 MiB margin up to about 16 GiB, and the data cap is 10 GiB.
- The file name (`.seirabackup`), the routes and the reported fields do not change. `bytes` in the export response becomes the compressed size.

## Security notes

- **Length side channel.** Compression before encryption makes the file size depend on the content (CRIME/BREACH). To use this, an attacker would have to put chosen text into the workspace (for example a message to a bot), see the size of many exports, and have the person export again each time. Exports are started by hand, and secrets, sign-ins and webhook secrets are left out of the backup. The remaining risk is low and is accepted here. Revisit it if scheduled or automatic exports are added. Fixed-size padding would then be the fix.
- **Authenticated before parsed.** No zstd byte reaches the decoder before the tag is checked. A bomb is therefore possible only from someone who knows the backup password, for example a file sent to the person with its password. The limits above hold in that case too.
- **No new parser for untrusted data.** The tar and manifest checks do not change. The new code is a byte counter, a header parser of fixed length, and the zstd decoder in Node.

## Test plan

The tests go in `server/workspace-backup.test.ts` and use the existing `encryptedPayload` helper, extended to write a v2 header. Each refusal also checks that `.backups/` is left empty.

1. **Round trip**: a v2 export with zstd stages and restores. Every manifest entry matches. The reported SHA-256 matches the file. The file is smaller than the tar for a text workspace.
2. **Old files**: the existing v1 and legacy magic tests pass unchanged, including "zstd is refused like gzip" for a v1 file.
3. **Bomb fixture**: a v2 file, encrypted with the right password, declares `tarBytes` = 1 MiB. Its payload is 64 frames of `zstdCompressSync(Buffer.alloc(64 MiB))` (about 2 KiB each, 4 GiB decoded), made in the test and not committed. Staging fails with the size error, `archive.tar` never passes 1 MiB plus one chunk, and the test ends in under a second. Mutation check: remove the counter, and the test fails.
4. **Declared size too large**: `tarBytes` > `MAX_WORKSPACE_BACKUP_UPLOAD_BYTES` is refused, and scrypt is not called (spy).
5. **Ratio**: `tarBytes` = 4 GiB over a 128 KiB payload is refused before decompression.
6. **Short stream**: a payload that decodes to fewer bytes than `tarBytes` is refused.
7. **Window**: a frame made with `ZSTD_c_windowLog` 27 and long-distance matching over more than 8 MiB of input is refused by the decoder limit. This was checked for this note: the decoder refuses it with "Frame requires too much memory for decoding".
8. **Nesting**: a zstd payload that decodes to a gzip stream, or to another zstd stream, is refused by the sniff.
9. **Header tamper**: changing the codec byte from 1 to 0, or any byte of `tarBytes`, fails the tag check ("The backup password is incorrect, or the backup file is damaged").
10. **Unknown codec**: codec 2 is refused before scrypt.
11. **Disk**: a fake `statfs` with less than `tarBytes` × 2 free refuses before decompression, with the size message.
12. **Entry count**: a v2 payload with 100,003 tar entries is refused by `inspectTar`, as for v1.
13. **Export length**: a file that grows between pass 1 and pass 2 still stops the export, and the counted length equals `tarBytes` in a normal export.
14. **No zstd**: with `createZstdCompress` stubbed out, the export writes v1 and restores.

## Scope of the implementation issue

| Target | Where | Kind |
| --- | --- | --- |
| v2 header, codec, `tarBytes`, compression in the pipeline | `server/workspace-backup.ts` (`createWorkspaceBackupSnapshot`, `decryptArchive`, `stageWorkspaceBackup`), possibly one new `server/workspace-backup-codec.ts` for the header and the counter | product |
| `tarBytes` computed with `archiveBlocks` | `server/workspace-backup-stream.ts` | product |
| Magic v2 accepted | `server/workspace-backup-legacy.ts` `readBackupMagic` | product |
| Import disk check | `server/workspace-backup-space.ts` | product |
| Tests 1–14 | `server/workspace-backup.test.ts`, `server/workspace-backup-stream.test.ts` | test |

Expected size: M. HTTP routes, the UI, the move-out grant and the upload and download code do not change.

## Not in scope

Per-file compression, a user setting for the level, compression of the move-in transfer separately from the file, and padding against the length side channel.
