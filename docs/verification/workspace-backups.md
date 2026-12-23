# Full workspace backups

## User path

Settings → Import & export → Take things out → **Export full backup**, then password and confirmation →
encrypted `.seirabackup` download. Import uses a native file input, password,
validated preview and an explicit **REPLACE** confirmation. It is replacement,
not an additive team import. Click **Restart and restore** on the local desktop
to quit and reopen it; closing only its window does not restart the server.
A hosted server must restart before its browser's **Retry** can finish recovery.
No restore writes into a running Store. The native-button workflow is exercised
by the [company-backup fixture](company-backups.md).

The previous workspace is retained under `.backups/safety-<restore-id>/data`.
Keep this copy until the restored workspace is checked. Do not publish it.
The downloaded archive is encrypted; private staging and safety directories
are not. They contain private workspace data and require normal host/disk
protection. The latest successful restore's staging is retained for recovery.

Saved account credentials and connections are not transferred. Reconnect on a
new machine; existing credentials and connections on the destination remain
unchanged. The same goes for passkeys, sign-in sessions and the record of who
was removed; an older backup that still holds these files restores without them.
Conversations, drafts and user files are not automatically redacted and may still contain pasted secrets, so the archive must remain private.

## Launch and drive

```sh
node --experimental-strip-types scripts/verify-workspace-backup.ts
```

This recipe accepts no live URL. It launches two owned fake-engine servers with
temporary data and homes, creates a real conversation, profile, memory, reviewed
skill and attachment, exports via the real HTTP route, and uploads to the second
workspace. Then the second server pulls the same export straight from the first
one with a move-out sign-in: a wrong checksum fails and leaves no file, and a
download that is cut halfway resumes. One routine is still on at the first server,
and the restore status of the second must say so. The recipe validates that pulled file,
confirms replacement, then restarts that exact fixture.
It compares original IDs, history, attachment bytes and app-managed paths, saved
non-secret settings, credential exclusion and destination preservation,
browser-state allowlisting, and the automatic safety copy. It checks that the lockfile survives and generated directories stay on the source. It sends a new turn
through the restored conversation. Wrong passwords, wrong confirmation,
non-admin access and post-confirmation writes are rejected.

Keep its JSON output and the reported persistent log/evidence paths. The
permanent version is:

```sh
pnpm exec vitest run server/workspace-backup-workflow.test.ts --silent=false
```

## Move in from another server

On the old server, Settings → Import & export → Take things out → **Export full
backup** has the switch **Move to another server** when the page is open over
https. It gives one move code. On the new server, the row **Move in from another
server** in Settings → Import & export → Bring things in takes that code, shows the
old server's address, and follows the pull. The password, the preview and
**REPLACE** come after it, as for an uploaded file. The code is
`seira-move-1.` and the base64url of a JSON list: address, export id, token,
SHA-256. The app never stores it.

The same steps over HTTP:

1. On the old server, the reply of a new export holds its `id` and `sha256`.
   `POST /api/workspace-backup/move-out` with that `id` gives
   a `token` that reads this export and one number, how many routines are on
   there. It reads nothing else and ends with the export, after an hour at most.
2. On the new server, `POST /api/workspace-backup/move-in` with
   `{ address, id, token, sha256 }` answers 202 with a new `id`. The address must
   be public and use https.
3. `GET /api/workspace-backup/move-in/<id>` gives `state` (`pulling`, `ready` or
   `failed`), `received`, `total` and, after a failure, `error`. `DELETE` stops it.
   With the id that `preview` gave, `DELETE` removes the unpacked copy.
   The backup status reply gives the id of the last pull as `moveInId` until the
   file is validated or the pull is deleted, so a reloaded page finds it again.
4. A `ready` file goes to `preview` and `restore` by that `id`, as an upload does.

The pull resumes after a broken connection and stops after six tries that bring
no new bytes. It ends after an hour, or when the admin's sign-in ends. A failed
pull deletes its file. The token is never written to disk or to a log.

After the file passes its checksum, the new server asks the old one, with the export id,
`GET /api/workspace-backup/move-out/<id>/routines`, which answers
`{ on: <number> }`. The restore keeps that number, and the backup status reply
gives it as `oldServerRoutines`:

- `{ on: 2 }`: the checklist after the restore says that two routines were on at
  the old server when the backup was moved, and asks to turn them off there.
- `{ on: 0 }`: none were on. The checklist shows no row for it.
- `{ on: null }`: it could not be checked, for example because the old server is
  an older version, is a Team Cloud, cannot read its routines file, or did not
  answer in 10 seconds. The checklist says so. The move still succeeds.
- `null`: the last restore was not a move.

The number is a snapshot. A routine that somebody turns on at the old server
later is not seen, so turn the old server off when the move is done.

## Additional checks

Export worker behavior and repeatable latency measurements are documented in
[Backup responsiveness](backup-responsiveness.md).

```sh
pnpm exec vitest run server/workspace-backup.test.ts \
  server/workspace-backup-policy.test.ts \
  server/workspace-backup-http.test.ts \
  server/workspace-backup-move-in.test.ts \
  server/workspace-backup-move-in-address.test.ts \
  server/workspace-backup-old-routines.test.ts \
  server/workspace-backup-maintenance.test.ts \
  server/webhook-ingress.test.ts server/request-auth.test.ts
pnpm exec vitest run src/components/WorkspaceMoveIn.test.ts src/lib/workspace-move-code.test.ts
SEIRA_UI_E2E=1 pnpm exec vitest run scripts/testing/workspace-backup-ui.e2e.test.ts
```

The archive tests cover authenticated encryption, damaged/wrong-password files,
path traversal, links and duplicate entries, SQLite WAL rows, modified staging,
cross-directory path repair, interrupted replacement, credential exclusion,
destination credential preservation and recovery. The maintenance checks keep
ordinary requests, turns, schedulers and the separate webhook receiver from
writing during a snapshot.
Unknown external writers cannot be frozen: users must stop external editors and
managed desktops before exporting.

All tests use disposable workspaces and synthetic credential values, never the
user's keychain or live sign-ins. The renderer recipe drives the real Settings
screen in an isolated Chromium fixture with simulated backup endpoints; it checks the native
file input, password errors, preview and confirmation. Actual archive and restart
behavior is proved separately by the two-server recipe above.

## Limits and cleanup

Backups include this workspace's durable files and complete message records—not
saved account credentials/connections, remote VM disks, other workspaces, external
project files, external CLI/browser login homes, or live device sessions. The
10 GB and 100,000-entry limits fail visibly. Scheduled routines/webhooks are paused and
unfinished work is not replayed after restore. Known temporary sockets, leases,
tool downloads and caches are excluded, as are the Organization library's
downloaded catalog and release files (`org-library/catalog.json`,
`org-library/blobs/`); unknown special files are rejected.
If a configured provider login home is inside ordinary workspace files rather
than the excluded `providers/` directory, export and restore refuse to proceed
until that login storage is moved outside the backed-up files.

Both recipes stop only their owned processes and remove only their temporary
workspaces. Evidence logs remain. These tests do not prove real cloud accounts,
external providers, phone recovery or OS-specific file-picker appearance. Saved
credentials are deliberately not transferred. No live mutation is part of this
recipe.
