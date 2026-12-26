# Edit a shared document together at its link

Status: proposal, no product code yet. It builds on Share's read-only copy and on the conditions in the
[security review of Estates](https://github.com/seira-bot/seira/issues/1664#issuecomment-7961300778).

| Question | Recommendation |
|---|---|
| Who holds the document | The person's own server. The hosting service keeps the last version for reading and passes edits on. |
| How edits meet | Block versions, as now. The page keeps the words that lost. |
| Who can edit | Signed-in, invited people, at a link of its own. Never "anyone with the link". |
| What a bot sees | Guest text, marked as outside text. While editing is on, bots read the document and don't change it. |

## 1. Who holds the document

The server stays the only writer. If the service held the document, edits would work with the computer off, but the write
rules, undo and backups would exist twice. The server dials out to the service, so nothing on it opens to the internet. The service checks who
the guest is and passes on their ops. The server applies or refuses them.

- **Computer off:** the page shows the last version, says that the computer is off and takes no edits. Unsaved words stay in
  the guest's tab.

The service can read a shared document, as it can read a shared copy now. Share says so.

## 2. How two edits meet

| Option | Added to the page (gzip) | Licence | Cost |
|---|---|---|---|
| **Block versions, as now** | 0 | – | Two people in one paragraph: the second is refused. |
| ProseMirror steps (`prosemirror-collab` 1.3.1) | 1 KB | MIT | The server needs the editor's schema and a log of steps, beside the bots' block ops. |
| Yjs 13.6.33 with `y-prosemirror` 1.3.7 | 37 KB | MIT | A second stored format. An update is binary: the server must apply it to a copy to check it. |

Block versions are enough to start: people mostly work in different blocks, and a sheet already checks each cell. Two things
change:

- **Keep the words that lost.** Today the editor shows the newer version, and the person's own words are gone. The page must
  keep them beside the block, to copy or put back.
- **Check each tab.** The version check skips an author's own changes, so two tabs of one guest would overwrite each other.

## 3. Who can edit

- The person turns editing on in the app, for one document of a chat with one bot. A bot can't, nor a turn that a guest or
  member started. A document in a room can't be opened for editing yet.
- Editing gets a new link. Being able to open a copy gives nobody access to it. Invites are made on the service's page, each
  tied to a verified email, then to the account that accepts it. Editors can't invite or change access.
- The service checks access on every request, and on open pages within 60 seconds.
- **Stop editing** works on the server at once: it refuses every edit of the ended session. It repeats `close` until the
  service confirms, and says that the page may show until then. The service never reopens an ended session, and ends one
  whose server was away for 7 days. A restored or copied server starts with editing off.
- A page that lost access drops the document and shows what a missing link shows. The guest can copy their unsaved words.

**Secrets.** Share hides what looks like a password or key. A guest's edit could destroy or reveal the hidden text. So editing
does not start while the check finds something: the person removes it, or allows that exact text. The server checks each later
version before it sends it. When the owner's change adds a finding, it holds the version, asks the person, and refuses
all guest writes with one fixed answer. What counts is who made the change, not whose block it is. Text that guests
can see, or that a guest wrote, is never a new finding, also when both changes go out in one version, and a guest's own change
never holds a version. Otherwise a guest could test a guess by typing it. For the same reason the check leaves out blocks that a
guest wrote last: the owner's words next to a guest's "Password:", or between key lines that a guest typed, are looked at
alone. A block that a guest only moved or ticked stays in the check, but after a restart of the server not one that the owner
wrote since editing started. One more limit: when a guest typed the right text before the owner did, it goes out without a
question, and a wrong guess gets the fixed answer.

## 4. What a bot sees

- **Bots don't change the document while editing is on.** The server refuses it. Otherwise a guest's text could make a bot
  write something from the chat into a page that guests read, before the person sees it.
- **Once a guest has written, the document is marked for good.** Before any bot reads it, also later, the server marks the
  conversation as holding outside text (`outsideLineage.mark`), as it does for mail and GitHub. Blocks that a guest wrote are
  named in the read, but that is only a hint: splitting, joining and pasting move words between blocks.
- **What that does differs, and the app says it before editing starts.** On a Team Cloud, bots in that conversation can no
  longer change documents. Anywhere else it does not lower a bot's access, so a guest's text could steer a bot with full access.
- A guest's edit starts no turn and enters no prompt by itself. The chat card shows counts, not words. A guest can't change
  the title, because prompts carry it.

## 5. Limits

- **People:** 50 invited, 10 editing at a time. **Documents:** 5 open for editing on one server.
- **Writes:** 50 ops and 64 KB each, refused before they are read when larger; 30 a minute for a person, 120 for a document.
  Guest writes stop at 90% of the document's limits, so the owner has room left.
- **Versions:** at most one every 3 seconds for a document, checked outside the main thread, one check at a time.
- **Undo:** the server saves a version when editing starts, and can undo a guest's writes. Each list of undo and saves counts
  its own writes only. When the guests' undo list is full, guest writes stop until the person looks. One guest can fill at most
  half of it.
- **Never within reach:** the chat, its files, other documents, older versions, and who wrote what. The server refuses guest ops
  that hold a picture, also one from the web, or a link that is not a web or mail address.
- **If the service is broken into:** shared documents can be read and changed, and used to try to steer a bot, as any guest
  could. Only the limits of the document hold then. The channel gives access to nothing else.

## 6. First slice

Invited people change the text blocks of one document at its link. Pictures show as captions, as in a copy.

**Contract with the hosting service:** versioned JSON over one connection that the server opens.

| Direction | Messages |
|---|---|
| Server → service | `open {session, document}`, `version {session, seq, title, blocks}`, `result {session, writeId, seq or code}`, `close {session}` |
| Service → server | `write {session, writeId, editor, tab, base, ops}`, `editors {session, count}`, `closed {session}` (the answer to `close`, or the service's own end) |

- `document` and `editor` are opaque ids for this link only, and no email reaches the server. The service's page tells the
  owner who an `editor` is. `blocks` hold an id, a type and the text fields, and no author, block version or picture name.
- `writeId` is `<tab>_<count>`. `base` is the `seq` of the version that the page showed: the server refuses a newer one than it
  sent.
- A write is checked against `base` alone: a guest op can't carry `seen`. `code` is a short word, never content.
- The server applies a `writeId` once in a session and answers a repeat the same way, or refuses it as too old.
- The channel has its own credential, which can't publish. The publishing one can't open the channel.
- The service keeps only the last version and deletes it on `close`. The page is on another site than free HTML and
  runs no user's script.

**Issues to open, in order** (NSR: needs a security review)

1. S, NSR: guest author, document mark and rules for guest ops in the store, read only. Writing the new format comes at least one
   release later (`server/data-format.ts`).
2. S, NSR: a bot's read marks the conversation and names guest blocks. In the same release as 1.
3. M, NSR: saved version, undo, own lists and limits for guest writes. Needs 1.
4. M, NSR: the channel and its sessions, against a stand-in service, off by a constant. Needs 2 and 3.
5. M, NSR: **Let people edit** and **Stop editing** in Share, the secret check, the tour, the feature list and the docs, behind the
   same constant, and the refusal of bots' changes. Needs 4.
6. S: the editor keeps the words that lost. Useful now, needs nothing.
7. NSR: the service's side and its page. Needs this contract and sharing with invited people (#2132). The constant turns on
   only when this is live and reviewed.

## 7. Text for the docs

`apps/docs/content/docs/features/documents.mdx` gets this section in the change that turns the constant on. Until then a test keeps
it out, because the docs show what people have now.

> ## Let people edit
>
> People you invite can edit one document at a link of its own, without a Seira of their own. Only an admin can turn it on, for a
> document in a chat with one bot. A bot can't, and a document in a room can't be opened.
>
> 1. Click **Share** at the top of the document, then **Let people edit**.
> 2. Seira looks for passwords and keys first. If it finds something, remove it from the document, or allow exactly that text.
> 3. Click **Stop editing** when you are done. Guests can't write from that moment. The page may still show until the service
>    confirms it.
>
> - The hosting service can read the document, and passes the changes on while your Seira runs.
> - Bots can read what guests write, but can't change the document while editing is on. A guest's words could try to steer a bot,
>   and a bot with Full access keeps it. On a Team Cloud, once a bot reads a guest's words, bots in that chat can no longer change
>   documents.
> - When a change of yours adds what looks like a password or key, it waits, and guests can't write until you remove or allow it.
>   Remove a whole private key instead of allowing its first line.
> - Editing also ends when the chat goes to the Trash. It stays off after a restore.
