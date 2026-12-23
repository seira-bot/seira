# Pinned bots above other apps (the desk strip)

A small strip at the right edge of the primary display that shows the pinned bots while no Seira window has focus. It is
off by default and has its own switch, **Pinned bots above other apps** in Settings → Appearance → Look. Glance and
**Pinned bots on the right** have switches of their own, and turning them on or off changes nothing here. The strip shows
the same bots as **Pinned bots on the right**: the pinned ones, with what the person added or took out there.

![The strip with a bot at work, one that needs the person, one with unread messages and an idle one](assets/desk-strip.png)

The picture is the real strip window with four made-up bots.

## Automated checks

```sh
node --test electron/desk-strip.node-test.mjs electron/glance-*.node-test.mjs electron/preload-contract.node-test.mjs electron/desktop-prefs.node-test.mjs
pnpm exec vitest run src/state/use-desk-strip.test.ts shared/app-features.test.ts
```

They prove:

- only the main frame of the main window can feed the strip or change its switch. A page of a server can change it only
  just after a click or key press anywhere on that page, as with Glance;
- a feed over a limit and a bot of a wrong type are dropped, an unknown field such as a message never reaches the strip,
  and the strip's own words come from the desktop app;
- the strip is hidden while a Seira window has focus, after a navigation, and with no pinned bot;
- the window cannot take focus, opens no other window, loads nothing from the network and reads no name as markup;
- a click opens only a chat of the bots on show, and × saves the switch as off.

## By hand

Window placement and focus belong to the operating system. On macOS, Windows and Linux Xorg, with a packaged build:

1. Pin two bots. Turn on **Pinned bots above other apps**. Nothing shows while Seira is in front.
2. Go to another app and type. The strip shows at the right edge, and the typing goes on in the other app.
3. Send a bot some work from another device. Its mark changes to working, then to unread.
4. Click a bot. Seira comes to the front with that chat, and the strip goes away.
5. Go to another app and press ×. The strip goes away, a notice says where to turn it on again, and the switch is off.
6. Turn Glance off and on. The strip does not change. Turn the strip off and on. Glance does not change.
7. Put another app in full screen on macOS. The strip does not cover it. On Windows and Linux Xorg it can.
8. Quit Seira while the strip is on show. The strip goes away with it.

On Linux Wayland the switch is greyed out.
