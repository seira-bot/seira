# Estates (formerly Published apps)

The Estates page (Tools → Estates; in Simple mode, the menu under your name) lists what bots put online: the pages this server published to a
Seira link, and the sites bots published to the person's own Netlify account, found from the `.netlify-site.json`
records in the bots' own folders (`skills/publish-to-netlify/site-record.md`). A card's Preview, and a published link
in a bot's message, open the app in a sandboxed frame beside the conversation. Delete takes an app down for good.

## The list, who sees what, and Delete

```sh
pnpm exec vitest run server/host/netlify-sites.test.ts server/host/published-apps.test.ts server/routes/published-apps.test.ts
```

- Records are found at most four folders deep, never in hidden folders or `node_modules`, never through a link, never
  over 16 KB, at most 50 a bot; the person's home folder and anything above it is never searched.
- A record belongs to the bot whose folder holds it, whatever bot it names. Its address must be plain https, and its
  Netlify account page must be on `app.netlify.com`.
- On a Team Cloud a person is shown an app only through a conversation they can read in which the bot published it (a
  page's card, or the bot's own message carrying the site's link). An admin sees what shared bots published in shared
  conversations and nobody's private project. An id or address of an app someone is not shown answers 404.
- Delete: a page is unpublished; a Netlify site is deleted with `DELETE /sites/<id>` using the token saved for that
  bot, a 404 from Netlify counts as deleted, and the record is removed. Without a usable token nothing is called and
  the answer offers the site's Netlify page. The token is in no answer and no log line.

A real Team Cloud with four people (two members, an Admin, the Owner) and real turns:

```sh
pnpm exec vitest run server/cloud-team-published-apps.e2e.test.ts
```

A site whose record is in a conversation's own folder (`task-workspaces/<bot>/<thread>`) is that conversation's; one in
a folder the bot's conversations share is listed where the bot's own message carries its link, and nowhere when it
never said it. Another member, an Admin and the Owner get 404 for a member's private project by id. Delete answers
`no_token` with the site's Netlify page until a token is saved; with the team's shared token an Admin deletes the
shared chat's site and a member their own, on the loopback stand-in. A member's own saved token is used only on that
member's own click (`savedNetlifyToken`, in `server/host/netlify-sites.test.ts`).

## Estates that a self-hosted server serves itself

```sh
pnpm exec vitest run server/pages/own-estates.test.ts server/own-estates.e2e.test.ts
```

`seira serve --estates` sets `SEIRA_OWN_ESTATES_URL`. The tests send the headers that Caddy and `tailscale serve` add,
so neither runs. They hold, on a domain and on the tailnet:

- Every answer to an HTTP request under `/e/`, a refusal included, carries a `sandbox` policy without
  `allow-same-origin`, and none allows a cross-origin read or sets a cookie. A WebSocket upgrade there never reaches this
  route and gets a bare 404.
- On a server whose sign-in list names other people, no Estate it serves is live, and only an admin's or a trusted user's
  conversation publishes or takes one down.
- After a move from a desktop or a Cloud, a page at a Seira link stays listed and the same folder gets a new Estate.
- A request that a page makes gets 403 from the API, also when it carries the person's cookie.
- A page that was taken down answers like an id that never existed: status, headers and body.
- An Estate opens only at the address it was published for; a tailnet one answers no peer off the tailnet.

In a browser, open a page whose script tries `fetch('/api/bots')`, `document.cookie`, `localStorage`, a service worker,
a form post to `/api/bots`, and another Estate's address, while the same browser is signed in to Seira.

## Read-only copies of documents and sheets

```sh
pnpm exec vitest run server/pages/copy-page.test.ts server/routes/shared-copies.test.ts src/components/page/ShareCopy.dom.test.ts
pnpm exec vitest run server/published-pages.e2e.test.ts -t "shares a document"
```

- A copy is one HTML file with no script and a policy that loads nothing. It has no formulas and no ids or names of who
  wrote it. Markup in the text shows as text, a link goes to a web or mail address or nowhere, and a block of a kind it
  doesn't know becomes one plain line.
- Share is an admin route, and only for a conversation the person can see and write in. It refuses when the original or
  its link changed since the person looked. A document has one link, whichever bot of a room shares it.
- `publish_page` takes the id of a document or sheet of the turn's own conversation, never for a guest and never live.
- Secrets are looked for in the whole original at once: in the words as they show, in each formatted part alone, and
  without signs such as `*`. A private key is hidden from its first line to its last over any number of blocks, rows and
  cells. Without a last line it is hidden to the end, and Share and the bot's answer say so.
- Only the secret itself is hidden, and the rest keeps its formatting. A link that loses any of its words loses its
  address, since `ada:password@example.com` also reads as a mail address. A secret that its look gives away in one place
  is hidden in every other place, the title and addresses included.
- In a table or a tab, a heading such as "Password" hides all below it, also when the headings end in a colon or stand below
  a line of facts, and a label such as "Password" hides the cell beside it. When it can be either, both are hidden. In a
  table turned around, the label hides its whole row. A cell that is the one word for a password in another language of the
  app, or PIN, counts too. For "Token", "Secret" and "API key" only what looks like a key is hidden, and `color-red-500`
  stays. A name from code, such as `SMTP_PASSWORD`, leaves the words beside it alone.
- Not every password is found. Share and the bot's answer say so and ask for a look at the copy whenever something was
  hidden, and also when nothing was but the original mentions a password.
- Cells made to slow the reading down take no longer than others. When the repeats of all secrets together have more than
  250,000 places, everything is hidden.
- A copy made for fewer people than anyone with the link stays that narrow when its page has to get a new link, also when
  the first try for a new link fails. The choice shows only while Seira links can be shared (`SHARES_SEIRA_LINKS`).
- An update that waited while the page was taken down publishes nothing, for a copy and for a folder.
- A Team Cloud's export has no record of a page from a member's private conversation, and no whole copy of a file that a
  save cut short, or content that could not be read, left in the data folder.

Not proven here: the real Seira pages service, with its badge on a free page.

## The page, the cards and the preview

```sh
pnpm exec vitest run src/components/published-apps src/lib/published-links.test.ts
```

`src/components/published-apps/preview.security.test.ts` holds the frame's sandbox (`allow-scripts allow-same-origin allow-forms allow-popups`, a
card's picture only the first two), that the app's own origin and anything but a plain web address is never framed,
that the preview registers no message listener and passes nothing into the frame, and that the desktop window keeps
its preload out of frames.

## Renderer and server, end to end

```sh
SEIRA_UI_EVIDENCE_DIR=evidence/published-apps pnpm exec vitest run scripts/testing/published-apps-ui.e2e.test.ts
```

It runs when an agent-browser binary resolves, as in [Chat UI, driven headlessly](chat-ui.md), and is skipped
otherwise; `SEIRA_UI_E2E=1` forces the verified download. The fixture's server gets `SEIRA_NETLIFY_API_URL`, the loopback
stand-in (`server/testing/fake-netlify.ts`), which the launcher lets cross only when it is `http://127.0.0.1:PORT/api/v1`.

- The real publish helper deploys two sites from Pepper's folder to the stand-in; one is then made to ask for a login.
- The page shows the empty state first, then both cards: the public site drawn live and small, the other as a tile.
  Its header matches the Automations page's, with the sidebar still there.
- Preview opens Pepper's chat with the site beside it. The site's own script tries the bridge, the parent's document
  and storage, and navigating the window: each is undefined or blocked, while its own storage works.
- The link in Pepper's message opens the same preview. The login-only site shows the fallback with Open in browser.
- Delete is refused with a plain line while no token is saved, then, with one saved in the Vault, deletes the site on
  the stand-in and its record. The token appears in no answer, page or server log.
- At 390 px wide the page is one column and the preview covers the screen.

`SEIRA_PUBLISHED_APPS_REAL_SITES="https://one.netlify.app https://two.netlify.app"` also frames those public sites from a
link in a message, read-only.

Not proven here: a real Netlify account, the desktop app's own window (the Electron rules are asserted from source),
and a Team Cloud in the renderer.
