# Copy signed-in sites to a server

The desktop app copies sign-ins of chosen sites from a browser on this computer to a bot on a server of the person's
own. What it does, what it needs and its limits are in
[Copy signed-in sites to your own server](../browser-packaging.md#copy-signed-in-sites-to-your-own-server).

The window and its steps are in `electron/site-copy-main.mjs`, `electron/site-copy-flow.mjs`,
`electron/site-copy-view.mjs` and `electron/site-copy-page.mjs`. `electron/site-copy-server.mjs` reads the server first.
`electron/site-copy-sender.mjs` starts the reader (`server/site-copy-sender.worker.ts`) and sends to
`POST /api/browser-sites/copy/ticket` and `POST /api/browser-sites/copy` (`server/routes/site-copy.ts`). The server keeps
the open tickets and how each one ended in `server/browser/site-copy-transfer.ts`.

## Automated checks

```sh
pnpm exec vitest run electron/site-copy-main.test.mjs electron/site-copy-flow.test.mjs electron/site-copy-server.test.mjs electron/site-copy-view.test.mjs electron/site-copy-sender.test.mjs
pnpm exec vitest run server/site-copy.e2e.test.ts server/site-copy-new-browser.e2e.test.ts server/routes/site-copy.test.ts server/browser/site-copy-transfer.test.ts server/browser-sites.test.ts server/host/browser.test.ts
pnpm exec vitest run electron/menu.test.mjs src/components/PlacesRail.test.ts src/components/SignedInSites.test.ts src/components/onboarding/GuidedTour.site-copy.test.ts
node --test electron/cloud-rail.node-test.mjs electron/environments.node-test.mjs
```

The first file runs the real preload, page script, reader process and receiving routes over TLS, with a made-up browser
profile. Together they prove:

- the flow goes from the choice to the result. It also ends with a clear text after an expired ticket, a refusal, a
  connection that stops, and an answer that never comes. Each problem of the sender has a text in English and in
  Brazilian Portuguese;
- the consent screen names the server with its real host, each site and each bot that shares the browser. It says who can
  use the sign-ins, and it warns when a bot can run outside a box. A name that cannot be seen becomes the bot's id;
- the app reads everything again after Copy. A change of the server, the bot, the bots that share its browser, the box,
  the browser profile or the sites sends nothing and asks again. A new site is never added;
- the app sends the ids of the bots that the screen named, and whether all run in a box. The server compares them with its
  own state in the same tick as the write. When a bot was added, the bot has another browser or the box got weaker, it
  writes no cookie, and the app shows the consent screen again;
- in the same tick, the session must still be signed in and its person must still be the server's only owner. If not, the
  server writes no cookie. `server/site-copy.e2e.test.ts` starts the real server and changes its state while the browser
  engine keeps an import waiting;
- an app that sends no list gets no ticket. A server that does not say that it compares gets no sign-in, and the app asks
  for an update there;
- a request that Chromium sends twice writes once, and both get the same answer, also while the first still runs. Another
  session gets no result. An expired ticket has an answer of its own, and the app says that nothing was copied;
- when the answer to the sign-ins gets lost, the app asks once how the copy ended. A ticket that the server had not seen is
  closed by that question, so the sign-ins cannot arrive later. Answers and logs hold no cookie name, value, host or path;
- an older server with the new browser is found before the app reads a browser profile on this computer, and the app asks
  for an update there. A server that takes the copy says `copiesToNewBrowser` in the answer that carries `comparesSeen`;
- when the bot moves to the other browser engine between the ticket and the import, the server writes no cookie and the app
  asks again;
- `server/site-copy-new-browser.e2e.test.ts` copies a made-up sign-in with the desktop app's own code into a real server
  whose bots use the new browser. A pretend Chrome stands for the browser. With `SEIRA_CDP_CHROME=<path>` or
  `SEIRA_CDP_E2E=1` the test runs on a real Chrome too;
- an answer that is too large is not read to its end, and a list of more than 200 bots is refused;
- when the window's page crashes after Copy, a message of the app says how the copy ended;
- only the main frame of the window can ask for a step, and only the rail's own page and the native menus open the
  window. A page that a server shows has no function for it, and the channel refuses it;
- the server gets no name of a site before the person agrees. No log line holds a cookie, a ticket or a site.

## In real Electron

On Linux, without a display:

```sh
xvfb-run -a -s "-screen 0 1600x1400x24" node scripts/verify-site-copy.mjs [folder]
```

It starts ten made-up servers on this computer and one window of the app in a throwaway home folder, with no session
bus, so it finds no real browser profile and no password store. It goes through each step in the dark and the light
theme, saves a picture of each, and checks the sandbox: no Node in the page, no request, no other window, no
navigation, and a refusal for a second window that calls the channel. Last, it ends the page's process during a send and
reads the message that the app shows then. `receipt.json` in the folder lists the checks.

It does not use the native menus, the rail, a real browser profile or a real password store.

## By hand

With a packaged build and a test server that has an `https://` address and this version of Seira. Do it with **New browser**
on, and again with it off:

1. Sign in to a test site in Chrome on your computer, with a test account.
2. In the app, right-click the server in the list of places and choose **Copy signed-in sites**. Open it from the
   **Server** menu too.
3. Choose the profile, a bot and the test site. Read the screen and choose **Copy 1 site**. On macOS the Keychain asks
   for your password; on Linux the keyring can.
4. On the server, open the bot's Signed-in sites. The site is there. Ask the bot to open it.
5. Choose **Sign out** there. The site leaves the list, and Chrome on your computer stays signed in.
6. Start again up to **Copy 1 site**, and leave the password prompt open. In a browser, open the server and give another
   bot the same browser profile. Then answer the prompt. The app says that nothing was copied and names both bots.
7. Start a copy to a server of v0.1.240 or older with **New browser** on. The window asks for an update there, and no
   password prompt comes.
