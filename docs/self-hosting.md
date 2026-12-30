# Self-hosting the Seira server

To keep Seira and its agents on your current computer and use a VPS only as a
bot’s remote desktop, see [Bring Your Own VPS](byo-vps.md) and the
[setup guide](../apps/docs/content/docs/computers/byo-vps.mdx).

Run the server on a machine you control (a VPS, a home server, a Mac mini in a
closet). Then connect the desktop app, browsers and phones to it. Every path
below ends the same way: the server prints **one link**, and you paste it into
Seira under **＋ → Connect to a server**.

> **Security first:** the server listens on `127.0.0.1:8799`, and a program on
> that machine counts as its owner. Never forward that port yourself. Let one
> of the ways in below reach it: `--public-url`, `--domain`,
> `--tailscale` or `--lan`. Every device that comes in through one of them has
> to pair. If several people share one server, read
> [Loopback trust](#loopback-trust-owner-or-service).

For server feature switches, defaults and configuration-file instructions, see
[Feature switches](feature-flags.md).

## Pick a way in

| You have | Run | Link it prints |
|---|---|---|
| HTTPS in front already (cloudflared, Caddy, nginx) | `npx @seira-bot/seira serve --public-url https://seira.example.com` | `https://seira.example.com/pair#code=…` |
| A domain name, and ports 80 and 443 open | `npx @seira-bot/seira serve --domain seira.example.com` | `https://seira.example.com/pair#code=…` |
| Tailscale on the server and your devices | `npx @seira-bot/seira serve --tailscale` | `https://<machine>.<tailnet>.ts.net/pair#code=…` |
| Only this network (home or office) | `npx @seira-bot/seira serve --lan` | `http://192.168.1.20:8799/pair#code=…` |
| Your own Cloudflare Tunnel (a domain on Cloudflare, no open port) | `cloudflared`, then `npx @seira-bot/seira serve --public-url https://seira.example.com` ([steps](deploy-vps.md#path-a-your-own-cloudflare-tunnel)) | `https://seira.example.com/pair#code=…` |
| An account service that you run yourself (`SEIRA_CONTROL_PLANE_URL`) | `npx @seira-bot/seira login`, then `npx @seira-bot/seira serve --tunnel` | `https://c-….example.net/pair#code=…` |
| The same account service, for the phone app only | `npx @seira-bot/seira login --relay`, then `npx @seira-bot/seira serve --relay` | a QR for the Seira app ([Seira Relay](phone-relay-server.md)) |

`--lan` can be added to any of the others. Plain `http://` is only for a
private network: the desktop app accepts it on LAN addresses, Tailscale
addresses and `*.local` names, and shows "Private network, not encrypted". It
refuses plain http on the open internet.

Seira builds have no account service by default. `login`, `--tunnel` and
`--relay` need one that you run yourself, set with `SEIRA_CONTROL_PLANE_URL`.
Without it, use one of the other ways in.

## Golden paths

### With Node (npx or a global install)

On any machine with Node 24 or newer.

```sh
npx @seira-bot/seira setup                                        # once: AI access and a default model
npx @seira-bot/seira serve --public-url https://seira.example.com  # or --domain, --tailscale, --lan
```

In a terminal, `serve` checks the address and prints one pairing block:

```
Seira 0.1.147 · server "hetzner-1"
data: ~/.seira
Reach    https://seira.example.com   ✓ answers as this server (11:04)

Pairing code   7KQ2-M9XD-H4TP   works once, until 11:14 · everything
Link           https://seira.example.com/pair#code=7KQ2-M9XD-H4TP

  Desktop app   ＋ → Connect to a server, paste the link
  Phone         scan with your camera or the Seira app

  ▄▄▄▄▄▄▄ ▄ ▄▄ ▄▄▄▄▄▄▄   (QR of the link)
For a phone (chat and approvals only)   npx @seira-bot/seira pair --phone
New code later   npx @seira-bot/seira pair
Stop with Ctrl+C
```

Each way in has its own Reach line:

- `--lan`: `http://192.168.1.20:8799   this network only, not encrypted`
- `--tailscale`: `… · your tailnet`

Paste the link into Seira: **＋ → Connect to a server**. The sheet names the
server it found ("✓ hetzner-1 · Seira 0.1.147 · HTTPS"), and **Connect to
hetzner-1** finishes. You can also type the address (`seira.example.com`,
`192.168.1.20:8799`) and the pairing code in their own fields.

The **Open in the Seira app** button on a server's `/pair` page makes an
`seira://pair?address=…` link. The page never adds the code that you typed
there to this link. The desktop app opens it from the system. It
asks first, and it names the server (scheme, host and port) before it sends
any request. If you choose **Cancel**, nothing is saved. After you confirm,
the app opens that server's own pairing page, and you enter the pairing code
there. The code goes only to the server that you confirmed.

A link never carries a pairing code. The system gives a link to the app as a
launch argument, and other programs on the computer can read the arguments of
a running program. The app therefore refuses a link that has a `code` or
`token` part, and it takes every `seira://pair` link out of the arguments that
it keeps for a restart. The app accepts only an exact `https://` or `http://`
address, with no user name, path, query or fragment, and the `address` and
`name` parts. Any other link shows one fixed error. The link is not written to
the app log.

`serve` with no way in mints no code. It lists the ways in instead. Every
command the CLI prints starts the way you started it (`npx @seira-bot/seira`,
`seira`, `pnpm seira`, or `docker compose exec seira seira`), so you
can paste it as is.

### Already have cloudflared, Caddy or nginx in front

Point your tunnel or proxy at `http://127.0.0.1:8799` (webhooks:
`http://127.0.0.1:8800`). Keep the original `Host`, set `X-Forwarded-Proto`,
and don't buffer the event stream ([details](#putting-a-proxy-in-front)).
Then:

```sh
npx @seira-bot/seira serve --public-url https://seira.example.com
```

Setting `SEIRA_PUBLIC_URL=https://seira.example.com` in the environment works the
same way. If the Reach line says
`✗ https://seira.example.com doesn't reach this server`, the tunnel points
somewhere else. Fix that, then run `npx @seira-bot/seira status` to check again.

### Docker on your computer or home network

From a checkout of the repository:

```sh
docker compose up -d --build                  # http://localhost:8080 on this machine
docker compose exec seira seira pair      # a code, and a sign-in link for this machine's browser
```

To pair from other devices on the same network, publish the port there and
name the address they use:

```sh
SEIRA_BIND_ADDRESS=0.0.0.0 SEIRA_PUBLIC_URL=http://192.168.1.20:8080 docker compose up -d
docker compose exec seira seira pair      # Link http://192.168.1.20:8080/pair#code=…
```

Do this only on a machine behind your router. A machine with a public address
would answer the whole internet over plain http. More options are in
[the local Compose setup](../deploy/local/README.md).

### Docker with your own domain

On a fresh Ubuntu 22.04, 24.04 or 26.04, or Debian 12 or 13 server (x86-64 or
ARM64), one command checks the server, installs Seira under `/opt/seira` and
ends with HTTPS on your domain:

```sh
curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/main/deploy/install.sh | sudo sh -s -- --domain seira.example.com
cd /opt/seira && sudo docker compose exec seira seira pair   # Link https://<DOMAIN>/pair#code=…
```

With `--tunnel` and the one-use command that the Seira app shows instead of `--domain`, the server signs in with that command and needs no domain
([Deploy on a VPS](deploy-vps.md#quick-start-without-a-domain)).

Add `--check` to only check the server. Running it again repairs;
`sudo /opt/seira/update.sh` updates, with a copy of the data first;
`--uninstall` stops the server and keeps your data. The checks, the files it
writes and what it contacts are in
[Deploy on a VPS](deploy-vps.md#quick-start-one-command-on-your-own-domain).
To delete the data as well, see [Remove Seira completely](remove-seira.md#one-command-install-with-docker).

By hand, on any system with Docker:

```sh
git clone https://github.com/seira-bot/seira && cd seira/deploy
cp .env.example .env                          # set DOMAIN (and ENGINES)
docker compose pull seira && docker compose up -d
docker compose exec seira seira pair      # Link https://<DOMAIN>/pair#code=…
```

Caddy gets the certificate. See [Docker (with HTTPS on your own domain)](#docker-with-https-on-your-own-domain).

### Keep it running (a service)

```sh
npx @seira-bot/seira service install --public-url https://seira.example.com   # the same way-in options as serve
```

This writes a systemd unit (Linux) or a launchd agent (macOS) with the same
options, and prints the `sudo` lines that install it. Run from npx, it first
installs a copy of this exact version beside your data, because npm prunes
its npx cache. The service log never shows a code. Get one with:

```sh
npx @seira-bot/seira pair
```

### Podman (rootless, as a service)

> **Warning: this install isolates less than the Docker install.** The
> server shares the machine's network (Podman's host network), so:
>
> - Any port a bot or a tool opens on `0.0.0.0` is open on every interface
>   of the machine, including a VPS's public IP, whatever `--local` says.
>   Bots run unboxed, beside the data folder that holds the engines' logins.
> - Bots can reach every loopback service on the machine: databases, other
>   apps' admin ports.
> - Every local account and process on the machine counts as the owner on
>   the server's port, and can attach to Chrome's debugging port.
>
> Use it on a machine only you sign in to, and put a host firewall in front
> (`ufw`, `firewalld`) that lets in only what you mean to serve.

It needs Linux and Podman 4.9 or newer. One command run as your own user,
without `sudo`, installs the published server image as your user's systemd
service:

```sh
curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/main/deploy/podman/install.sh | sh
podman exec -it seira seira pair      # a code, and a sign-in link for this machine's browser
```

It writes a Quadlet unit, `~/.config/containers/systemd/seira.container`,
that runs the image pinned by its digest. systemd starts it again when it
fails or stops answering its health check. It starts at boot once your user
may run services without being logged in. The installer checks this and
prints the one line to run as an administrator; it never runs `sudo` itself:

```sh
sudo loginctl enable-linger "$USER"
```

The server uses the host's network, as `npx @seira-bot/seira serve` does. It
listens on `127.0.0.1:8799` only, and a program on this machine counts as its
owner ([Loopback trust](#loopback-trust-owner-or-service)). Nothing is
forwarded into a container. `--local` and `--lan` decide only which
addresses the server's own port answers; they do not limit other ports (see
the warning above). Options, given after `sh -s --`:

| Option | Does |
|---|---|
| `--lan` | The server's port also answers other devices on this network, over plain http, and only from private addresses. Each device pairs. |
| `--local` | Back to this machine only (the default). |
| `--port N` | Another port, when 8799 is taken (webhooks use the next one). |
| `--public-url URL` | The HTTPS address a tunnel or proxy in front of it serves, for pairing links. |
| `--dir PATH` | Another folder for the data and settings (not a Docker install's folder). |
| `--uninstall` | Stops and removes the service. Keeps the data. |

Running the command again repairs the install and keeps the version, the
folder, the data and your settings. It restarts the server only when
something changed. Without `--dir` it keeps the folder the service already
uses; a `--dir` that names another folder is refused. It also refuses while
`update.sh` is running, or after an update that did not finish: run
`update.sh` first.

| | Where |
|---|---|
| Data (chats, settings, engine logins) | `~/.local/share/seira/data`, owned by your user on the host |
| The server's settings | `~/.local/share/seira/server.env`. Apply a change with `systemctl --user restart seira` |
| Log | `journalctl --user -u seira -f` |
| Status | `systemctl --user status seira` |

**Update.** `~/.local/share/seira/update.sh` updates to the stable
version (`--version X.Y.Z` for another, `--check` to only look). It is
`deploy/update.sh`, as for Docker installs: it downloads the image by digest,
stops the service, copies the data into a Podman volume and checks the copy,
points the unit at the new image and restarts the service. Then it waits until
the server answers and can still start bots. If it cannot, the old image and
the copy of the data go back. `update.sh --rollback` goes back after an update
that worked. Run it as your user, without `sudo`. The app's **Update server**
button does not run it on this install yet: run `update.sh` yourself.
When a rollback cannot find the old version by its digest, it names the
copy it kept on this machine, `seira-before-update:local`, in the
unit and in `.env`. Running the installer again never downloads that name:
it pins the copy by the digest it came with, or, when it has none, keeps
it as it is and says so, until the next `update.sh`.

**Uninstall.** Run the same command with `--uninstall`. The data stays.
Some of its files can belong to the container's other user ids, so remove
it through Podman: `podman unshare rm -rf ~/.local/share/seira`. The
copy of the data the last update kept is a Podman volume:
`podman volume ls --filter label=com.seira.role=update-backup`.

**What rootless does not do.**

- The bots' sandbox (bubblewrap) is off. The published server image does
  not include bubblewrap, so bots run in the server's container, beside its
  data, as with the Docker image. Use this install on a machine only you
  sign in to. Bubblewrap itself can run in a rootless container, with the
  repository's seccomp profile (`connector/profiles/seccomp-seira-home.json`)
  and `/proc` left uncovered (`--security-opt unmask=/proc/*`). There the
  box's self-check passes 31 of 32 checks; the kernel keyring stays
  reachable. This install sets neither.
- Chrome runs with `--no-sandbox` inside the container, as in every
  container install, and the container is the boundary. It needs no other
  flag: the built-in browser starts and loads pages.
- No HTTPS of its own: put Caddy, a tunnel or Tailscale in front and pass
  `--public-url`.
- Per-bot Linux desktops (**Local VM**) need the Podman socket, which this
  install does not mount. [deploy/podman](../deploy/podman/README.md) runs
  the full stack with them.

Tested on Ubuntu 24.04 (x86-64, Podman 4.9.3), with
`kernel.apparmor_restrict_unprivileged_userns=1`, and nowhere else yet.
Other distributions with Podman 4.9 or newer (RHEL 9.4, or Podman 5 on
Debian 13 and Fedora), SELinux hosts and ARM64 have not been tried.

## Troubleshooting

A refusal from the server carries an error code such as `SEI-AUTH-111`. Look it up in [Error codes](errors/README.md): the
area says which part of Seira refused, and the first digit says who can fix it. `seira doctor --host` and
`seira doctor --data` end each problem or warning with a code as well: `SEI-SYS-`, `SEI-NET-` and `SEI-INST-` codes for
the machine ([doctor --host](headless-cli.md#doctor---host)), `SEI-FILE-` codes for the data folder
([the doctor](#the-doctor-checking-and-repairing-the-data)).

When the server also writes such a failure to its log, the line starts with the same code, for example
`[SEI-INST-405] standalone opencode: …`. Search the log for the code to find it:

```sh
journalctl --user -u seira | grep -F '[SEI-INST-405]'
docker compose logs seira | grep -F '[SEI-INST-405]'
```

Use the first command for a systemd user service and the second one for Docker Compose. Not every code has a log line: an
ordinary refusal, such as a value that is not valid, is only in the reply. The line can name files and addresses of your
server, so read it before you share it.

A refusal to start because the data folder is in use, or cannot be locked or written, has no code in the log yet. It is
the last line before the server stops.

| You see | It means | Do this |
|---|---|---|
| "That's a pairing code. Also enter the server's address, like http://192.168.1.20:8799." | A code went into the address field. | Type the server's address in the first field; the code moves to its own field. |
| "http://… is on the open internet and isn't encrypted…" | A plain http link to a public address. | Use its https address, or put HTTPS in front: `--public-url` behind cloudflared or Caddy, `--domain`, or `--tailscale`. |
| "This points at this computer (127.0.0.1), not at the server." | A link to `127.0.0.1` or `localhost`, which is the computer you're on. | Use the address other devices reach the server at: run `seira pair` on the server, or choose a way in. |
| "Can't reach 192.168.1.20:8799. Check the server is running and reachable from this computer." | Nothing answers there. | Start it with a way in (`serve --lan` for this network), and check a firewall allows the port. |
| "seira.example.com doesn't exist yet." / "…certificate isn't valid yet." | DNS or the certificate isn't ready. | Wait for the DNS record, or give a new server a minute. |
| "… runs a version of Seira that is too old for this app." / "Too old for this app · update Seira on the server" | The server runs Seira v0.1.181 or older. | Update the server (the oldest supported version is v0.1.199), then connect again. |
| "That address answers, but it isn't a Seira server." | Something else answers there, often a proxy pointing at the wrong port. | Point it at `http://127.0.0.1:8799`. |
| "That's a sign-in code from an email…" / "That code is for the phone app…" / "That's a script key…" | The wrong kind of code. | On the server, run `seira pair` for a 12-character pairing code. |
| "Too many wrong codes. Try again at 11:19." | Five wrong codes in five minutes from one address. | Wait until then, or make a new code. |
| `Reach    ✗ https://… doesn't reach this server (connection refused).` | Your tunnel or proxy doesn't reach port 8799. | Point it at `http://127.0.0.1:8799`, then run `seira status`. |
| `Reach    ✗ https://… answers as a different server.` | The address leads to another Seira server. | Point the tunnel at this machine's port. |
| `Reach    … https://… doesn't answer yet` (`--domain`) | DNS isn't pointing here yet, or ports 80 and 443 are closed. | Fix the A record and open the ports; the certificate follows. |
| `--lan: this machine has no private network address…` | A VPS with only a public address. | Use `--public-url`, `--domain` or `--tailscale`. |
| `tailscale: HTTPS certificates are off for this tailnet, so this server listens on http://…` | Tailscale can't serve HTTPS yet, so the server listens on its own tailnet address. It works, and only your tailnet reaches it. | For an `https://` address, turn on HTTPS certificates at https://login.tailscale.com/admin/dns, then run `serve --tailscale` again. |
| `No Seira server is running here. Start it: … serve` | `pair` found no server on this port. | Start it, or pass the server's `--port` and `--data-dir`. |
| `Get a pairing code: seira pair` and no code | The server runs as a service or under `docker compose logs`, where codes stay out of logs. | Run that command in a terminal. |
| "This shared server takes no pairing commands from this machine." | The server runs with `SEIRA_LOOPBACK_TRUST=service`. | Let people sign in with their email (`seira access add you@example.com`), or pair from a signed-in admin's Settings. |

## Reference

The rest of this page explains each part in detail. Settings read from the environment are listed in
[Environment variables](environment-variables.md), including how to move from the old `OMB_` prefix.

## What works headless (and what doesn't)

Runs fully on a server:

- every engine CLI (Claude, Codex, Grok, custom ACP engines — install and
  log them in **on the server**)
- chats, rooms, bot-to-bot coordination, routines (they keep running with
  every laptop on the planet closed — this is the point)
- connected apps / custom MCP servers, webhooks, Company Brain
- computer use on **cloud or container computers** (the bot's computer runs
  server-side anyway)
- text-to-speech (with a key), the web UI (the server serves it itself)

- a browser for bots, once the engine is installed on the server
  (`npx @seira-bot/seira browser install`, or nothing to do in the Docker image,
  which ships it): each bot gets its own isolated, persistent session.
  Watching it live from the app is the next step.
  It reaches the public internet and the dev servers a bot starts itself,
  not this server's network or other services unless `browserEngine.egress.allow`
  lists them ([what a bot's browser can reach](browser-packaging.md#what-a-bots-browser-can-reach)).

Desktop-only for now (needs the Mac/Linux app):

- dictation/voice, controlling the host desktop

## Ways in, in detail

`npx @seira-bot/seira start` (or plain `npx @seira-bot/seira`) is the guided start. It
asks for AI access, an account or API key, and the default model, then opens
the workspace in this machine's browser. `setup` only configures, and `serve`
starts without questions from the saved configuration and the flags you give
it (for services and scripts). The [setup guide](cli-onboarding.md) explains
the choices. The npm package does not include engine CLIs (`claude`,
`codex`, …); setup can install and sign in the supported ones. Run setup,
engine sign-ins and the server as the same unprivileged user: engine
credentials live in that user's home, not all under `.seira`. For a
Linux service, the [VPS guide](deploy-vps.md#before-you-start) covers the
account, engines and browser libraries. After installing browser libraries
as administrator, run `npx @seira-bot/seira browser install` as the service user
too.

- **`--public-url URL`**: you already have HTTPS in front. The address must
  be https, or http on a private network. After start, `serve` fetches
  `URL/.well-known/seira/environment` and prints whether it answers
  with this server's own id. The pairing link uses that address either way.
- **`--domain NAME`**: point the domain's A record at this machine and open
  ports 80 and 443. The server downloads a pinned Caddy once into its data
  dir, writes the same Caddyfile the Docker stack uses, runs it as a child,
  and Caddy gets and renews the certificate from Let's Encrypt. On Linux,
  binding ports 80 and 443 as a normal user needs one privilege grant. When
  Caddy reports the refusal, `serve` prints the exact `setcap` command to run
  once.
- **`--tailscale`**: needs Tailscale signed in. With HTTPS certificates off
  for the tailnet (admin console → DNS), or `tailscale serve` not allowed for
  this user, the server listens on this machine's own tailnet addresses at
  `http://<name>:<port>` and answers only tailnet peers that use that exact
  name. Otherwise `serve` checks that
  no other Seira server already answers on this machine's name. Then it
  runs `tailscale serve --https=443 http://127.0.0.1:8799` in the foreground,
  so the share ends when `serve` stops. A marker file in the data dir lets the
  next start turn off a share that a crashed run left behind. It never
  touches a share you made yourself. Only devices on your tailnet can reach
  it.
- **`--lan`**: listens on every IPv4 address and drops any connection whose
  local or remote end isn't private (loopback, 10/8, 172.16/12, 192.168/16,
  100.64/10, link-local). The link uses this network's address, read again
  for every code, so a new Wi-Fi network needs no restart. Docker bridges, VM
  networks and VPN tunnels are skipped. A machine with no private address
  says so and stays on loopback. Plain http travels in clear, so use it only
  on a network you trust.
- **`--tunnel`**: needs an account service that you run yourself, set with
  `SEIRA_CONTROL_PLANE_URL`. Seira builds have none by default, and `login` and
  `serve --tunnel` stop with a message that says so. With one,
  `npx @seira-bot/seira login` reserves an address like
  `https://c-….example.net` for this machine (an emailed code signs it
  in). `serve --tunnel` connects it through a Cloudflare tunnel, the same one
  the desktop app uses for its companion. The first run downloads
  `cloudflared` (pinned version and digest) into the data dir. Only traffic
  through the tunnel reaches the server, and it still has to pair: the tunnel
  lands on a separate listener that the server treats as "through a proxy",
  never as the owner. That listener gzips JSON replies of 1 KB or more when
  the client accepts gzip; the loopback port never compresses.
  `npx @seira-bot/seira logout` releases the address. The account credentials
  live in `~/.seira/tunnel-account.json` (mode 0600). Started from a
  fleet or a container, where nobody can type an emailed code? Set
  `SEIRA_INSTALLATION_CREDENTIAL` to the installation credential the fleet
  issued and skip `login`. The address and connector token are fetched at
  every start, and nothing is written to disk. A rejected credential stops
  the start with a clear message rather than serving locally.

Later: `npx @seira-bot/seira pair --label "Kitchen iPad"` for another device
(`--phone` for one that may chat but not change settings), and
`npx @seira-bot/seira devices` to see or sign them out. `seira serve` is a
plain foreground process. For unattended use, run `service install` (above)
or follow the [systemd example](deploy-vps.md#keep-it-running). Restarting a
service never downloads a new release on its own.

## Serve Estates from this server

A bot can put a page online at a link. On a server you run yourself this is off
until you add `--estates` to `--domain` or `--tailscale`:

```sh
npx @seira-bot/seira serve --domain seira.example.com --estates
npx @seira-bot/seira serve --tailscale --estates
```

`service install` takes the same option. `--public-url`, `--lan` and `--tunnel`
do not serve Estates.

| Started with | Link | Who can open it |
|---|---|---|
| `--domain` | `https://seira.example.com/e/<id>/` | Anyone with the link, on the open internet, without a sign-in |
| `--tailscale` | `https://<machine>.<tailnet>.ts.net/e/<id>/` | Anyone on your tailnet who has the link. Tailscale Funnel stays refused |

The files stay on this server, in `estates` in its data folder. A page can be at
most 5 MB and 200 files, and one server holds at most 200 Estates.

**What a page can and can't do.** A page is untrusted HTML on the same address as
your Seira, so the server sends it with a `sandbox` policy that gives it no
origin. It has no cookies and no storage, it can't read your session or an answer
from Seira's API, and it can't read another Estate. It loads scripts, styles and
images from its own folder and from cdnjs, jsDelivr and unpkg, and fonts from
Google Fonts; images, frames and requests to other sites are blocked. It also
can't `fetch` its own data files, or load its own fonts or JavaScript modules: put
the data in the HTML or in a plain script file.

The address bar shows your server's address on every Estate, so don't type a
password or a code into one.

**Who can publish.** On a server whose sign-in list names other people, a bot
publishes or takes down a page only in a conversation of an admin, or of a user
an admin trusts ([Always allow](#always-allow-a-trusted-user)). A conversation
that another user opened or wrote in can do neither. Without a sign-in list,
everyone you pair can publish through a bot, a chat-only device included. The
Share and Unpublish buttons always need an admin.

**Live pages.** A page asked to stay live is published again when its folder
changes. On a server whose sign-in list names other people that is off: they can
change files in a conversation they join, so an Estate changes only when someone
who may publish asks. A page that was live stops updating once you add the first
person, keeps its link, and stays that way after they leave.

**A workspace you moved here.** A page at a Seira link stays listed, but this
server can't update it or take it down: do that where it was published. Publish
the same folder here and it gets a link of its own on this server.

**Take one down.** Use Delete on the Estates page or Unpublish in the chat, or ask
the bot. The link then answers exactly like one that never existed. A backup does
not hold the served files, so a restore brings no page back.

**Change the address.** An Estate opens only at the address it was published for.
After a move from Tailscale to a domain, or to another name, nothing opens by
itself: ask the bot to publish the page again. Without `--estates` no link opens,
and you can still delete each Estate.

## Connect ChatGPT from the browser

A browser paired with Full access can connect an installed Codex CLI without opening a
terminal: **Settings → AI → Providers**, **Connect ChatGPT** on the Codex card. Seira starts
`codex login --device-auth` on the server and shows a one-time code. Choose
**Open ChatGPT sign-in**, enter the code on OpenAI's page, and complete sign-in
with your own account. Seira checks for completion and refreshes the model list.
You can cancel or request a fresh code after it expires.

The server still needs Codex installed and runs it as the same operating-system
user as Seira. Your password never goes through Seira; Codex stores its credentials
on the server. Treat server access and backups as sensitive. Device-code login
may need enabling in ChatGPT security settings or by your workspace admin; see
[OpenAI's headless authentication guide](https://learn.chatgpt.com/docs/auth#login-on-headless-devices).
Subscription limits still apply. This browser flow is currently for Codex;
other providers retain their existing sign-in methods.

Once connected, Settings shows the account email when Codex can report it.
To switch accounts, open **Manage account and sign-in** under that line
and choose **Sign out of ChatGPT**: Seira runs `codex logout` on the server as
the same user and confirms with `codex login status`. New ChatGPT tasks need
a connected account. Stop running Codex tasks before switching: sign-out does
not cancel work already in progress. API-key logins are not removed by this
ChatGPT-specific action. A sign-in another browser is still completing is never
pulled away; finish or cancel it first.

## Connect a custom domain in Settings

For a self-hosted server, open **Address** on the server's own page in Settings (its first
entry) from a browser paired with Full access. This is an address-setting and verification
flow, not a DNS or hosting service. Enter the domain to see a compact DNS record
with copy buttons for **Type**, **Name / Host**, and **Value / IP**. The full
hostname is shown; providers that already append the DNS zone need only the
relative name (or `@` at the zone root). Server/proxy instructions are under
**Advanced server setup**.

The IP comes from this server's network interfaces, never the browser, tunnel
hostname or an IP-echo service. Only a single unambiguous public IPv4 is shown.
For containers/NAT or hosts with multiple public addresses, an administrator can
set `SEIRA_PUBLIC_IPV4` to the public IPv4 of the HTTPS proxy and restart Seira.
This is a display hint, not proof of reachability; verification still checks
HTTPS and the workspace identity. If the IP is missing or invalid, the UI asks
for administrator help instead of inventing a DNS value.

To configure the connection:

1. Point your chosen name's DNS **A** record at the server's public IPv4 address.
   Add **AAAA** only when IPv6 routes to the same server.
2. Configure HTTPS with a reverse proxy such as Caddy. The Settings example uses
   your actual app and webhook ports; the [supplied Caddyfile](../deploy/Caddyfile)
   is the reference. Keep Seira listening on loopback, forward the original Host
   and proxy headers, and keep event streams unbuffered. Caddy needs incoming
   ports 80/443 for its usual certificate setup. For containers, follow the
   Docker recipe below so Caddy can reach the loopback listener.
3. Enter `bots.yourcompany.com` (or its bare `https://` origin) and choose
   **Connect domain**. Seira checks HTTPS and the workspace identity at that
   domain before saving it. An incorrect domain leaves the existing address
   unchanged.

The saved custom address takes precedence over the server's configured public
address for **new server pairing links**. Removing it restores that fallback
address, if any; neither action changes DNS, the proxy, bots, conversations, or
existing sessions. A different browser origin needs its own pairing, so keep
your original tab open until the new one works. The setting does not change
`SEIRA_WEBHOOK_PUBLIC_URL`, existing webhook URLs, or the desktop companion's
managed connection. This feature is for self-hosted servers, not the desktop
app's managed phone endpoint.

## Linking to a server of another owner

An admin can link this server to a Seira server of another owner, so that bots
on each side hand work to the bots the other side exposes. The server that makes
the invite needs a secure public address (above), or a connection to
[Seira Relay](linked-servers.md#link-two-servers-through-seira-relay). [Linked servers](linked-servers.md)
covers the invite, the exposed bots, the approval cap, the limits, the record and
how to remove a link.

## Docker (with HTTPS on your own domain)

For a single rootless Podman engine running the server, Caddy, and per-bot
desktops, see the optional [Podman full-stack recipe](../deploy/podman/README.md)
for Windows/WSL2 and Linux x64. It is separate from the Docker deployment below.

For local Docker Desktop or private Tailscale access without a public domain,
use the [local Compose setup](../deploy/local/README.md). It defaults to
`http://localhost:8080` and supports optional `.env` overrides.

On Ubuntu, the [installer](deploy-vps.md#quick-start-one-command-on-your-own-domain)
sets this up with one command, keeping the data in `/opt/seira/data`.
The rest of this section is the same setup by hand.

One tenant = one container for the server plus Caddy for HTTPS.
Requirements: Docker with Compose, a DNS name pointing at the machine, and
ports 80/443 open.

```sh
git clone https://github.com/seira-bot/seira && cd seira/deploy
cp .env.example .env            # set DOMAIN
docker compose pull seira && docker compose up -d
```

That starts `ghcr.io/seira-bot/seira:latest`, the newest image a maintainer
published from `main`. Each release is also tagged `v…`. Move to the newest
release right away with `./update.sh`, which pins it by digest in `.env`. To build from your checkout instead: `docker compose up -d --build`. The
build needs about 6 GB of memory: on a smaller server, add swap first or use
the published image.

Then sign the engine CLIs in **inside the container** (their logins live on
the `data` volume, so they survive restarts and image upgrades) and mint a
pairing code for your first device:

```sh
docker compose exec seira claude                       # each CLI you listed in ENGINES
docker compose exec seira seira pair             # prints a code, a link and a QR
```

Paste the link (`https://<DOMAIN>/pair#code=…`) into Seira under **＋ →
Connect to a server**, or open it in a browser, and it is paired; see "Using it from your computer" for what a session is. Webhook
URLs (`https://<DOMAIN>/hooks/wh_…`) work without a session, and that is the
base the app prints on new hooks because the stack sets
`SEIRA_WEBHOOK_PUBLIC_URL`.

What the stack does, so you can adapt it:

- [`Dockerfile`](../Dockerfile) builds the UI and the self-contained
  server bundle, and runs them as an unprivileged user with `HOME=/data`.
  `--build-arg ENGINES="…"` (or `ENGINES=` in `.env`) bakes engine CLIs
  into the image.
- [`deploy/docker-compose.yml`](../deploy/docker-compose.yml) runs Caddy
  in its own container. It reaches the server over two Unix sockets in a
  shared in-memory volume (`SEIRA_TUNNEL_SOCKET`, `SEIRA_WEBHOOK_SOCKET`), so the
  server never binds anything but loopback, and a request that comes through
  Caddy is a remote one, as one through any proxy is. Caddy used to share the
  server's network instead; then a server container restarted on its own (a
  crash, `docker compose restart`, `stop seira`) came back in a new network and
  left Caddy refusing HTTPS in the old one while both showed healthy.
- [`deploy/Caddyfile`](../deploy/Caddyfile) terminates TLS and forwards
  the real `Host` plus `X-Forwarded-For`/`X-Forwarded-Proto`; the server's
  own pairing is the login. A shared-password `basic_auth` block is there,
  commented out, if you want a second wall in front of pairing.

Update with `git pull && ./update.sh`: it copies the data aside, starts the
stable version, and puts the old version and the data back if the new one
does not come up healthy ([what it does, step by step](deploy-vps.md#update)).
A build from source updates with `git pull && docker compose up -d --build`.
To update a build from v0.1.181 or older, first do the steps in
[Update from v0.1.181 or older](../deploy/local/README.md#update-from-v01181-or-older),
or Compose starts with an empty data volume.
State (chats, routines, engine logins, paired sessions) is on the `data`
volume; back that up.

The published image installs the current Chrome for Testing whenever a new
Stable ships. A build from source keeps the Chrome (and any `ENGINES`) it
installed first, because those layers sit beneath the app and stay cached
across code changes. To pick up the current ones, rebuild with a new tag:

```sh
docker compose build --build-arg CHROME_CACHE_TAG=$(date +%F) seira && docker compose up -d
```

## Running on a container platform (Railway, Render, Kubernetes, Cloud Run)

These platforms run the image's own command, with no `--init`, and usually
with a 64 MB `/dev/shm` and a limit on how many processes the container may
hold. The server image (`ghcr.io/seira-bot/seira`) is built for that:

- **It brings its own init.** tini is the image's entrypoint and collects
  the processes that bots' engines, browsers and shell commands leave behind.
  Without one they stay in the process table as zombies until the container's
  limit is reached, and then nothing new can start: bots fail with
  `spawn EAGAIN`. Keep the image's entrypoint when you set a start command.
  If your platform replaces it, the server says so in one line at start and
  starts itself again under the image's tini, which then stays process 1; an
  init of the platform's own on top (`docker run --init`, Compose's
  `init: true`) does no harm. A command you give the container runs as
  written, so start it with `seira …` or `node …`
  (`docker run --rm ghcr.io/seira-bot/seira seira --version`):
  a bare `--version` or `dist-server/seira.js`, which older images
  passed on to Node, no longer starts.
- **Chrome does not need a larger `/dev/shm`.** Where `/dev/shm` is under
  512 MB the bots' browser keeps its shared memory in `/tmp`, so there is
  nothing to set. `/tmp` is slower, and where it is itself in memory (Cloud
  Run) it counts against the container's memory limit; a 512 MB `/dev/shm`,
  where your platform lets you set one, avoids both.
- **Mount a volume at `/data`.** Engine sign-ins and all of Seira's
  state live there.
- **Give the platform a way in.** The server listens on `127.0.0.1` inside
  the container, which a proxy outside the container cannot reach. Any one
  of these works:
  - `SEIRA_LAN=1`: the server listens on every IPv4 address, on `SEIRA_PORT`
    (8799 unless you set it; point the platform there). It still drops any
    connection whose either end is not a private address (10/8, 172.16/12,
    192.168/16, 100.64/10, link-local), so it answers a proxy that reaches
    the container over a private network, such as an ingress controller
    inside a Kubernetes cluster, and refuses one that arrives from a public
    address: check which your platform's does. Every request through it is
    a remote one and has to pair.
  - A proxy next to the server (a sidecar in the same Kubernetes pod or
    Cloud Run service): share an in-memory volume between the two, set
    `SEIRA_TUNNEL_SOCKET` to a socket in it, and point the proxy at that
    socket, as [the Compose setup](#docker-with-https-on-your-own-domain)'s
    Caddy does. A sidecar can reach `127.0.0.1:8799` too, but then it must
    add `X-Forwarded-For` to every request (Caddy does): a loopback request
    with no forwarding header and a loopback `Host` is taken to be the
    server's owner.
  - A tunnel that dials out, so nothing has to reach the container: run
    your own `cloudflared` beside it, and use
    `seira serve --public-url https://seira.example.com` as the start command.

**How many processes and how much memory.** A container's process limit
(`pids.max`; Docker's `--pids-limit`, Kubernetes' `podPidsLimit`) counts
threads, not only processes, and every bot that is working holds an engine
and the small helper programs that give it its tools:

| What | Processes | Counted against the limit | Memory |
| --- | --- | --- | --- |
| The server itself | 3 | about 20 | about 1 GB |
| Each bot that is working | 6 or more | about 45, more while it runs commands | about 700 MB |
| Each open browser | about 13 | about 165 | about 400 MB |

These memory values are budgets. On a 2 vCPU server with small tasks, the
measured memory was lower: see [Benchmarks](benchmarks.md#results-real-models-on-a-small-vps).
[Capacity and limits](capacity.md) has the CPU of one job and the jobs that fit on a small server.
An engine stays loaded for ten minutes after its bot's last turn, so count
the bots that work within the same ten minutes, not only in the same second.
Leave room for the commands bots run: budget about 80 per working bot.

| Bots working at once | Process limit to ask for | Memory |
| --- | --- | --- |
| 5 | 1,024 | 6 GB |
| 10 | 2,048 | 10 GB |
| 20 | 4,096 | 18 GB |
| 34 | 4,096 | 28 GB |

The limit column includes two open browsers. A server opens more when its
limits leave room for them (at most 40% of the process limit and of the memory
go to browsers; `SEIRA_BROWSER_MAX_RUNNING` sets the number instead), and each
new browser also waits for room for its processes, as a turn does. If
your platform's limit is fixed and lower than the row you need, the server
still works: fewer bots run at the same moment and the others wait.

**Turns wait for room instead of failing.** In a container that was given a
memory limit or a process limit, the server holds a turn back while its
engine would not fit, and starts it by itself when there is room:

- It reads the container's own limits (cgroup `memory.max` and `pids.max`,
  v1 or v2) and what is used now, never the host machine's totals.
- Before it makes a turn wait it closes an engine no turn is using. An idle
  engine otherwise stays loaded for ten minutes for the conversation in
  front of you and thirty seconds for work nobody is watching (a teammate's
  task, a routine), and no more stay idle than fit beside the ones working.
- A waiting turn says so in its chat ("Waiting for room on this server…"),
  and again every ten minutes. A routine's run waits the same way; a routine
  is never switched off for it.
- A bot's browser opens only where its processes fit under the process
  limit. Each open browser is counted at its full size for as long as it
  runs, so one that a bot opens halfway through its turn is never missed.
  With no room, the browser call waits up to 20 seconds, then tells the bot
  that the server is close to its limit and to try again later.
- If the system refuses to start a bot's engine anyway (`spawn EAGAIN`,
  `EMFILE`, `ENOMEM`), or the kernel stops an engine for memory, that is the
  server's shortage, not the AI's failure: nothing is sent to a backup AI
  and no Chief is asked about it. The chat shows one line, the turn starts
  again by itself once, half a minute later, behind the same wait, and only
  if that fails too are you told. A failure that names its own cause (a usage
  limit, a sign-in) is always shown as it is.
- A new engine that says nothing for 90 seconds is stopped the same way only
  while the server is short of room (its process limit nearly full, a start
  refused since the engine began, or memory short) and only once the
  engine and everything it started have stopped using the CPU. A slow first
  start, such as an engine that `npx` is still installing, is left to finish
  or to time out on its own.

`SEIRA_TURNS_MAX_RUNNING` sets how many turns run at once on the whole server:

| Value | What it does |
| --- | --- |
| unset | On a Linux server, in a container or not: a number worked out from the memory and the process limit (below). On Windows and macOS: no limit. |
| `auto` | The worked-out number on any self-hosted server. |
| a number | That many turns at once. The live checks on memory and processes still apply. |
| `off` or `0` | No waiting at all. |

At start the server logs one line that names `SEIRA_TURNS_MAX_RUNNING=off`, the way to turn the waiting off. A server
with a lot of memory and many bots can see turns wait where they did not wait before: set a larger number, or `off`.

The worked-out number is the smaller of two: the memory (the container's limit, or the machine's) less a tenth
(at least 320 MB), divided by 700 MB for an engine; and the process limit
less a tenth (at least 32) and 40 for the server, divided by 60. A 4 GB
container runs 5 turns at once, an 8 GB one 10; a process limit of 512 allows
7, 1,024 allows 14, 4,096 allows 60. The desktop app does not use a number
here: on Linux a new turn waits while the memory for bots is full,
and `off` turns that off ([memory for bots](linux-desktop.md#memory-for-bots)).
A Seira Cloud keeps its own rules.

On Kubernetes a pod's process limit (`podPidsLimit`) is set above the
container, where the server cannot read it. The server then learns it from
the first refused start and holds turns below that count for the next half
hour; set `SEIRA_TURNS_MAX_RUNNING` to a number to avoid that first refusal.

**Reading how close the server is.** At start the server logs one line with
what it found, for example `processes: process 1 is an init; limits:
processes and threads 512, memory 4096 MB, ulimit -u unlimited, /dev/shm 64
MB`. It logs one more line the first time it passes 80% of its process limit,
one the first time it passes 80% of its memory limit, and one the first time
more than 20 exited processes are waiting to be collected (which means the
container has no init). `GET
/api/diagnostics/performance` and the performance part of a problem report
carry a "Process room" block: what process 1 is, the limits, how many
processes, threads, zombies and open files there are now and at their most
since start (engines by kind, browser, tool servers, commands, other; sampled
each minute, and the kernel's own exact high-water marks where cgroup v2
keeps them), how
many turns run and wait and the longest wait, and counts since start of
turns that waited, starts the system refused by error code, engines that
never came up, and processes that had to be force-stopped or outlived their
turn. It holds numbers and fixed words only: no command line, path, bot name
or message.

**Per bot.** The same report carries each bot's share, taken from the same
process list (no extra work per bot): its processes, threads, resident memory
(now and at its most since start) and CPU time, counting its engine, what the
engine started (including what outlived its turn in the engine's process group
or session) and its own browser. An engine or browser several bots share (a
shared engine process, a browser profile used by more than one bot) is counted
once as "shared", never against any one bot. The report shows the ten bots
using the most memory; `GET /api/diagnostics/bots` (admin only) lists every
bot. Bot ids and numbers only.

**Idle engines close sooner when room runs short.** A conversation's engine
stays loaded after its turn (10 minutes by default, `SEIRA_SESSION_IDLE_MS`;
30 seconds for work nobody is watching), a bot's browser stays open for its
idle time, and a process several bots share is recycled a minute after its
last session (`SEIRA_ACP_SHARED_RECYCLE_MS`; this one stays fixed). Where turns
wait for room, a conversation's engine time and a browser's idle time shrink
as memory or the process limit fills, down to a tenth (never below their
floor), and engines already kept are looked at again every few seconds.
Before a new turn or browser waits for room, the engine idle longest is
closed.

**One bot's memory.** Where turns wait for room, the server watches how
much memory each bot uses against twice its fair share (the memory over
the turns that may run at once), at least 1,900 MB and at most 80% of it,
for each engine the bot runs (a bot with several conversations open may use
that much for each). By default it only writes down a bot that stays over
(for 30 seconds, or sooner while memory is short): the bot's id, the memory
it used and how it was measured, the limit, its engines and the room left
go to the server log and the health report. Nothing is stopped. To have the
server act, set `SEIRA_BOT_MEMORY_MAX_MB` to a number of MB (any Linux host;
in the desktop app the number is the limit for all bot work together, see
[memory for bots](linux-desktop.md#memory-for-bots)); `auto` is the default
(watch only) and `off` turns the watching off. Even then it acts only while the server is short of
memory, only on the bot using the most, and in steps: first what the bot
left running and its idle engines; then, measured again and still over, its
largest busy engine. The browser of a stopped engine's conversation is
closed once that turn lets it go. A turn whose engine is stopped ends with a
line saying the bot used more memory than this computer allows for one bot.
Engines and browsers several bots share, and a process other conversations
may join, are never stopped this way; on a Team Cloud only the stopped
conversation's own browser is closed, never the same bot's browsers for
other members. The
server watches by reading its process list; it logs at start whether the
host also offers a systemd scope or a delegated cgroup. A server uses a
systemd scope only with `SEIRA_BOT_MEMORY_FENCE=on`, which puts all bot work
under one kernel limit, as the desktop app does
([memory for bots](linux-desktop.md#memory-for-bots)).

**Bots' cloud computers do not count.** A bot's cloud computer runs at the
provider that hosts it, not in this container, so its desktop and browser
use none of the container's processes or memory. Only the built-in browser
described above runs here.

### Railway

Railway runs the published image as a service. You do not need a terminal.

1. Create a service from the image `ghcr.io/seira-bot/seira:v<version>`.
   Use a release tag, not `latest`, so that a redeploy keeps the version.
2. Attach a volume at `/data`.
3. Set these variables:

   | Variable | Value | Why |
   | --- | --- | --- |
   | `SEIRA_SETUP_CODE` | 12 random symbols from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` | The code for the first admin sign-in. |
   | `SEIRA_LAN` | `1` | Railway's proxy reaches the container from a private address (100.64/10). |
   | `PORT` | `8799` | Railway sends the public domain's traffic to this port. |
   | `RAILWAY_RUN_UID` | `0` | Railway mounts the volume as root, so the container starts as root. |
   | `SEIRA_DROP_ROOT` | `1` | The server gives `/data` to the `seira` user and continues as that user. |
   | `SEIRA_PUBLIC_URL` | `https://${{RAILWAY_PUBLIC_DOMAIN}}` | The links that the server prints use the public address. |

4. Generate a public domain for the service. Set the health check path to
   `/api/health`.
5. Deploy. Open the domain in a browser and type the code from
   `SEIRA_SETUP_CODE` on the sign-in page. This browser is now the first
   admin.
6. Install and sign in the engines from Settings → AI → Providers.

**The setup code.** `SEIRA_SETUP_CODE` works on any self-hosted server,
also with Docker or Podman, when you have no terminal for `seira pair`.
Make the code on your own computer:

```bash
node -e "const a='23456789ABCDEFGHJKLMNPQRSTUVWXYZ';console.log(Array.from(crypto.getRandomValues(new Uint8Array(12)),b=>a[b%32]).join(''))"
```

- The server refuses a code that is easy to guess, such as an example from
  these docs or a code with few different symbols.
- It works once. The server keeps a hash of each used code in its data
  folder, and does not open that code again after a restart or a redeploy.
- It works only while the server has no admin. When an admin signs in in
  any other way, the code stops working.
- It expires 7 days after the server first opens it, also across restarts.
  To use a setup code after that, set a new value and redeploy.
- If the right code stops working before you use it, redeploy.
- The server removes it from its environment at start, so the processes
  that it starts do not inherit it. The log never shows it.
- The desktop app, a hosted workspace and a Seira Cloud home ignore it.

To sign in again after you lose the only admin browser, open a shell in the
service (`railway ssh`) and run `seira pair`.

**Starting as root.** `SEIRA_DROP_ROOT=1` has an effect only when the
container starts as root. Then the server changes the owner of `/data` and
of the data folder to `seira` when root owns them (not the files in them),
and runs as `seira`. If it cannot become `seira`, it stops with one line
that says why. Without the variable, nothing changes.

**Limits on Railway.**

- Bots run without the bubblewrap sandbox, as in every container install.
  Use the service for yourself only.
- Other services cannot send webhooks to it: the webhook receiver is not on
  the public domain.
- Per-bot Linux desktops (**Local VM**) are not available.

## From source

Requirements: Node 24+, pnpm, and at least one agent CLI installed and
signed in on the server.

```sh
git clone https://github.com/seira-bot/seira && cd seira
pnpm install

# choose where data lives and start the server
SEIRA_DATA_DIR="$HOME/.seira" SEIRA_PORT=8799 \
  node --experimental-strip-types server/index.ts
```

The server keeps the data folder private to the account that runs it: at start it
removes every group and other permission bit (mode 0700) from the folder and its
subfolders, and stops with a message if it cannot, for example when another account
owns the folder or the mount refuses `chmod`. When several accounts share one install
on purpose, set `SEIRA_DATA_DIR_GROUP_ACCESS=1`: the owner's group may then read, write
and enter the folder (mode 2770), and other users still cannot.

For something durable, let the CLI write the service for you:

```sh
npx @seira-bot/seira service install --domain seira.example.com   # or --public-url, --tailscale, --lan
```

It renders a systemd unit (Linux) or a launchd agent (macOS) that runs the
same `seira serve …` with your options, restarts it if it stops, and,
for `--domain`, grants the unit the capability to bind ports 80 and 443
without root. The file is written next to your data and the two commands
that install and start it are printed (they need `sudo` on Linux).
`seira service uninstall` prints the reverse. Run from `npx`, it
first installs a copy of the same version into `<data dir>/app/<version>`,
because npm may prune its npx cache. The unit points at that copy. Not being
a terminal, the service writes no pairing code into its log: run
`npx @seira-bot/seira pair` when you need one.

Engine CLIs read their logins from the service user's home: sign them in
from Settings → AI → Providers (below), or as that user in a terminal, before you
rely on routines running unattended.

## Installing the engines without a terminal

Engines whose installer is an npm package (Claude Code, Codex, OpenCode,
MiniMax, pi) can be installed and updated from **Settings → AI → Providers** when
npm is on the server's PATH. Seira runs `npm install -g` as its own user into
`<data dir>/tools/npm`, so nothing needs sudo and nothing touches a global
prefix; that folder goes ahead of everything else on the engines' PATH, so
the copy Seira installed is the one bots run. The package name comes from the
engine's own install descriptor, never from the browser. Engines installed
by a `curl | bash` script still need the command on the server.

## Provider keys, billed per token

**Settings → AI → Other services** takes the keys a whole workspace
runs on, for people who would rather pay per token than have every user sign
in. Keys are write-only: the page shows connected-or-not and a **Test** button
that makes one read-only request to the provider from the server.

- **Anthropic API key**: while one is saved, every Claude bot runs on it and
  Claude Code reports the real cost per turn to the usage ledger. Nobody has
  to sign in, and Settings → AI → Providers shows "workspace API key" instead of a
  person. Remove the key to go back to personal logins. The server's own
  `ANTHROPIC_API_KEY` environment variable is deliberately ignored; use the
  page, `config.json`, or `SEIRA_ANTHROPIC_API_KEY`.
- **OpenAI-compatible API key and base URL**: OpenRouter by default, or Groq,
  Together, a gateway, or `https://api.openai.com/v1` for OpenAI itself. This
  powers the OpenAI-compatible engine. Codex has no key path by design and
  always uses a personal ChatGPT login.
- **xAI API key**: the Grok API engine and xAI image generation.
- **MiniMax API key**: the MiniMax API engine. A saved key goes to a MiniMax
  engine that has no key or endpoint of its own. With no saved key, the engine
  reads the server's `MINIMAX_API_KEY`, then `~/.mmx/config.json`.

A saved key goes only to its own engine and only to the workspace's endpoint:
an engine instance in `config.json` with its own base URL or its own key (a
router or proxy) never receives it.

**OpenCode is the exception to "the server's own environment is ignored".**
Like `opencode` in a terminal, it reads provider keys from its environment
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`,
`KIMI_API_KEY`, `MOONSHOT_API_KEY`, `MINIMAX_API_KEY`) and offers those
providers' models, billed to that key. It does so only where the server's
environment is one person's own: never on Seira Cloud, a hosted team
workspace, an organisation-managed desktop, or a server whose sign-in list
lets other people in (users, more than one admin, or a whole domain).
Providers added with `opencode auth login` work everywhere.

## Many client workspaces on one server

`seira fleet` runs one workspace per client on a single Linux server,
each as its own OS user, its own `seira@<name>` service on its own
loopback ports, its own data folder, brand, sign-in list and provider key,
reached at `<name>.<your domain>` through the system Caddy. Bots of one
workspace cannot read another's files or reach its API: the data lives in a
private home, the unit runs with a private `/tmp`, no new privileges and a
read-only system, and an nftables rule keeps each workspace's ports to its
own user, Caddy and root.

Once, as root, with the package installed permanently and a wildcard DNS
record (`*.example.com`) pointing at the server:

```sh
seira fleet init --domain example.com
```

That writes the template unit, the fence and its unit, the workspace folders,
and adds `import /etc/caddy/seira.d/*.caddy` to `/etc/caddy/Caddyfile`. Then per
client:

```sh
seira fleet create acme --admin owner@acme.test --member @acme.test \
  --brand /root/acme-brand.json --anthropic-key-file /root/acme-anthropic.key \
  --cap 50 --memory 1G
seira fleet users acme add bob@acme.test --chat-only
seira fleet list
seira fleet suspend acme      # 503 page, service stopped; resume undoes it
seira fleet upgrade           # new release, then every running workspace restarted in turn
seira fleet delete acme --yes # add --keep-data to keep the home folder
```

Give `init` `--operator USER` (the Unix user your own workspace runs as; the
user behind `sudo` by default) and it also installs the **fleet agent**: a
root service on a Unix socket only that user may open. Your workspace then
shows **Settings → Installations** (with the enterprise `admin` feature): create
an installation, add or remove who may sign in, suspend, resume, delete, upgrade
all, and see each one's spend this month. Every action goes through the
agent's audit log at `/var/log/seira/fleet.jsonl`.

`https://acme.example.com` is up when `create` returns; the first admin signs
in with an emailed code. `SEIRA_LICENSE_KEY` in the environment (or
`--license-key`) is carried into every workspace so a partner's white-label
key covers them all. Not root? Every command prints the exact steps to run as
root instead, and `--dry-run` always prints.

## Signing the engines in without a terminal

On a hosted server, the engine CLIs sign in from Settings → AI → Providers:

- **Codex**: "Connect ChatGPT" shows a one-time code to enter on OpenAI's
  device page. Once connected, Settings names the account and offers
  **Sign out of ChatGPT** so a different person can connect their own.
- **Claude Code**: "Sign in to Claude" opens Anthropic's own sign-in page in
  your browser; after you sign in it shows a code, which you paste back into
  Settings. The server hands that code to the unmodified `claude` CLI once and
  never stores it; the login lands where Claude Code keeps it for the account
  that runs your bots. This is the sign-in Anthropic permits for a hosted,
  unmodified Claude Code with your own subscription; the bots then share that
  subscription's usage limits. Once signed in, **Manage account and sign-in →
  Sign out of Claude** runs `claude auth logout` for that account's
  configuration directory, confirmed with `claude auth status`, so a different
  person can sign in with their own subscription. Stop running Claude tasks
  before switching accounts: signing out does not cancel them.

## Using it from your computer

Pair once, then use the server from any browser on any machine that can
reach it. On the server:

```sh
npx @seira-bot/seira pair                         # npm install
pnpm seira pair                                # from a checkout
docker compose exec seira seira pair     # Docker
```

It prints a 12-character pairing code (it works once, for 10 minutes, or up
to a day with `--ttl 24h`) and the link with the code in it, built from the
address the server is reached at (`--public-url`, `--domain`,
`--tailscale`, `--lan`, or `SEIRA_PUBLIC_URL`). Open the link, or open `/pair`
on that address and type the code. The browser gets a session cookie (30
days, renewed on use up to 180 days from pairing, revocable) and the app
loads. `npx @seira-bot/seira devices` lists the paired devices and
`devices revoke ID` signs one out.

From the **desktop app**, choose **＋ → Connect to a server** and paste the
link. You can also type the address (`seira.example.com`,
`192.168.1.20:8799`, a `*.ts.net` name) and the pairing code in its own
field. The sheet looks the address up and names what it found, for example
"✓ hetzner-1 · Seira 0.1.147 · HTTPS". A bare address tries https first,
then plain http when the address is private. Plain http works only on a
private network (LAN addresses, Tailscale's 100.64/10 and `*.ts.net`,
`*.local`); a public http address is refused with what to do instead.
Generate a fresh code for each device: `npx @seira-bot/seira pair --label "My
desktop"` gives full access, and `--phone` gives chat and approvals only. A
code already used by your phone cannot also pair your desktop.

**Connect to hetzner-1** opens the server's own page with the code, and the
app stays signed in across restarts. The rail at the window's left edge
switches between this computer and each server, without moving bots or
chats. A link copied elsewhere also works from the **Server** menu's **Add
Server from Copied Pairing Link…** (on Windows and Linux, press Alt to show
the menu bar).

**The saved copy.** When you open a server or a workspace again, the desktop app
shows its saved copy at once, with a **Syncing…** chip, until the live data
replaces it. You can read it and type the next message, but not change anything
else. The copy holds the bot list and up to 50 messages of your last chat there, as text. It never
holds attachments, pictures, files or settings, and text that is clearly an API
key or a password is masked. The app keeps the copies of at most five servers
on this device, each for one server and one sign-in. **Sign out** and **Remove
from list** delete the copy. When a server ends your session while the app is
closed, the copy goes the next time you open that server. If you lost access to
a bot or a room since your last visit, its name and your saved messages from it
still show until the live list arrives. A browser keeps no copy, so there you
type once Seira is connected.

**You can type before Seira connects.** Text only: files, commands and settings
wait for the live app. A message shows as **Sending…**, goes out in the order
you typed it once the live data is there, and can be cancelled while it waits.
If one fails, the rest wait until you choose **Retry** or **Cancel**.

**When the server does not answer**, the chip says **Offline · saved copy**, and
a banner names the server and says from when the copy is. Seira tries again
after 5, 10 and 30 seconds, then every minute, and goes on by itself when the
server is back. **Try again** tries at once. A message that you type meanwhile
says **Waiting for** and the name of the server.

**A server that you added yourself opens while it is down.** The app also keeps
its own files (its page, scripts and styles) of that server on this device, so
the window goes there at once and shows the saved copy. When the server is
back, the page loads again, with the server's own version. Without a saved
copy, the app asks first, as before: **Try again**, **Remove from list** or
**Cancel**. For a server on your tailnet, the question also says to check
Tailscale on this computer before you remove the server. My Cloud, a team's
Cloud and this computer keep no such files.
**Sign out** and **Remove from list** delete them with the copy, also while the
server is down. The app keeps them once a server runs a version that has this
feature, and for a server at an `http://` address from the next time you start
the app.

**Going back to it within five minutes does not wait for the server.** The
window opens from those files and shows the saved copy at once, and the app
asks the server meanwhile. This counts for the last server you left, until you
quit the app, and only while the server's last answer was that you are signed
in. If the server ended your session since then, the saved copy shows until its
answer arrives, and then it is deleted.

A message asks **Send now** or **Cancel** first when it waited more than 24
hours, when it wakes more than five bots of a room, or when it can stop bots or
let stopped ones answer again. When its chat is gone, it ends as **Not sent** and
never goes to another chat. You can copy the text of a message that failed.

A message that waited never answers a question, an approval or a sign-in card:
you typed it before you could see that. Answer those in the live app.

Waiting messages stay on this device as you typed them, nothing masked, with the
copy they belong to. They never go to another server or sign-in, and they are
deleted together with that copy.

**Another workspace on this computer.** It starts a server of its own first. When
you switch to it from a workspace on this computer, the window says **Starting
<workspace>…** until that server answers. You cannot
type or click in the old workspace meanwhile. A message that you had not sent
is still there when you switch back.

**Let your server use this computer.** When the desktop pairs with a code for
everything (the server's owner), it asks once: **Let <server> use this
computer?** with **Allow** or **Not now**. Allow lets the server's bots see and
use the apps on this computer's screen, and run the MCP servers you keep for
it, while the app is open. Folders and the terminal are added in **Settings → Updates & help → Your
computers**, where each server of yours has a **Share this computer** switch and
**Choose what it can use**; the switch turns it off at once, and the menu bar's
Seira item pauses it with your Clouds. The server needs nothing turned on:
it takes a computer from its owner's pairings only, and a phone code or another
person's pairing is never asked. Set `features.sharedComputers` to `false` in the
server's config to turn this off, or to `true` to let every paired session lend
its computer. Nothing is shared without that Allow, unless you make the server
your bots' home (below). In **Settings → Updates & help → Your computers**, then the server's **Computer
access**, choose read-only folders and optionally allow edits. Unrestricted
terminal and screen/app control are separate opt-ins, confirmed in a native
dialog. They can access information outside the selected folders. Share only
with a workspace you trust; its bots and AI providers may receive shared content.
A folder read takes a file of up to 2 MiB and a write at most 256 KiB;
transfers do not follow links or delete files. Local screen control also needs OS permissions and a supported
desktop driver. Microphone access is not included.

**Make the server your bots' home.** Bots work together only within one
place: bots on this computer can't reach bots on the server. To bring them
together, right-click the server's circle at the window's left edge and choose
**Make <server> my home**. The app moves this computer's bots, chats, memory,
skills, logins, apps and keys, and routines there the way it moves them to My
Cloud: everything is copied while you keep working, then at a quiet moment this
computer stops for good, the rest goes, both sides are checked, and the server
switches on what was on here, so no routine ever runs twice. The account area
says how it goes, and after a day of failing it says the move needs you, with
Try again. Afterwards the server is what the window opens, and this computer
works for it by itself as it does for My Cloud: no access dialog, only the
menu bar's item with Pause.

While your bots live on the server, this computer's copy is stopped, so there is
no plain switch to it. To use this computer again, choose **Bring bots back to
this computer** in the server menu at the top of the sidebar, or next to This
computer in **Settings → Updates & help → Your computers**. Seira asks first.
Then this computer opens with every routine and other automation off. Turn on only the ones you want. Your bots also
stay on the server.

Until then, a bot that asks for a teammate living in your other place says where
that teammate lives and how to bring them together, instead of only that it
can't reach it: the app tells each place of yours the names of the bots your
other places have, and nothing more.

This is offered only for a server that is yours alone: you paired with it as an
admin, and its sign-in list names no members and no other admin (Settings →
People). A server other people sign in to keeps the explicit **Share this
computer?** flow above, and its bots stay where they are. Both sides need this
release: an older server says to update it first.

To move by hand instead, export a backup from this computer in **Settings → Import & export → Take things out → Export full
backup**, then import it on the server in **Settings → Import & export → Bring things in → Import
backup**. API keys, engine sign-ins, paired devices and passkeys stay where they
are on both sides; routines arrive paused. An older desktop app's **Copy this
computer here** is answered with "Update Seira to bring your bots here by
itself."

Only conversations you start yourself on that server can use what you share;
other people's bots, routines and webhooks there cannot. Keys and sign-in
stores (`~/.ssh`, cloud CLIs, browser profiles, keychains) and `.git`
internals stay out of reach of any shared folder, and the desktop keeps a log
of every request under **Computer access**.

Sharing works while this desktop is awake and running, including when viewing
another workspace. **Stop sharing** revokes access; closing the app stops the
connector. An action already sent to a local app may still finish. **Forget**
also stops sharing and signs this desktop out, without deleting the server's
bots or conversations. If sign-out cannot reach the server, the app warns you;
revoke its session there when reachable again, or if the device is gone.

What this changes about the trust model: the server still binds loopback
and still trusts programs on loopback as the owner, though never a browser
(below). A **paired session** is the second way in: a bearer token or the cookie, same-origin only, with a scope (`admin`
by default, `--phone` for a device that may chat but not change settings or
pair others). Five wrong codes in five minutes from one address lock that
address out for five minutes ("Too many wrong codes. Try again at 11:19.").
Behind a proxy that names no client, every visitor looks like this machine,
so those wrong codes never lock anyone out: after five of them the open
codes stop working and a new one has to be made. Over plain HTTP (`--lan`,
or a LAN address without TLS) the cookie is not marked `Secure` and travels
in clear: use HTTPS (`--public-url` behind your proxy, `--domain`,
`--tailscale`) for anything beyond a trusted private network.

A loopback request counts as the owner only when it really comes from this
machine. A client on the LAN that writes `Host: 127.0.0.1` is still a
stranger.

Native clients (CLI, scripts) send the token as `Authorization: Bearer …`
and take a 5-minute ticket from `POST /api/auth/stream-ticket` for the
event stream, because `EventSource` cannot set headers:
`GET /api/events?ticket=…`.

`GET /.well-known/seira/environment` is public and tells a client what
it is talking to: a stable `environmentId`, the label, the version and
capabilities. Saved connections check the id so a reused address that now
points at a different server is refused loudly.

An SSH tunnel still works, and is the right answer when the server has no
address of its own:

```sh
ssh -L 8799:localhost:8799 you@your-server
# then run `seira pair` on the server and open the "Browser on this machine" link it prints
```

The browser signs in once through the tunnel, like any browser on the server
itself.

### A browser signs in

A browser never gets loopback trust, on any server: a request that carries
the `Sec-Fetch-Site` or `Sec-Fetch-Dest` header (every browser sends them to a
loopback address, and a page cannot remove them), or a WebSocket handshake
with an `Origin`, needs a session: a web page is not the person who owns the
server, even when it runs on the same machine. Programs are unaffected: the
CLI, scripts, `curl` and the companion send neither header.

So the first time you open the web UI in a browser on the server's own
machine, it shows the sign-in page. With no way in, `seira pair` prints
a link for it:

```
  Browser on this machine     http://127.0.0.1:8799/pair#code=XXXX-XXXX-XXXX
```

Open it and choose **Connect** (or type the code on the sign-in page); the browser
keeps its session cookie from then on. `seira` (the guided start) prints
the same link when it opens the browser. The desktop app is unaffected:
its window adds the app's own per-launch owner header to every request and
WebSocket it sends to its server, and no other Electron session may reach the
server at all.

For development, `pnpm dev:server` sets `SEIRA_DEV_TRUST_LOCAL_BROWSER=1`, so a
browser on Vite's dev page (`pnpm dev`) is the owner as before. The server
honours it only when it runs from source with owner trust, logs a warning, and
ignores it in a build, the desktop app, a hosted workspace and Seira Cloud.
Run `SEIRA_DEV_TRUST_LOCAL_BROWSER=0 pnpm dev:server` to try the sign-in.

### Open this server from a dashboard

A dashboard that manages your server can open Seira in your browser with one click and no code. The server must hold a
key that it shares with that dashboard. Without the key the route does not exist, and nothing changes.

The dashboard gives you a key record. Put it on the server as the user that runs the server. The command reads the record
from standard input, so the key is in no argument and no shell history:

```sh
seira handoff place < key.json      # put a key here, or replace the one that is here
seira handoff status                # for whom, and for which address
seira handoff remove                # the dashboard cannot put it back
```

In Docker: `docker compose exec -T seira seira handoff place < key.json`. Delete `key.json` afterwards. A new key works at
once, with no restart.

The key and the owner record are then in one file in the data folder, `owner-handoff-key.json`. Only the server's user may
read it (mode 0600). Seira ignores a file that others can read. On Windows it does not check this.

```json
{
  "version": 1,
  "key": "<at least 256 random bits, base64url>",
  "owner": { "id": "<the owner's account id>", "email": "you@example.com" },
  "address": "https://seira.example.com"
}
```

The dashboard sends the signed request in [Pairing: the Admin's signed request](cloud-pro.md#pairing-the-admins-signed-request),
with these differences:

- The body is `{"purpose":"browser","ownerId":"<the owner's account id>"}`. `label` and `ttlSeconds` are optional.
  `owner`, `team` and `member` are refused: a request cannot say who the owner is.
- It must arrive over HTTPS at the `address` in the file.
- The other signed Cloud routes stay closed, and the server does not become a Seira Cloud.
- Failed requests have their own limit, 10 in a minute for each source. It never refuses a valid signature, and it
  does not lock anyone out of the other ways to sign in.
- For up to a minute after the server sees its first key, it answers `503` with `busy`. Try again.

The answer holds a sign-in that works once, for two minutes at most. The tab opens
`https://seira.example.com/pair#signin=<credential>`. The page names the owner and waits for **Continue**. The browser
then has a session with admin rights, which you can end in the list of paired devices.

**Bots outside a box.** A bot that does not run in a [box](bot-box.md) runs as the same user as the server
and can read the key. A copied key gives admin rights from anywhere, also after the bot is gone. So the hand-off is on by
itself only while every bot runs in a box (`SEIRA_BOT_BOX=1`) and the box passed its check. In all other cases it is
refused until the owner accepts the risk. If a bot could run outside a box while a key was there, that key does not work
again when every bot is back in a box: use a new key. This also holds for a key in a file that Seira ignored.

A box has limits here. A bot in a box can change files in the home folder of the server's user, for example `~/.bashrc`,
and what it writes there can run outside the box later. Run Seira as a user of its own that nobody signs in to.

| A valid request gets `403` with | It means |
|---|---|
| `off` | An admin turned the hand-off off. |
| `bots_outside_box` | A bot can run outside a box, and the owner has not accepted the risk. |
| `new_key_needed` | A bot could run outside a box while this key was there, or the previous owner had this key. |
| `owner_changed` | The key is for another owner than before, and nobody said that the server changed hands. |
| `clearing_previous_owner` | The sign-ins of the previous owner have not ended yet. Try again. The server's log says what failed. |
| `sign_in_list_fixed` | `SEIRA_SIGNIN_EMAILS` or `SEIRA_SIGNIN_MEMBER_EMAILS` still names who can sign in. Remove both and restart. |
| `box_not_checked` | The server has just started and the box is not checked yet. Try again in a minute. |
| `wrong_address`, `wrong_owner` | The request came to another address, or names another account. |

**In Settings.** Once a key is here, an admin sees **Settings → Overview → Open from a dashboard**, in Advanced or Panel
mode: for whom the key is, at which address, and whether it works now. The switch turns it on and off. **Turn on anyway**
is there while a bot can run outside a box, and asks first. While it does not work, **Sign them out** ends the browser sessions
that the dashboard opened, except the one you use.

`GET /api/owner-handoff` tells a signed-in admin the state. `POST /api/owner-handoff` with `{"on":false}` turns it off
and closes the open sign-ins. `{"on":true}` turns it on, and `{"on":true,"acceptBotsOutsideBox":true}` also accepts the
risk. Add `"forKey"` with the `keyId` from `GET` to accept it for that key only: if another key is there by now, the answer
is `409`. Only the owner in the record can turn it on, from a signed-in session. A paired device without an email counts as
the owner's when the sign-in list names nobody else as an admin. A local request without a session is refused, but a
program on the server's machine can pair itself first, and so can a bot outside a box. To stop that, set
`SEIRA_LOOPBACK_TRUST=service`. The choice is kept in `owner-handoff.json`. Admin activity records each change.

**Replace or remove the key.** The old key stops at once, and a sign-in that it opened but that nobody used yet no longer
works. Browsers that are already signed in stay signed in. The command says so, and `--end-sessions` signs them out too.
For that the server must be running, and with `SEIRA_LOOPBACK_TRUST=service` you do it in **Settings → Phone & devices**.

**A new owner.** When the server goes to somebody else, place a key for the new account with
`seira handoff place --new-owner < key.json`. It needs a new key: never place one again that the previous owner had. The
command first signs out of the tunnel account, unless it is already the new owner's. The server then:

- empties the sign-in list, and removes all passkeys;
- signs out every browser and paired device, and ends every access token and open pairing code;
- forgets the previous owner's choices about the hand-off.

Remove `SEIRA_SETUP_CODE` from the server's environment too: a code that nobody has used still opens an admin sign-in.

If the server is not running, it does this when it next starts. Without `--new-owner` a key for another account is
refused. A changed email with the same account id is no new owner.

Everything else stays: bots, chats, AI accounts, connected apps, Bot API keys, webhooks, a linked WhatsApp, the account
for published pages, linked servers and SSH logins. Some of these are ways in too, so check them yourself before you hand
a server over.

A Seira backup and the copy that an update makes hold neither file, and a restore or a rollback leaves the ones on the
server as they are. A disk snapshot, or a copy of the data folder that you made yourself, can bring an old key back: after
you restore one, replace the key, end all sessions and check the owner in the file. The same goes for the update
[by hand](deploy-vps.md#paths-a-and-c-npm-with-the-service-above-one-command-with-a-way-back). If you use the npm update service, install its runner again before you place a
key: a runner from an earlier version still copies the key and puts it back.

### Loopback trust: owner or service

Every bot's shell runs on the server as the same user, so every bot is a
loopback caller too. On a server one person uses that is fine: the bots are
theirs. On a workspace several people share it is not: a user could ask a
bot to `curl` the local API and change settings, keys, MCP servers or
webhooks as the owner. The server therefore decides at start-up how far a
loopback request **without a session** is trusted, and logs it:

```
local requests: owner trust (self-hosted default)
local requests: service trust (hosted workspace); without a session, loopback may use only health, the Slack worker's guarded routes and bot capability routes
```

| Trust | Default for | A session-less loopback request may |
|---|---|---|
| `owner` | a self-hosted server, the desktop app | do everything, as today |
| `service` | a hosted workspace: any of `SEIRA_ADMIN_URL`, `SEIRA_ADMIN_WORKSPACE` or `SEIRA_ADMIN_MEMBERSHIP` set (shared-workspace Full access only works there, so it is covered too) | read health, who-am-I, the bot list, a thread's messages and a bot's picture; open a thread; send through the guarded route; watch and stop its exact request; withdraw a queued line; **decline** a card; use the bots' own capability routes (`/api/internal/*`, which check their own per-turn token) |

Under `service`, everything else from loopback needs a real session and
answers 403: settings and keys (`/api/config`), instances, MCP servers,
webhooks, sessions and pairing, people and sign-in lists, usage, budgets,
the decision log, fleet, workspace backups, creating or loosening bots, and
approving or answering any card. The Slack worker (the only session-less
local caller a hosted workspace has) needs nothing more and keeps working
unchanged. Sessions — a portal sign-in, an email sign-in or a pairing — work
exactly as before, with their own scopes.

Set `SEIRA_LOOPBACK_TRUST=service` on a self-hosted server people share (with
an email sign-in list, say), or `SEIRA_LOOPBACK_TRUST=owner` to opt a hosted
workspace back into the old behaviour (the log then warns). Any other value
means `service`. The desktop app ignores the setting: its local changes
already need the app's own per-launch capability. Seira Cloud ignores
it too and is always `service` (docs/cloud-pro.md).

With `service` on a self-hosted server:

- `seira serve` in a terminal still prints the first pairing code. It
  hands the server it starts a one-off secret over the server's stdin (never
  its environment, which every engine inherits), and that secret opens the
  pairing route for that CLI alone. Pass `--no-pair` to skip the code; if
  the server refuses one anyway, `serve` says why and keeps running. Not in
  a terminal (a service), it prints no code and points at email sign-in.
- `seira pair` and `seira devices`, run later from another
  terminal, are refused like any other admin change and say so. Pair from
  the server's Settings while signed in as an admin, or let people sign
  in with their email (`seira access add you@example.com`, which edits
  the sign-in list on disk).
- A browser on an SSH tunnel gets the sign-in page instead of the app.
- The MCP server script works with `SEIRA_TOKEN` set to a paired session.

**What `service` does not close yet.** Any bot's shell can still do
everything the Slack worker does, and on a shared workspace that is a real
gap: it can post into any bot's thread through the guarded route, including
an existing Full-access thread (`expectedApprovalMode: "full"`), and while
shared Full access is on it can open new Full-access threads. Either way the
work runs with Full access and no card, so a user who can talk to a bot
can get Full access through it. It can also stop a request and decline a
card. It cannot approve a card, change settings, keys, people or sessions,
or loosen a bot's permissions. The planned fix is a relay token that only
the Slack worker holds, so these routes stop answering session-less loopback
at all; until then, turn shared Full access on only where every user may
have Full access. Files the server's user owns (`config.json`, the engine's
environment) are also still readable from a bot's shell; that needs a
second user for engines, a separate change.

## Sign in with your email

A pairing code is fine for the owner's own devices. For a workspace other
people use every day, let them sign in with an emailed code instead: set an
allow-list and a mail server (below), and `/pair` on your server offers
"Sign in with your email" first.

```sh
SEIRA_SIGNIN_EMAILS="her@yourcompany.com, @yourcompany.com"   # full access
SEIRA_SIGNIN_MEMBER_EMAILS="freelancer@example.com"          # chat and approvals only
```

Signed in as an admin? Settings → People, under **Who can sign in with an
email** edits the same list in the browser, no command line needed. With the
npm package, the same thing from the command line, with the server running
or not, no restart needed:

```sh
npx @seira-bot/seira access add her@yourcompany.com
npx @seira-bot/seira access add freelancer@example.com --chat-only
npx @seira-bot/seira access list
```

An entry is an address or `@domain` (everyone at that domain). Admins get
the same access as a pairing code from `seira serve`; users get the
chat-only scope, the same as `seira pair --phone`. The same lists live
in `config.json` under `signIn.admins` and `signIn.members` and can be changed
through the settings API without a restart. An environment variable that
names someone wins over its list, which is how a container or a service unit
is bootstrapped; while it does, Settings refuses to change that list and says
which variable to change instead. One that is empty, as `.env.example` and the
Compose files leave them, leaves the list to Settings.

Emailed sign-in needs a mail server, so that your server can send the code.
Give the server an SMTP address:

```sh
SEIRA_SIGNIN_SMTP_URL="smtps://signin%40yourcompany.com:PASSWORD@smtp.yourcompany.com:465"
SEIRA_SIGNIN_SMTP_FROM="Seira <signin@yourcompany.com>"   # else the user name, if it is an address
```

`smtps://` uses TLS from the start (port 465); `smtp://` upgrades with
STARTTLS (port 587) and refuses a server that cannot, unless the mail server
is on this machine (`smtp://localhost:25`). Write the user name and password
URL-encoded (`@` is `%40`). Your server makes each code itself: 8 digits,
single use, ten minutes and five tries, kept only as a hash in memory (a
restart ends the open ones), and at most one every 30 seconds per address.
A code works only in the browser or the phone app that asked for it.
Who is welcome is decided only by your allow-list. Wrong codes count against
a lockout of their own: ten in a minute from one address pause sign-in there
for a minute. Sessions from a sign-in show the email in `seira devices` and
can be revoked the same way. Keep the URL in the service's environment file,
never on a command line.

With no mail server of your own and no account service, an admin can turn on
**Send sign-in codes by email through Seira** in Settings → People. The switch
is not offered on a server that has either one. It is off until then. Your server
still makes each code, checks it, and applies the same limits. It sends only the
address and the code to Seira's mail service, which sees both and keeps
neither. Each email carries a link that stops codes from your server to that
address. When Seira's mail service cannot deliver a code, the sign-in page still
says the code was sent, and the server log records the failure. If you set
`SEIRA_SIGNIN_SMTP_URL`, your own mail server always sends the codes and the
switch is not shown.

### Passkeys

A passkey lets a person sign in each day with a fingerprint, a face or the
device PIN, and no emailed code. It needs no mail server once it exists.

- Passkeys work only at your server's https address, and that address must
  use a domain name. An IP address does not work.
- A person adds one in **Settings → You and your bots → About you**, within a
  few minutes after signing in by email. After that time, they sign in with
  email again to add one.
- Each person can keep up to 10 passkeys. They can remove any of them in the
  same place. Removing a passkey ends the sessions it opened. Phones and
  computers that someone paired from those sessions stay paired. Remove them in
  the devices list.
- A passkey stops working after about six months without an email sign-in by
  its owner. The owner signs in with email once to use it again.
- When email sign-in for an address later gives another account, the old
  passkeys of that address stop working. The person adds a new one.
- A Seira backup does not hold passkeys or the record of who was removed, and a
  restore keeps the ones that are on the server. After a move to another
  server, each person signs in by email once and adds a passkey again. An
  `@domain` entry there lets in an address that you removed on the old server.
- Going back after an update puts these files back as they were. If you removed
  a passkey or a person after the update, remove them again.
- Removing a person from the sign-in lists deletes their passkeys and ends
  their sessions.

### Inviting people

**Settings → People** lists who may sign in, their role, what they can reach,
when they were last seen, and what each person spent this month. Roles change
with one click. Removing someone stops new sign-ins.

To invite a person, choose **Invite**. The dialog asks for an address (or
`@company.com` for everyone there), a role (**User** or **Admin**) and the
access. When you save, the dialog shows a link like
`https://your.host/pair?email=name%40company.com`. The link opens the sign-in
page with the address filled in. The one-time code still goes to that address.

Access has three choices:

- **Whole team**: the person can use every bot that is shared with the team.
- **Chosen departments**: the person sees only the bots, rooms, workflows and
  conversations of the departments you tick. General is one of them.
- **Chosen bots**: the person sees only the bots you tick.

Each chosen department or bot has a level. **Can chat** lets the person chat
with the bot. **Can view** lets the person read the bot and its conversations,
but not send a message. Admins always see the whole team, so the dialog hides
the choice for an admin.

You can also start from the sidebar. Open the menu of a department and choose
**Invite to this department**, or open the menu of a bot and choose **Invite to
this bot**. The dialog opens with that department or bot already ticked. These
two entries show only to an admin on a server that signs people in by email.

Inviting also works in the desktop app, after you add the server with **Connect
to a server**. On the desktop app's own computer, turn on **Share this computer**
first (below). To work with a larger group, start a Team on Seira Cloud, or run
Seira on a server of your own and invite them there.

### Share this computer

In the desktop app, Settings → People has a **Share this computer** card. It is
off by default and nothing changes until you turn it on.

1. Choose **Turn on**. The first time, sign in with your Seira account: enter your
   email and the 8-digit code we send.
2. Seira gives this computer a public https address. The card shows it.
3. Choose **Invite**. Each invite link uses that address. People sign in with a
   code that Seira sends to their email, with no mail setup on your side.
4. Choose **Turn off** to stop the address and sign everyone out. The list of
   people stays.

Access stops while this computer sleeps or the app is closed. Phone access uses
the same connection, so turn it off before you turn on sharing. The Free plan
allows 5 people. A Premium key removes the limit.

You can also ask a bot in your own chat, for example "invite name@example.com
to Sales, can chat". The bot posts a card that names the person, the role and the
access. Nothing changes until you tap **Apply**, in the desktop app or on a phone
paired with full access. A bot of a person who is not an admin cannot invite.

To change what a person can reach, choose **Change access** on their row.
If you invite a person by address to a bot that is shared with only some people,
Seira adds the person to those people, after you confirm.
When you remove that bot from their access, or remove the person, Seira removes
them from those people again.
An `@company.com` entry cannot get such a bot, so invite each person by address.

A person with chosen departments or bots cannot see team files, restore a
workspace backup, or approve a change to a bot's setup. An admin approves it. Bots in a department that is named in any user's list can reach only
bots in their own department. A bot in a chosen department can still read files
outside its folders unless the department uses **Only chosen folders**. If the
saved choices cannot be read, users see nothing until it is fixed. A Team on
Seira Cloud keeps the same choices on its own server; see
[Team Clouds](team-cloud.md#limiting-a-member-to-departments-and-bots).

On a hosted workspace whose members your organization's Admin manages
(`SEIRA_ADMIN_MEMBERSHIP=portal`), this list decides nothing, so Settings →
People shows, read-only, who has signed in and what they spent, with a
**Manage people in Admin** link to that workspace in Admin → People. Remote
access there lists signed-in devices and offers no pairing codes, since a
hosted workspace refuses them.

### How many people can sign in

A self-hosted server is free for up to 5 people who sign in with an email.
Settings → People shows the count next to **Invite**, for example "3 of 5
people". At 5, **Invite** stops and links to Premium.

To let more people sign in, get a Premium key at
<https://cloud.seira.bot/premium> and paste it into **Premium key** in
Settings → People. Settings keeps it in the data folder (`team-key`, readable
only by the server's user). You can also set it where the server starts. It
then wins over the key in Settings, and Settings shows it read-only:

```sh
SEIRA_TEAM_KEY="seira-team.…"
```

- Every feature is the same on every plan. Premium changes only how many
  people can sign in.
- The server checks the key on this machine. It sends no request to check it.
  The key is not tied to one server.
- A person counts once, on any number of devices. A device paired with a code
  and an access token from `seira token create` do not count.
- A person who signs in through an `@domain` entry counts from their first
  sign-in. To free that place, remove them on their row in Settings → People.
  The `@domain` entry then no longer lets that address in. To let the person in
  again, add their address itself in Settings or with `seira access add`.
  If the server cannot save this removal, it says so and removes nobody. If it
  cannot read `sign-in-removed.json` in the data folder, an `@domain` entry
  alone lets nobody in until you fix or delete that file.
  If the server stops while it removes a person, the next start finishes the
  removal: the person loses the place and the open sessions.
- An address that only `SEIRA_SIGNIN_EMAILS`, `SEIRA_SIGNIN_MEMBER_EMAILS`, a
  hand edit of `config.json` or `seira fleet users add` lists also counts from
  its first sign-in. An address that Settings or `seira access add` adds counts
  at once.
- An address taken off the list in any way loses its place. If a list names it
  again, it counts from its next sign-in, while there is a free place.
- Settings and `seira access add` refuse an address that would go past the
  limit. A new person who would go past it when they sign in sees
  "This installation is full. Ask your admin to make room for you."
- The limit never takes access away. A server that already has more than 5
  people when it updates keeps all of them. When a key ends, people stay
  unlimited for 7 more days; after that, the limit applies to new people only.
- A Team Cloud, My Cloud, and a hosted workspace whose members your
  organization's Admin manages have no such limit.

### What a user's conversation can run

On a self-hosted server whose sign-in list names users, a conversation a user
(anyone without the admin role) opened, or wrote in, runs without a shell:

- the bot works on **Ask**: it asks before each tool, and its tools are the
  read, search, edit and web-search ones of the engine, never a command line;
- none of this server's own Claude Code or Codex setup (its MCP servers,
  plugins, hooks and settings) loads for the turn;
- the bot keeps its own instructions, memory and departments, and only an admin
  or a trusted user changes a bot's name, title, description, instructions and
  skills or a room's bulletin;
- the bot works without its skills: its own, those of the library, also when an
  admin assigned them, the built-in ones and those installed on this server. A
  `/` command for one stays plain text. The playbooks it got with a preset stay
  out too;
- a user uses the apps of a chat only in such a conversation;
- work such a conversation hands to another bot runs the same way.

This holds from the user's first line, also in a conversation an admin opened,
and when they edit an admin's message there. A routine or workflow a user
wrote, or changed what it does, runs the same way, whoever starts it, until an
admin or a trusted user (below) changes its instructions or steps: they then
take over all of it, with what runs those steps, so read it first. A save of
theirs that leaves the words as they were does not count: switching it, moving
its time, renaming it, moving a box, or turning it into steps. A run that
already waits or works never loses its limit. Before you mark a user as
trusted, read the automations they and other users changed. When a user wrote
an automation, only that user and admins can answer the cards of its runs. An
automation a user made in an earlier version has no writer on record: review
those once, and have the user change the instructions or make it again.

A line a user sends while the bot works on something that isn't confined waits
for its own turn. Only Claude Code, Codex and the API models can run without a
shell. pi leaves the skills installed on this server out, but keeps its own
shell, so it can run commands on the server for the user. A bot on another
engine still answers a user: Muse Code and every engine over ACP, such as
Grok (the CLI, not the API model), Gemini or OpenCode. Such an engine keeps its
own shell too, and it can't leave out the skills installed on this server, so a
user's chat can still show them. Seira's own skills for the bot stay out there
as well. Settings → People names to admins the bots that keep a shell; move
them to one of the first engines, or invite only people you trust with them. To
give a person a shell and the skills again, make them an admin, or, to keep them
a user, choose **Always allow** beside them in Settings → People (below). A
server one person uses, the desktop app (see "Share this computer") and Seira
Cloud keep their own rules.

The shell and the asking go by the role: they also hold for a phone you paired
for chat only (`seira pair --phone`) and for a device you removed since. The
skills go by who is known to be a user: anyone who has signed in to this server
with an email address and no admin role, also after they left
(`server-users.json` in the data folder keeps them, without the address). A
device paired with a code has no address, so Seira can't tell your own phone
from the phone of somebody you gave a code to. It takes both for yours: the bot
keeps its skills there. So invite people by email, and keep codes for your own
devices.

#### Always allow a trusted user

A user you trust as much as an admin does not have to work in Ask. In
Settings → People, choose **Always allow** beside them and confirm. Their
conversations then run at each bot's own level, as an admin's do, Full
access and the shell included. They stay a user everywhere else: they still
can't change settings, people or keys, and a department limit still holds.
**Ask first again** takes it back at once, for their next turn.

- Only an address on the users list can be trusted, never a whole `@domain`.
  A person taken off the list loses the trust, and comes back untrusted if
  you add them again.
- A conversation another, untrusted user opened or wrote in still runs in
  Ask, also when a trusted user writes there.
- The list lives in `config.json` under `signIn.trusted`. An address there
  that is not also on the users list is ignored, and the server drops it when
  it starts. So an address you take out of `SEIRA_SIGNIN_MEMBER_EMAILS` and put
  back later comes back untrusted too.

#### Which bot gets a user's todo

Users choose the bot for their own todos. The bot that hands out open todos
works at its own level, so it doesn't read a todo that a user wrote or changed.
In the conversation where it hands them out it also reads none of its other
conversations and automations, which are named after their todos.

- The form for a new todo asks for a bot, and so does `/todo` in a room. The API
  answers a user's todo without a bot with `SEI-CHAT-139`.
- A user's todo that has no bot waits on the Board with **Pick a bot for this
  todo**. The user or an admin picks one.

A phone you paired for chat only, or another device without admin rights, counts
as a user here. Open todos of admins and of users you trust are handed out as
usual.

#### Todos that several people change

A todo that runs once works as a conversation of whoever wrote it, so a user's
todo has the limits of that user's conversation. The same limits hold once a
user has changed someone else's todo:

- What counts is the title, the note, and a move to a bot with a higher approval
  level. A new time, place or status does not.
- The limits stay when an admin or a trusted user changes the todo after that.
  They end when it is back as its maker left it, for example with **Undo**. An
  admin who wants the bot's own level adds a todo of their own.
- A trusted user counts as an admin for as long as you trust them.

The todo's activity on the Board lists what each user changed. Only its maker, an
admin or a trusted user can change what a repeating todo does.

### Who may answer a card

Approval cards are the provider's own (see the approval modes); Seira
adds none. On a workspace several people share — portal membership, or an
email sign-in list that names users — it narrows only whose answer counts,
and only when the card can be traced to a person:

- a card for a request a user sent, or in a thread a user opened, is
  theirs to answer (admins and the owner may answer any card);
- a thread a bot opened while working on someone's request (a job it handed
  a teammate with `coordinate_bots`) is traced back to that person, so the cards of work done
  for them are theirs too;
- a card that names nobody — sent by the owner on this machine, by a
  routine or webhook, from Slack (until Slack passes the asker through), or
  in a thread from before this existed — may be answered by any user, as
  before;
- a session-less local caller under `service` trust may only decline.

On a workspace with one person, anyone who can chat may answer, as before.
Each answered card records who answered it (`card.answeredBy`), and so does
its row in the decision log. Who a thread was opened for is kept in a
server-private file (`<data dir>/thread-starters.json`), never sent to clients.

### Who can see a bot

On a workspace several people share, an admin can limit who sees a bot:
**Bot settings → Who can see it** (in the browser, for admins), or when
creating it — **New bot** offers the same choice, and `POST /api/bots` and
`POST /api/teams/import?visibility=…` take it — so a bot for a sensitive job
is never shown to everyone first. Over the API it is `visibility`:

- `"everyone"` — every signed-in person, the default and today's behaviour;
- `"admins"` — admin sessions only;
- `{ "people": ["ada@company.com", "@hr.company.com"] }` — the listed
  addresses and `@domain` entries, plus admins.

It is access control, not an approval step, and it applies at once. For a
user who may not see a bot, the server answers the bot, its threads and
their messages, images, exports, reactions, cards, sends, routines, runs and
attachments exactly as it answers an id that does not exist (404), and leaves
the bot out of the bot list, search results, routines, webhooks, the team map
and the live event stream. Every bot a user is sent, by any route, comes
without its audience list or the ids of teammates they cannot see. When an
admin changes a bot's audience, every user's open app reconnects and
reloads exactly what that person may now see (a user who was away and
resumes from an older point gets the same fresh load); admins' apps are left
alone.

- **Rooms.** A room is one shared transcript, so its bots must be visible
  to the same people: creating a room, adding a bot to one, or scheduling a
  call between bots that other people see differently is refused with a
  plain sentence (for admins too). If an admin later restricts a bot that
  is already in a room, the change is allowed and the room narrows to the
  people who can see all its bots. A room also keeps the narrowest audience
  it has ever had (its floor): taking the restricted bot out, deleting it,
  or widening it again never shows the transcript to more people. A user
  sees a room only if they can see every bot in it and the floor admits
  them. Such a room stays out of the recall, recent-work brief and daily
  memory log of any bot more people can see, and that bot cannot write
  notes from it into its memory — so a bot everyone sees cannot repeat, in
  a chat with anyone, what a restricted bot said there. To widen a room, an
  admin says so explicitly: **Bot settings → Who can see it** lists the
  rooms visible to fewer people than the bot, each with **Show … to everyone
  its bots allow** (`PATCH /api/groups/:id` with `{"resetAudience": true}`),
  which resets the floor to what the room's current bots allow and is
  recorded in the admin activity log.
- **Departments.** A department (sidebar section) is listed to a user only when it
  holds a bot or room they can see.
- **Bots working together.** A bot reaches any teammate, in any department
  (`coordinate_bots`, its roster and `list_bots`, @mentions, a Chief's team),
  but only when exactly the same people can see both: otherwise one bot's
  thread could carry the other's answers to people who cannot see it. Bots nobody restricted all
  share "everyone", so nothing changes until an admin restricts one. A bot a
  Chief creates (directly, or in a reviewed team setup) gets exactly the
  Chief's audience, and a copy of the Chief's connected apps.
- **Who sees everything.** Admin sessions, the owner on this machine, and a
  session-less local service (the Slack worker under `service` trust) see
  every bot. A pairing-code device with no email sees only bots everyone
  can see. Users never receive a bot's audience list.
- **Files.** An attachment is refused only when everything that uses it —
  a message in a thread, a bot's picture — is hidden from that user. A
  file nothing uses yet (someone's own upload) is served; its name is random.
- **Not covered.** Words already quoted into a conversation a user can
  see (an earlier hand-off, a message copied by hand, or something a bot
  wrote into its own memory files with its file tools while it shared a room
  with a restricted bot) stay there. A bot's
  shell can still read files on the server, as it always could. Slack is
  decided in your organization's Admin: whoever may message a bot's Slack
  app reaches that bot there.

The desktop app has no chat-only user sessions and does not show this setting;
nothing there changes.

On the Workspaces screen, creating a client workspace shows the same kind of
link for that workspace's admin, so a client gets one address, one workspace
and one link.

## Announcements from the project

When someone opens the app, the server downloads the project's public announcements file from GitHub
(`raw.githubusercontent.com`) and the Seira team's announcement list (`cloud.seira.bot`), each at most once an hour, a
plain GET with nothing of yours in it. Its pages may show one of the cards in the corner: product news, a tip, or a
sponsor's offer, each once per person ([docs/announcements.md](announcements.md)). Set `SEIRA_DISABLE_ANNOUNCEMENTS=1`
in the server's environment to never download them and never show those cards.
Set `SEIRA_DISABLE_ANNOUNCEMENT_COUNTS=1` to keep the cards but never send the anonymous count of how many devices saw
or used each card ([what it sends](announcements.md#counting)).

## Attachment storage

Files people attach, and pictures a bot shows inline, live in the
`attachments` folder of the data directory. Nothing there is deleted, since
old messages still point at it, so the server stops taking new files once the
folder holds 512 MB. A team fills that sooner: set
`SEIRA_ATTACHMENTS_MAX_BYTES` in the server's environment and restart, for
example `SEIRA_ATTACHMENTS_MAX_BYTES=4294967296` for 4 GB.

One file can be up to 100 MB, whether a person sends it or a bot attaches it;
that setting does not change it. It matches Cloudflare's upload ceiling, so a
tunnel carries it too. A video or audio file over 25 MB does not play inside
the chat, but it still downloads, and so does a file a bot links to, up to
500 MB.

## Free up space

**Settings → Data → Space used by bots** also shows the space that belongs to no
bot, each with **Free up…** for the owner or an admin:

- **Temporary files** (`tmp/` in the data folder). Seira deletes only what it
  knows to be left over: what a clear took away, uploads to Team files and files
  of a move to My Cloud that nothing wrote to for a day, and what a stopped
  Antigravity left. Anything else stays, and the result says how much.
- **Old update downloads**, only in the desktop app's own window. While an
  update downloads or waits to be installed, nothing is deleted. The next update
  may then download in full.

A program on the machine that counts as the owner (see below) can free up the
temporary files too, never the update downloads.

## Clear chat history

**Clear chat history…** in **Settings → Data → Space used by bots** removes the
conversations of every bot; the same button under **Usage** in a bot's advanced
settings removes that bot's. Choose all conversations, or only those not used
in the last 7, 30 or 90 days. Seira shows how many conversations go and how
much space that frees before you confirm, and what was freed after. It cannot
be undone.

Each conversation goes with its messages, its work folder
(`task-workspaces/<bot>/<conversation>`), tool results, checkpoints, engine
session files, whiteboards, and the attachments only it used. Conversations in
the Trash go too. These stay:

- Bots, with their folders (memory and skills), routines, workflows, keys and
  settings.
- A conversation that is running, waits for a teammate or for your answer, or
  has a message waiting, and one in a channel.
- A folder of your own that a conversation worked in. Only Seira's checkpoints
  of it go, once no other conversation of the bot works there.
- A work folder that another conversation still works in, or that an MCP
  server, a routine, a workflow, a webhook, an app trigger or a planned call
  names; and an attachment or engine session that something else still uses.
- A folder you mounted inside a work folder.

An app that a conversation published stays online, but if its site record was
in the work folder, Seira may no longer list it under its bot. Unpublish it
first if you do not want it.

Only the owner or an admin can clear. On a Team Cloud that covers the
conversations they may delete, never another member's private ones. On a server
with owner trust for local requests (the default of a self-hosted server), a
program on the machine, a bot's included, counts as the owner here as
everywhere else; `SEIRA_LOOPBACK_TRUST=service` turns that off.

A stop or a restart in the middle loses nothing: Seira finishes the removal at
its next start. A file that Seira may not delete, such as one a container wrote
as another user, stays in the work folder while everything else goes (on macOS
and Windows, more of that folder can stay). The result says so and the server's
log names the conversation, so that you can delete the folder yourself.

### Clear everything for one bot

**Clear everything…** under **Usage** in a bot's advanced settings removes the
bot's conversations as above, then its memory and its own skills: `MEMORY.md`,
`memory/` and `skills/` in its folder, the notes it keeps per channel, the
history of its notes, and skill proposals. Type the bot's name to confirm. The
bot stays, with its instructions, routines, workflows, keys, settings and
database. These stay too:

- Any other file in the bot's folder, since an MCP server or a routine may use
  it.
- Skills you brought in for every bot, since they are not the bot's own. A
  skill that was added to this bot goes, also one from an organization's
  library.
- On a Team Cloud, another person's private conversations with the bot and the
  notes from them.

You need the right to delete the bot. Seira refuses while the bot works, and
while a backup or a move runs. If the bot starts to work while its
conversations go, its memory and skills stay and the result says so.

### Clear old conversations automatically

**Clear old conversations automatically** in **Settings → Data → Space used by
bots** is off by default. Choose 30, 90, 180 or 365 days, and Seira removes
every conversation that was not used for that long, for good and by the rules
above. It shows what goes at once before you turn it on. Seira looks 10 minutes
after it starts and then every 6 hours.

Pinned, unread and snoozed conversations stay, and so do those in the Trash,
which keep their own 30 days, and those of a bot that lives somewhere else now.
An old question that you did not answer does not keep a conversation. Reading an
unread conversation counts as use, and so does taking one out of the Trash, the
archive, a snooze or a pin. The time of an imported conversation starts when you
import it. Restoring a backup turns the cleanup off. On a Team Cloud, a conversation that is private to one
person or shared with one person stays. In `config.json` this is
`threads.cleanupDays`.

## Putting a proxy in front

Any reverse proxy works, given three things:

1. **Forward the real `Host`** and set `X-Forwarded-Proto`. Any request that
   carries forwarded headers is treated as remote and needs a session, so a
   proxy that rewrites `Host` to `127.0.0.1`, or forwards a stranger's
   `Host: localhost`, gains nothing. The proxy's scheme decides whether the
   session cookie is `Secure` and is part of the same-origin check.
2. **Set `X-Forwarded-For` yourself** (Caddy and nginx do by default) and
   drop any the client sent: the pairing lockout counts failures per first
   forwarded address.
3. **Do not buffer** the event stream (`flush_interval -1` in Caddy,
   `proxy_buffering off` in nginx); the UI streams events over SSE.

Then start with `serve --public-url https://your.domain` (or set
`SEIRA_PUBLIC_URL=https://your.domain`) so pairing links, and
`SEIRA_WEBHOOK_PUBLIC_URL=https://your.domain` so hook URLs, are printed with
the public address. `serve` checks the address answers as this server and
says so on its Reach line. [`deploy/Caddyfile`](../deploy/Caddyfile)
is the reference implementation.
An `https://` public URL also counts as this server's own origin, so a
forwarder that rewrites `Host` or leaves out `X-Forwarded-Proto` (a dev box's
port URL, for example) does not turn every change into
`forbidden: cross-origin request`.

## Opening a desktop from another device

In a paired admin browser, as in the desktop app, **Take control** turns the
Computer panel's picture into the live desktop for Local VMs and your own VPS,
through the same address as Seira; **Full screen** fills the window with
the same session. Shared, per-bot and pool Local VMs connect through their
managed container's loopback port. VPS desktops connect
through an SSH tunnel opened by the server. Neither needs an additional public
port or viewer origin setting. Keep Local VM VNC ports bound to loopback and
VPS VNC ports private.

Your app reverse proxy must support WebSocket upgrades, preserve `Host`, and
set `X-Forwarded-Proto` to the browser-facing scheme. This also applies when
using Tailscale Serve. Viewer requests require an admin session. Logging out
or revoking that session closes open viewers. Client-only pairing does not
grant desktop control.

An open Local VM viewer keeps that VM's idle timer active. Remote VPS viewers
share a tunnel; it closes 30 seconds after the last viewer leaves, allowing
reconnects during that interval. **Hand control back**, closing the panel or
leaving the page gives the computer back to the bot.

Use **Keyboard** to send text from a phone and **Clipboard** to exchange text
with the desktop; clipboard edits sync automatically. The desktop fits the
window, with fullscreen available when the browser supports it. Hosted Cloud
keeps its provider-issued viewer in its own window or tab.

These controls are in the web app. The native phone apps have their own
computer viewers; use a paired browser for interactive Local VM or VPS access.
For the proxy boundary and offline regression checks, see the
[viewer verification recipe](verification/desktop-viewer.md).

## Using it from your phone

Signed in on a hosted server as an admin (with a pairing code or your
email)? Settings → Phone & devices → **Pair a phone or another computer**
creates a one-time code with a QR right in the browser, and lists every
paired device with a sign-out button. Nobody needs the command line.

The iOS app pairs with a server the same way a laptop does: scan the QR
code that `seira serve` (or `seira pair`) prints, paste the
whole `https://host/pair#code=…` link into the address field on the pairing
screen, or type the address and then the code. The phone gets a session of
its own, listed and revocable with `seira devices`. What it may do is
the code's scope: a code from `seira pair` carries `admin` and the app
shows everything; a code from `seira pair --phone` (also what the
guided phone setup mints) can chat, approve and read, and the app hides
creating bots and sections, changing models, generating avatars, connecting
apps and cloud desktops — those stay with the owner. A server reinstalled at
the same address has a new identity; the app then asks to pair again rather
than present the old session to it.

Both native apps pair this way. `seira pair --phone android` prints the
app-scheme QR that Android's scanner needs, and the iOS app accepts either
that QR or the web link, for example `docker compose exec seira seira
pair --phone android --public-url https://your-domain`. `pair` never asks
questions, so it works the same from a script. Nothing extra to install, and
the phone becomes a session like any other.

Older way, still supported, and only useful on a LAN or a tailnet: run the
companion sidecar next to the harness and pair by its own QR. It advertises
on your private networks (Tailscale-aware) and issues its own per-device
credentials, which are **not** `seira devices` and are revoked from
its own page at the `127.0.0.1:8811/#token=…` link it prints. It also serves phones over cleartext HTTP
on port 8810, so do not expose it from a public server. It ships only in a
git checkout: neither the npm package nor the Docker image contains it.

```sh
node --experimental-strip-types companion/src/index.ts
```

## Usage and costs

Every settled turn is appended to `<data dir>/usage/YYYY-MM.jsonl`: which
bot, which model and engine, tokens in and out, the cost the engine reported
(real on a metered key, an equivalent on a subscription, absent when the
engine reports none), and who asked: the email a person signed in with, the
device label otherwise, a routine, another bot, or this computer. No message
text is stored. **Settings → Spending** shows a period grouped by bot,
model, person, day or engine, and **Export CSV** downloads one line per turn.
Owners can read the same over the API:

```sh
curl -H "Authorization: Bearer $TOKEN" \
  "https://seira.example.com/api/usage?from=2026-09-01&to=2026-09-30&groupBy=user"
curl -H "Authorization: Bearer $TOKEN" -o usage.csv \
  "https://seira.example.com/api/usage.csv?from=2026-09-01&to=2026-09-30"
```

Dates are inclusive, UTC, at most a year apart; without them you get the
current month to date.

**Details** also shows the owner how often their own messages sound annoyed,
per bot and per model. Fixed lists of English and Indonesian words count the
signs, on your server and without AI. Until you check them, take the numbers
as an estimate: a complaint about something else counts too, and annoyance without
such a word is missed. Only what the owner types in the app or a browser, in a
chat with one bot, counts, for the turn before it if that started in the last
31 days. Messages from a phone app, the CLI, an MCP client or a button do not
count, nor does a quote, a file's name or a paste that the app attaches.
`<data dir>/usage/annoyance/YYYY-MM.jsonl`
keeps the time, the ids of the chat and the send, and the number of signs of
each kind, never the text. Other admins and members are not counted and can't read it
(`GET /api/usage/annoyance`). A server without one single owner, such as one with
two admins, records nothing. Recording can't be turned off. To delete what was
recorded, delete that folder; also do so before the server gets another owner,
who would see the numbers and could send your messages for the check below.

**Check…** under these numbers settles the estimates with the
[decision model](decision-model.md), when the owner has a key of their own for
one. It never runs by itself. It first shows how many messages it would send, to which provider, and
the estimated cost, and sends nothing before the owner confirms. Then the
provider gets each message's typed words alone (at most 1,500 characters,
without code, links, quoted lines and what the app attaches, and with
recognized secrets masked; a short paste stays in the message) and answers how annoyed it sounds and whether the
bot is the reason. One check takes the newest 500 messages at most. A message
that was deleted, or typed before this check existed, stays an estimate.
`verdicts.jsonl` in the same folder keeps the ids, the answer and a keyed hash
of the words, so the same words are not sent twice; `hash.key` beside it is
that key. Cloud's included decisions do not take these messages.

### Usage caps

By default nothing limits what the bots use. The owner can cap a day's and a
month's usage, for the whole server and for each bot, in estimated dollars
and in tokens, under **Settings → Spending**, **Usage caps**, in `config.json`, or
for the server's own caps in the environment
(`SEIRA_USAGE_CAP_DAILY_USD`, `SEIRA_USAGE_CAP_MONTHLY_USD`,
`SEIRA_USAGE_CAP_DAILY_TOKENS`, `SEIRA_USAGE_CAP_MONTHLY_TOKENS`,
`SEIRA_USAGE_CAP_STOPS`). A reached cap stops new unattended work (routines,
webhooks, app events, Bot API calls, hand-offs nobody is waiting on) until
the day or month rolls over, and cuts nothing off mid-turn.
[Usage caps](usage-caps.md) has every setting and what a person sees.

### When an engine runs out

When a turn ends on a usage limit (a subscription's 5-hour or weekly limit,
one model's own weekly window, a model's extra usage credits), the bot carries
on by itself with a backup the person chose until that limit resets, and the
person hears it once for that stretch of the limit, as a notification: "Codex
reached its limit until 14:00, so Kai is using Claude meanwhile." With no
chosen backup that can carry on, the bot waits for the reset and the
notification says so ("…no backup you chose can take over"); no other AI is
picked for it. Nobody is asked.

- **Which AI.** For one model's own limit, the same AI's default model first;
  then the backups chosen for the bot or in Automatic recovery, in that order.
  Only an AI that can run a turn now (installed, signed in,
  allowed by your organisation, not limited itself) with the tools and the
  working folder the current one has, and one the conversation's approval level
  can move to without asking (Edit files freely stays on an AI that has it).
  Never another sign-in to the same subscription, which would rotate accounts
  around the provider's limit, unless you turned that on (see "Rotate accounts"
  below); a pay-per-use API key on the same AI is fine.
- **What moves.** The person's message that met the limit is sent again on that
  AI, in that conversation alone; the bot's own model and its other
  conversations stay where they are. While the limit lasts, every new turn and
  conversation of every bot that uses the limited AI (a person's, a routine's,
  a webhook's) goes straight to that AI without asking the limited one first,
  and a routine run the limit stopped starts again on it.
- **How long.** The limited AI is held until the reset it named, or for an hour
  when it named none or named one already past; the next turn after that hour
  checks it again. One model's own limit holds that model alone, and for at
  most six hours before it is tried again. The holds are saved
  (`limit-holds.json`, `limit-takeover-holds.json`), so a restart, an update or
  a sleep the Cloud was stopped for keeps them. A conversation that moved goes
  back once its AI's limit has reset, with one line saying so.

With no AI to carry on, a person's conversation continues by itself: the server
makes the same one-time automation as the chat's **Continue at … when your limit
resets**, due a minute after the reset (or timed later, when the AI named no
reset). It costs no tokens while it waits. It is only for a limit on the whole
AI, in a person's own chat with a bot: not for routine runs, hand-offs, the bot
API, a turn the person stopped, or a shared Cloud conversation. A message from
the person or **Don't continue** removes it. Conversations that wait for the
same AI start a minute apart, the most recently active first. After three in a
row that met the limit again (counted in `limit-continuations.json`, so a
restart keeps the count) the person decides. **Settings → AI → When a limit is
reached** turns it off (`continueAfterLimit.enabled` in `config.json`), which
also removes the ones that wait.

OpenAI saves usage-limit resets for some ChatGPT accounts. With codex-cli
0.143.0 or newer, the usage card of a bot on Codex says how many are saved and
when the first one runs out. Seira asks the account's own Codex
(`account/rateLimits/read` on a short `codex app-server`), at most every five
minutes while something shows the limits, and at once for **Check again**. When
Codex does not answer, the card says nothing about resets; it never says none.
The owner or an admin can use one from that card or below the stopped message.
Bots use one by themselves only with **Settings → AI → When a limit is reached →
Bots may use a saved reset** on (`savedCodexResets` in `config.json`:
`{"enabled": true, "keep": 1}`; off by default). It applies to a person's own
chat message, not to routine runs, webhooks or hand-offs, and only when no
backup carries on, the reset is more than an hour away at a known time, and
more are saved than `keep`. Where other people sign in, only a message from the
owner or an admin counts, in a conversation nobody else wrote in; a trusted
user's does not. `SEIRA_QUOTA_SWITCH=0` stops it too.

The setting does not stop a bot that can run any command on the server's own
computer. When the server also lets that computer in without a sign-in, as a
headless server does by default (`SEIRA_LOOPBACK_TRUST=service` turns that off),
such a bot can use a reset, or change this setting, through Seira's API. With
Codex signed in there it can also ask Codex itself. Keep those bots on **Ask**.

Each use (`account/rateLimitResetCredit/consume`) is written to
`codex-reset-uses.json` in the data directory (0600) before Codex is asked. When
the answer is lost, only that same request is repeated. Do not delete the file:
it stops a second reset from being used for the first. If it can't be read, no
reset is used until you repair or remove it. Uses are in **Settings → Data →
Activity** as `engine.use-saved-reset`. `limit-stopped.json` lists the
conversations that carry on after a reset.

Anthropic gives other apps no way to read or use a Claude reset, so a limited
Claude shows **Check for a reset on claude.ai**, which opens
`https://claude.ai/settings/usage`.

An engine that posts the provider's raw error as its whole reply instead of
failing the turn (omp's ACP mode sends `429 {"type":"error",…} retry-after-ms=…`
that way) has that turn count as failed, not as a reply, and the person reads
it in plain words. It is a usage limit when its words say so, or when it is a
429 whose wait runs past two minutes, and is then held until that wait ends;
a shorter wait is a rate limit to try again after. A reply that only quotes
such an error among other words stays a reply.

This is on by default. Start the server with `SEIRA_QUOTA_SWITCH=0` to switch it
off: then only the backups Automatic recovery names take over, and the
notification says the bot waits, and no conversation continues by itself after
the reset. Any other value, or none, leaves it on. It has no setting in
`config.json` yet.

### Rotate accounts (Experimental)

**This can break the provider's terms. The provider can limit or close your
accounts.** Seira cannot prevent that or get an account back. For Claude, all
accounts that take turns can be affected, and Anthropic can act without notice.
Read the terms of your provider before you turn this on.

Settings → AI → Rotate accounts at the usage limit (Advanced) is off by default.
Turning it on shows this warning, and it stays off until you agree. On, a
conversation whose account reached its usage limit moves to another signed-in
subscription account of the same service, on the same model when that account has
it, and only then to your backups. It goes back once the first account's limit
has reset. A sign-out, an outage and the AI pool do not rotate accounts.

Only accounts on a plan of your own take turns. A custom endpoint, a pay-per-use
API key and an AI that belongs to your company never do, in either direction.

In `config.json` it is `accountRotation`: `{ "enabled": true, "accepted": 1 }`.
`accepted` is the version of the warning you agreed to; without it, nothing
rotates. When a new version of Seira changes the warning, rotation stays off
until you agree again. Bots cannot turn it on.

### When an engine is signed out

When a turn stops because its AI is signed out (its sign-in expired or was
revoked), the person hears it once, in that conversation and as a
notification: "Claude is signed out on the Cloud. Sign in again in Settings →
AI to keep using it.", with a Sign in button that opens those settings. Each
later refused turn still shows that it failed, with no second notice; its
Chief gets one incident, not one a turn. An account out of credit, which some
engines stop the same way, is no sign-out.

The backups a turn its AI never started would get carry on meanwhile (the
bot's own backup AIs, or else the app-wide backups while Automatic recovery is
on), by the same rules as a usage limit (another sign-in to the same AI is fine
here, since nothing is rotated around a limit): the person's message is sent
again there, every new turn and conversation starts there, and a conversation
that moved goes back once the AI is signed in again in the app, or a turn on it
works. No AI is picked for a sign-out by itself, so with no such backup nothing
moves. A new turn tries the signed-out AI again an hour after its last refusal,
unless its status still says signed out.

### When an engine's service has problems

When a turn stops because its AI's provider is overloaded (HTTP 529), failing
(HTTP 5xx) or drops the connection, and the engine's own retries did not help,
the person's message is sent again on a backup, by the same rules as a usage
limit: the bot's own backup AIs, then the AI pool, then the app-wide backups
while Automatic recovery is on. The conversation says so in one line, and
nothing is sent as a notification.

- **Only before anything ran.** Once the turn wrote part of an answer or called
  a tool, nothing is sent again and the turn fails as before.
- **Not when this computer is offline.** An address that does not resolve, a
  bare "fetch failed", a time-out or a short rate limit moves nothing.
- **How long.** New turns of every bot on that AI start on a backup for 5
  minutes. If the AI fails again after that, the wait doubles, up to an hour; a
  turn on it that works ends the wait. A conversation that moved goes back at
  its first turn after the wait. The wait is not saved: a restart tries the AI
  again at once.

A backup with no effort level of its own runs at the level the conversation
had, when that AI offers it, here and for a usage limit or a sign-out.

`SEIRA_QUOTA_SWITCH=0` switches this off too.

### Which engine a new bot uses

A saved default model (Settings, `seira setup`, or the New Bot
defaults) always wins. Without one, new bots get the first engine that can
run, in this order: a Claude account, a ChatGPT plan, Gemini, Grok, then the
rest in the order of `instances`; OpenCode running only Zen's free no-login
models comes last.

The server picks at once at start, then sends the person's own engines one
tiny test message each in the background ("Reply with the single word OK",
90 seconds at most), best first, stopping at the first that answers. One
miss alone doesn't move the default: that engine is tried again two minutes
later. Two misses in a row move the default to the best engine that
answered; the engine is tried again ten minutes later, then once an hour.
An engine that already answered (for example one the welcome checked) can
take the default after a single miss. An organization's models and the
trial credit are never tested this way. Results are kept for a day per
engine and sign-in in `<data dir>/providers/ai-checks.json`, so a restart
doesn't send them again. On a later start, where the engines are read one at
a time, nothing is tested or moved until that read ends: never on the status
the last run recorded.

The first bot the app made follows the default until someone writes to it
or picks a model for it or one of its conversations: it moves only after a
test result, only to an engine that answered, and only away from one whose
latest test missed or that is signed out or turned off, or up to a better
one. A status read that timed out moves nothing. No other bot ever moves. To stop the
background test messages, start the server with `SEIRA_AI_CHECKS=0`.

### The decision log

Every approval decision — a rule that let a tool call through, a card that
was shown, and a person's answer, with who gave it (the session's email or
device label, `loopback` for the owner, `worker` for a session-less local
service) — is appended to `<data dir>/decisions/YYYY-MM.ndjson` (0600,
credentials redacted). Month files are kept for at least 180 days; set
`decisions.retentionDays` in `config.json` (or through `PUT /api/config`),
or `SEIRA_DECISION_RETENTION_DAYS`, to keep them longer or shorter (1–3650
days; the environment wins). A month is deleted only once all of it is older
than the window. An older server's `decisions.ndjson` and `.1` are still read
and age out the same way. Admins can read it back:

```sh
curl -H "Authorization: Bearer $TOKEN" "https://seira.example.com/api/decisions?limit=200"
curl -H "Authorization: Bearer $TOKEN" -o decisions.csv \
  "https://seira.example.com/api/decisions.csv?from=2026-09-01&to=2026-09-30"
```

The CSV has one line per decision (time, decision, source, bot, tool,
summary, rule, unattended, answered by, thread, request); cells that would
start a spreadsheet formula are prefixed with `'`.

### The safety floor

Full access answers every permission request for a bot, and a saved command
answers one. The safety floor is a short never-list that neither can answer:
a recursive delete of the filesystem root, of the home directory or of a
top-level system directory (`rm -rf /`, `rm -rf ~`, `rm -rf /etc`);
formatting or overwriting a disk (`mkfs` on a device, `diskutil eraseDisk`,
`dd of=/dev/sda`, a redirection into a disk device); and a fork bomb. Making
a filesystem in an image file or on a loop device is not on it.

It is off unless you switch it on: set `safetyFloor.enabled` to `true` in
`config.json` (or through `PUT /api/config`), or start the server with
`SEIRA_SAFETY_FLOOR=1`, which turns it on whatever the file says.
`GET /api/config` reports whether it is in force as `safetyFloor.enabled`.

**It is not applied on a Windows server yet.** There the setting is accepted
and does nothing: no command is checked, denied or held, and every approval
behaves as it does with the setting off. The server says so once at startup
(`[safety-floor] … not applied on a Windows server yet`), and
`GET /api/config` reports `safetyFloor.enabled: false`. Telling cmd,
PowerShell and Git Bash apart needs to know which shell a request is for,
which the server does not know yet.

With it on, on macOS or Linux, a command on the list that a grant was about
to allow is denied instead. The bot is told why, the conversation shows
`Blocked by the safety floor: …`, and the decision log gets an `auto-denied`
row with source `safety-floor`. A card you answer yourself is not overridden:
at "Ask every time" the request still reaches you, and your Allow stands.

A command the floor cannot read is not approved automatically either: one
with a quote or heredoc that never closes, or longer than 32 KB. The request
comes to you as a card instead, and the server log says so once, without the
command. An API-key bot at Full access has no card to show, so there the call
is refused.

It reads a command as a POSIX shell line. cmd commands (`rd /s /q`,
`format C:`) are not evaluated: a Mac or Linux machine does not run them, so
a server there that drives a Windows machine gets no protection for what
runs on it. PowerShell is the exception, because PowerShell 7 runs on macOS
and Linux: what follows `pwsh -c` or `powershell -Command` is read too, both
as a POSIX line and as PowerShell, so `pwsh -c 'rm -rf /'` and
`pwsh -c 'Remove-Item -Recurse -Force $HOME'` are blocked.

It holds wherever the engine asks the server, and only there. API-key models
(the chat runtime) are covered in full, at Full access and under "Always
allow this session". So is any shell request Claude Code, Codex, Muse Code or
an ACP agent sends, whether a saved command, a kept session allow or Full
access would have answered it: the engine's command line travels with the
request, so it is read even when its working directory is not known. An
engine running its own no-ask mode never sends a request, so the floor does
not see the command: at Full access that is Claude Code
(`bypassPermissions`), Codex (approvals off) and the ACP agents started in
their own yolo mode. Treat it as a net under saved commands and API-key bots,
not as a sandbox.

### Admin activity

On a workspace several people share — a hosted workspace, an email sign-in
list that names more than one person or a whole `@domain`, or a device paired
(or a pairing code open) with chat-only access, whether before or after the
change — every admin change is recorded beside the decision
log, in `<data dir>/admin-activity/YYYY-MM.ndjson` (0600), and kept for the
same window (`decisions.retentionDays` / `SEIRA_DECISION_RETENTION_DAYS`; a
quiet server prunes on a timer, and pending rows are written out at
shutdown): settings
(which keys changed), sign-in lists and people, pairing codes and revoked
sessions, webhooks, MCP servers, engines and keys, bots created, deleted or
given different permissions, spend limits and prices, and who can see a bot.
Each row names who acted — the session's email or device label, `This
computer` for the owner, `Command line` for `seira` commands such as
`seira access add` — and the values before and after. Values are
redacted: anything under a key that names a credential, every value in a
headers or environment map, the value after a flag such as `--api-key` or
`-k`, URL parameters such as `?key=`, a token before a URL's host
(`https://TOKEN@host`), and key-like URL path parts (`/s/<key>/sse`) are
written as `[hidden]`, so a key change
shows that the key changed and never the key. Each row covers only what that
request named or saved, so two admins changing things at the same moment are
each credited with their own change. The desktop app, and a server one person
uses, keep no such log.

**Settings → Data → Activity** (admins, in the browser) shows these rows together
with the cards people answered, filtered by who, what, when and
[linked server](linked-servers.md#the-record), and exports them as CSV. The same over the API:

```sh
curl -H "Authorization: Bearer $TOKEN" \
  "https://seira.example.com/api/admin-activity?from=2026-09-01&to=2026-09-30&what=visibility"
curl -H "Authorization: Bearer $TOKEN" -o activity.csv \
  "https://seira.example.com/api/admin-activity.csv?who=ada@company.com"
```

`what` is `all` (admin changes and answered cards, the default), `approvals`,
`decisions` (every decision, automatic ones too), or one of `config`,
`people`, `session`, `webhook`, `mcp`, `engine`, `bot`, `budget`,
`visibility`, `linked-server`; `who` matches part of a name or email; `peer` is
the id of a linked server or A2A agent; without `from` the list
starts 30 days ago. Nothing here is sent to your organization's cloud Admin,
which keeps its own activity log.

## Spend limits and sell prices (enterprise)

With the `budgets` entitlement, **Settings → Spending**, **Monthly spend limit**
caps the workspace: once the month's cost reaches it, no bot starts a turn,
whether a person wrote, a routine fired, a peer asked or a webhook arrived,
until an admin raises it. A warning shows at a configurable percentage, and
admins get one in-app notification the first time each month crosses the
warning and one when it reaches the limit (a new month or a new limit starts
over).

The figure is every cost in the usage ledger. Claude reports its own cost
(real on your keys, an equivalent on personal subscriptions). Codex, the
OpenAI-compatible/OpenRouter engine, Grok, MiniMax and the ACP engines report
tokens but no price, so the server books an **estimate** from a built-in list
of vendor list prices (`server/model-prices.ts`, each entry with its source
and the date it was read) and marks the row `costSource: "estimated"`. A model
that is not in the list is unpriced and not counted; Usage says how many
turns that was. Estimates use each vendor's standard short-context rate, so
long prompts, cache writes and priority tiers cost more than estimated.

With the `billing` entitlement, **Sell prices** takes your own price per
million tokens by model id, `driver/model`, or `default`, and History and the
CSV export gain a **billable** column next to the provider's cost. For an
engine that reports no cost, a price you set for that exact model also
replaces the list price in its estimate; `default` is used only for models
the list does not know. Both are plain settings in `config.json` (`budgets`,
`billing`) and through `PUT /api/config`.

## A bot that also runs outside the server

Some engines have their own long-running front door — a Hermes Agent Telegram
gateway, a Slack bot, an OpenClaw session. That process is the same bot with
the same workspace and memory, but the server did not spawn it, so it holds
none of the turn-scoped capabilities the peer-comms tools need and cannot hand
work to its teammates.

Give it a standing one with `external-runtimes.json` in the data directory,
mapping the bot's id to a secret of at least 32 characters and one existing
thread owned by that bot. Use the bot and task `threadId` from the local
`GET /api/bots` response; selecting a different thread in the sidebar will
not change this binding. This connects peer communications, not the external
engine's filesystem or login configuration.

For a **new** file (add entries to the existing JSON instead if already set up):

```sh
umask 077
BOT_ID=your-bot-id
THREAD_ID=your-existing-thread-id
TOKEN=$(openssl rand -hex 32)
printf '{ "%s": {"token":"%s","threadId":"%s"} }\n' "$BOT_ID" "$TOKEN" "$THREAD_ID" > ~/.seira/external-runtimes.json
chmod 600 ~/.seira/external-runtimes.json
```

Keep the file private (`600` on Unix; restrict its Windows file permissions).
A Unix file other users can access is ignored with a warning. It is read on
demand, so adding, removing or rotating a token needs no restart, including
requests waiting on a body, approval or status poll. Use a different secret
for each bot. Deleting or archiving the bound thread disables its token; it
never silently moves to another conversation. A bare token without `threadId`
is rejected, including on bots that currently have just one thread.

The runtime runs the bundled MCP bridge from the source checkout with the same
bot, thread and token (replace the port with your server's actual address):

```sh
SEIRA_HARNESS_URL=http://127.0.0.1:8799 SEIRA_BOT_ID=$BOT_ID SEIRA_THREAD_ID=$THREAD_ID \
  SEIRA_COMMS_TOKEN=$TOKEN SEIRA_EXTERNAL_RUNTIME=1 \
  node --experimental-strip-types server/drivers/agents-proxy.ts
```

Scope is deliberately narrow: the token is an *agents* capability for that
bot's pinned thread only, and the server accepts just three kinds of route
with it — list peers (`GET /api/internal/agents`), hand work on
(`POST /api/internal/coordinate-bots`) and read how it went
(`GET /api/internal/assignment-status`). Opening threads, creating bots or
rooms, skills, memory and every other internal route answer 403. The bridge
offers the one tool surface every turn gets (docs/runtime-contract.md §9):
`coordinate_bots` (work; a question with `consult: true`; a one-way notice
with `reply: "none"`) and the read-only `assignment_status`. Every call from
the standing capability is its own root on the job
runtime with `reply: poll`: it completes without a turn once the teammates'
work settles, and the runtime reads the results with `assignment_status`,
long-polling `wait_ms` (at most 240 s) on the root's `rootId` or a receipt's
`requestId` from the same long-running process, without inventing a turn end.
A settled hand-off never wakes the bot's own engine on that thread. The
server still enforces peer access and approval settings. A free teammate
starts at once; a busy one is queued on the runtime until a slot frees
(docs/runtime-contract.md §2). Regular in-app turns keep their existing
dispatch timing.

The credentials stay on this server and are excluded from workspace backups;
restoring a backup preserves destination registrations. Never put this token
in chat or source control. Everything else the server offers still needs the
owner's session or a per-turn capability.

Verification: [external runtime fixture](verification/external-runtime.md).

## A bot stuck on a failing command

Every server shows a chat notice when a bot repeats the same tool call 5, 10
and 20 times in one turn. That notice only tells you. The loop guard, which is
off by default, also tells the bot:

- Set `loopGuard.enabled` to `true` in `config.json` (or through
  `PUT /api/config`), or start the server with `SEIRA_LOOP_GUARD=1`. When the
  same whole shell command fails the same way five times in a row
  (`loopGuard.steerAt`, 2-1000), the server puts one short note into the
  running turn saying so. A command that succeeds, or that fails differently,
  ends the count, so a turn that re-runs its tests after each edit or polls a
  build is left alone.
- Stopping the turn is a separate choice. Set `loopGuard.stopAt` (2-1000), or
  `SEIRA_LOOP_GUARD_STOP_AT`, and the turn is stopped at that many identical
  failures in a row, with a line in the chat that names the command and offers
  Retry. Leave it unset and the guard never stops a turn. A wait that fails
  until something is ready (`curl -f` against a server that is still starting)
  counts as a failing command, which is why the stop is not on by default.

A turn nobody is watching (a routine's, a webhook's) has the guard on and is
stopped at 20 identical failures in a row, whatever is set here: see "Keeping
unattended bots from spending on failures".

The note needs an engine that accepts a message in the middle of a turn
(Claude Code, Codex, Pi, Muse Code). ACP agents cannot take one, so they get
only the stop, and only if you set it. The note and the stop do not cover bots
on API models or turns in a room yet.

Bots on API models (xAI, Mistral, Groq, Greenference, ModelGo, Cerebras, Meta, MiniMax or an
OpenAI-compatible endpoint) end a turn as failed when a tool call failed and
the bot then answered. With the loop guard on, set `loopGuard.correctiveRounds`
(0-5, default 0) and such a bot is sent back to re-run the failed call up to
that many times first; the turn counts as done only if the tools it runs after
that succeed. A tool call that was denied is never sent back.

## A turn that goes silent

The server stops a turn that has sent it nothing for 20 minutes
(`SEIRA_TURN_STALL_MS`) and says why in the chat. Engines report a tool only
when it starts and when it ends, so while one of the turn's tools is still
running the turn may stay silent for up to `SEIRA_TOOL_STALL_MS` (default 2
hours). Any event from the turn starts the silence over, and time spent waiting
on a person or a computer never counts. Either way the turn stops with "no
activity for N minutes".

Both take whole milliseconds. `SEIRA_TURN_STALL_MS` is never below 60000 (one
minute) and `SEIRA_TOOL_STALL_MS` never below `SEIRA_TURN_STALL_MS`. A value that
is not a positive finite number (empty, `65m`, `0`, a negative number,
`Infinity`, `1e309`) leaves the default. Set them in the server's environment
and restart it; the restart stops every running turn.

### Room turns

A turn in a room also has a limit of its own, `rooms.turnTimeoutMinutes` in
`config.json` (default 5 minutes, whole minutes from 1 to 1440). It stops a
member's turn that shows no progress for that long, and says why in the room.
It counts silence, not total running time: any event from the turn starts it
over, and time spent waiting on a person or on the computer does not count.
While one of the turn's tools runs, the turn may show nothing for up to 60
minutes (the longest an MCP call can be set to take) or the room's limit if that
is longer. `SEIRA_TURN_STALL_MS` and `SEIRA_TOOL_STALL_MS` do not change it.

One conversation can replace the limit with its own value (the same 1 to 1440
range; `null` returns it to the instance value). Both apply to turns that start
after the change; a turn already running keeps the limit it began with. The
instance value is in Settings, under the room turns card, and can also be
changed through `PUT /api/config` with
`{ "rooms": { "turnTimeoutMinutes": N } }`. A value outside the range, or one
that is not a whole number, is rejected. The behavior is implemented in
`server/room-turn-timeout.ts` and tested in `server/room-turn-timeout.test.ts`.

### MCP calls

One tool call from a bot to an MCP server may run for a limited time,
`mcp.callTimeoutMinutes` in `config.json` (default 10 minutes, whole minutes
from 1 to 60). Raise it for a tool that legitimately runs long, such as a full
test run through a host-shell tool.

```json
{ "mcp": { "callTimeoutMinutes": 10 } }
```

- The section accepts only this key; an unknown key, a fractional or
  non-numeric value, or one outside 1 to 60 is rejected.
- It is the limit of one call, not of a turn. It is separate from the room turn
  limit and from the silence limits above.
- Each turn reads the value when it starts, so a change affects the next turn
  and never moves the deadline of a call already running. No restart is needed.
- It applies to the chat-MCP transport that API-model engines use to call their
  tools (`mountChatTools` in `server/drivers/chat-mcp-tools.ts`).
- A call past the limit fails with `MCP request timed out; execution outcome may
  be uncertain`: the call may still have run, so check its effect before
  repeating it.
- Settings shows it as "MCP call timeout"; `GET /api/config` reports the
  effective value and `PUT /api/config` with `{ "mcp": { "callTimeoutMinutes": N } }`
  changes it. Tests: `server/config.test.ts`, `server/drivers/chat-mcp-tools.test.ts`
  and `src/lib/mcp-call-timeout.test.ts`.

## Keeping unattended bots from spending on failures

Work that nobody is watching (a routine, an event, work one bot hands to
another) backs off when it keeps failing, and has an upper bound when it keeps
going. Nothing here turns a routine off or asks you anything. Each limit that
stops something leaves one line saying so, on the routine's run row or in the
thread. A failure that is this server's own (it could not start another
process, its disk is full, a tool server is down, an AI is signed out) is told
apart from the AI's errors, because starting the same work again cannot fix it.

### Routines and incidents

A routine stays on however often it fails.

A failed run starts once more by itself only when a second start can plausibly
pass: a rate limit, a provider that is overloaded or answered with a temporary
error, an engine that crashed or was stopped for memory (that start waits for
room). A tool server that is down, an AI that is signed out, a full disk or an
engine that could not be started fail the run at once. The second start sends
one short line saying to finish the run when the engine resumes a session that
holds the routine's instructions, or replays a conversation small enough to
still include them. Otherwise, and always on a backup AI, after a usage-limit
wait or for a routine that calls a /command, it sends the instructions again.

Past these limits, something is held back and says so in one line: on the
routine's run row, or in the Chief's "Problems to look at" chat.

| Setting | Default | What it bounds |
| --- | --- | --- |
| `SEIRA_ROUTINE_FAILURES_BEFORE_SPACING` | `3` | The runs of one routine that may fail in a row before its next scheduled runs are spaced out. A run that completes, a change to the routine, turning it on again, or a run that failed only because the bot's AI is signed out, out of credit or at its usage limit ends the streak and the spacing. The skipped runs share one row: "Skipped 12 scheduled runs because its last runs failed, so its next tries are spaced out". From `1`. |
| `SEIRA_ROUTINE_FAILURE_SPACING_MS` | `3600000` (1 hour) | How long after the failure that starts the spacing the next run waits. From `60000`. |
| `SEIRA_ROUTINE_FAILURE_SPACING_MAX_MS` | `14400000` (4 hours) | How long after each later failure the next run waits. Never below `SEIRA_ROUTINE_FAILURE_SPACING_MS`. |
| `SEIRA_CHIEF_INCIDENT_TURNS_PER_HOUR` | `6` | The turns a Chief of Staff is started for problems in an hour, across all the chats it hears about. Past that, the Chief is not started: you are notified of each such problem, and one line in its "Problems to look at" chat counts them, names the first five chats they came from and links the newest. From `1`. |
| `SEIRA_STARTUP_ROUTINE_GAP_MS` | `1800000` (30 minutes) | On a server not started by the desktop app, how soon after the start that last ran them routines set to "Also run when Seira starts" may run again. A start within that time leaves one row per routine: "Not run at 4 starts because Seira started again soon after the start that last ran it". `0` runs them at every start. |
| `SEIRA_ROUTINE_RESTART_STAGGER_MS` | `30000` (30 seconds) | The time between the runs a restart cut off as each starts again, so they do not all start at once. From `0`. |
| `SEIRA_BURST_PART_MAX_RESTARTS` | `2` | The times a burst's part, or its merge, starts again after a restart cut it off. Past that the part fails with "Not started again: Seira restarted while this part ran 3 times.", and the parts are posted as they came instead of merged. From `0`. |

A routine every minute (`* * * * *`) is still accepted and is spaced out the
same way. Identical failures are told to you and to the Chief once: two
failures that differ only in ids, paths, long numbers or times count as the
same, while different exit codes, HTTP statuses or models do not.
A Chief told of a failure that is this server's own is told not to retry it.

Any value that is not a whole number in range leaves the default. Set them in
the server's environment and restart it.

### Hand-offs and unattended turns

A turn with a person waiting in the chat keeps the limits described under
"A turn that goes silent".

A turn nobody is watching is one a routine, a webhook or an app event started,
or work a bot handed on from such a turn. Past any of these it is stopped, and
its thread (and a routine's run row) gets one line saying which:

| Setting | Default | What it bounds |
| --- | --- | --- |
| `SEIRA_UNATTENDED_TURN_MAX_MS` | `14400000` (4 hours) | The time one such turn may work. Time it waits on a person or a computer is not counted. From `60000`. |
| `SEIRA_UNATTENDED_TURN_MAX_REQUESTS` | `400` | The requests one such turn may make to its AI. A usage report that names its call counts that call once however often it repeats; reports without a name count one call per step between tool calls; the tool calls count instead when that is the larger number. |
| `SEIRA_UNATTENDED_TURN_MAX_DENIALS` | `5` | The permission requests of one such turn that may be denied or go unanswered (each unanswered one waits 15 minutes first). One a person denies is not counted. |
| `loopGuard.unattendedStopAt`, or `SEIRA_LOOP_GUARD_UNATTENDED_STOP_AT` | `20` | The times in a row one shell command may fail the same way. For such a turn the loop guard (see "A bot stuck on a failing command") is on whatever `loopGuard.enabled` says, with its note at `loopGuard.steerAt` and its stop here, or at `loopGuard.stopAt` if that is lower. `2`-`1000`. |
| `SEIRA_HANDOFF_MAX_FAILURES` | `5` | For work nobody is waiting on: work one request handed to other bots that may fail in a row, with none completing between. At that many the request is stopped with a line naming the last failure. |
| `SEIRA_HANDOFF_MAX_TURNS` | `300` | For work nobody is waiting on: the turns one request may hand out in all, across every bot it hands work to. Nothing renews it. Past it no more work is handed out, and the bot that asked still gets one turn to wrap up what came back. |

The three `SEIRA_UNATTENDED_TURN_*` settings and
`SEIRA_LOOP_GUARD_UNATTENDED_STOP_AT` also take `off`; `loopGuard.unattended:
false` in `config.json` does the same for the loop guard. Any other value that
is not a whole number in range leaves the default. Set them in the server's
environment and restart it.

For work nobody is waiting on, work that fails no longer renews a request's
hand-off limits (64 hand-offs, 96 turns and 48 wake-ups since any work last
completed): only work that completes does. A request a person made keeps the
earlier behaviour and none of the limits above end it on failures alone: the
bot that asked is resumed after each failure and decides. When handed-off work
failed for a reason in the server's own failure words (not anything the bot
said), the bot that asked is told: for this server (it could not start a
process, its disk is full), that sending it again anywhere fails the same way;
for one teammate's own setup (a tool server down, its AI signed out), which
teammate, and that another teammate may do it.

### Pausing every bot

A paused bot's routines skip quietly and leave a row saying so.

**Pause every bot** (any bot's menu in the sidebar, under More) pauses all of
them at once, the bots made later included. It is the same pause as
**Pause bot** ([Pausing a bot, a department or every bot](pausing-bots.md)): work in
progress stops as Stop does, and until **Resume every bot** each routine or
webhook run that comes due is let go with one line in its run log, "Every bot
is paused, so <bot> takes no new work. Resume every bot from any bot's menu in
the sidebar." A message to a bot is refused with the same line. Resuming leaves
a bot or department that was paused by itself paused.

From a terminal on the server, to stop spending at once (an admin route like
any other: see "Loopback trust: owner or service"):

```sh
curl -X POST http://127.0.0.1:8799/api/paused \
  -H 'content-type: application/json' -d '{"kind":"all","paused":true}'
```

It has no setting: the pause is kept in `paused-bots.json` in the data
directory and lasts across restarts until it is resumed.

## Clone to another server

**Settings → Import & export → Clone to another server** (Advanced) moves a self-hosted server to a new one. It copies
the data, stops the old server and starts the new one in its place. Only one of the two works at a time, so no routine
runs twice. You can undo it.

**What you need**

- A new server on Linux or macOS with Seira, the same version or a newer one, that you signed in to and did not use yet.
  A server with bots, conversations or automations of its own is refused, because a clone replaces what is there.
- A public `https` address for the new server that the old one can reach.
- A [passkey](#passkeys) on the old server, added at least 24 hours before. Sign in to the old server with a browser. The
  desktop app can [set the new server up](#set-the-new-server-up-from-the-desktop-app), but it can't stop the old one,
  and neither can a phone.
- On both servers, an [update helper](#updating) that knows about clones, if the server uses one. Seira names the command
  when it is too old.
- Free disk space: on the old server as much as a full backup needs, up to about twice the data. On the
  new one up to about twice the data, plus the encrypted copy twice, plus 512 MB. It refuses with less, once both servers
  stand still.

**Steps**

1. On the new server, make a pairing code in **Settings → Phone & devices**.
2. On the old server, open **Clone to another server**, then enter the address and the code. Nothing stops yet. The new
   server waits for up to 12 hours, and you can cancel.
3. Select **Stop and copy** and use your passkey. Both servers now stand still while the copy is made, sent and put in
   place. The page shows each step. You can close it, and the copy goes on, also after a restart of either server. While
   the old server makes the copy, its pages may not open: try again in a few minutes. Where nothing starts the new server
   again by itself, the page asks you to restart it by hand.
4. When the page says that the new server works, sign in there. The old server keeps its data and stands still.

### Set the new server up from the desktop app

Instead of steps 1 and 2, the desktop app can install Seira on an empty Linux server over SSH and hand it to the old one.
The app must be connected to the old server with an admin's pairing code for a computer, not one for a phone.

1. Select **＋**, **Connect to a server**, then **Install on my server**. Under **What is it for?**, choose the clone of
   your old server.
2. Sign in to the new computer and follow the steps. The old server is asked first whether it can be cloned now.
3. When the app says that the new server is ready, open the old one in a browser and go on with step 3 above.

- The SSH sign-in stays in the app's memory for this one attempt. It is never saved, and the old server never gets it. If
  the computer's host key changes, the app stops.
- A computer that has Seira already is refused, however it was installed as this guide describes.
- **Cancel**, or an install that fails, removes the new server's containers and its folder `/opt/seira`, and tries to
  give its address back. Docker, its images and the bot sandbox's profiles stay. If the connection is lost and doesn't come back,
  the app can't clean up, and shows the command that does.
- When the old server refuses the new one, for example because its version is older, the new server stays installed. The
  app shows its address and the command for a pairing code, so that you can go on by hand.

**What comes along.** Bots, conversations, files, memory and settings. AI accounts, saved credentials, connected apps,
paired devices and passkeys don't: sign in to them again on the new server. Routines, webhooks and app automations arrive
paused, and the old server's page says how many were on. Pending work isn't resumed.

**When something is in the way**

- *The new server doesn't answer.* The old one keeps trying for an hour without progress, then stops and says why. Check
  the new server, then select **Go on**. The copy continues where it can.
- *Files can't be read.* The page names the first 20 and says how many more there are. Fix them and select **Go on**, or
  select **Leave them out**: the new server gets none of the files that can't be read, and they stay on the old one. A
  protected sign-in file is never left out this way, and has to be moved first.
- *You want the old server back.* Select **Undo** and use your passkey. The new server has to say that it stopped before
  the old one works again. If it doesn't answer, the old one stays still: otherwise both could work. Start the new server,
  then select **Finish the undo**. What happened on the new server is not copied back.
- *The clone ended early.* The new server removes what the clone brought. Its own settings, such as its name, language and
  budgets, go back to their first values.

Keep the old server until you are sure that you need no undo. Phones and computers still know the old address. Pair them
with the new server, or move the domain name to it.

## Updating

Self-hosted servers follow the **stable** channel: a released version that our
own Clouds have run for 48 hours, named by the image tag `stable` and by
[`stable.json`](https://raw.githubusercontent.com/seira-bot/seira/channels/stable.json).
`latest` follows `main` and is not for a server you rely on. The update check
(`GET /api/updates/check`, **Check for updates** in the app) compares the
server with the stable version; `SEIRA_UPDATE_CHANNEL=newest` makes it follow
every release instead.

A server installed with the [installer](deploy-vps.md#quick-start-one-command-on-your-own-domain)
updates with `sudo /opt/seira/update.sh`, which the installer puts there.
Its admins can also press **Update server** on the server's own page in **Settings** (its first entry), which runs
that same script on the server; a Docker checkout gets the button with
`sudo deploy/update-runner.sh --install`. Until the bots' sandbox is on for
self-hosted servers, a bot can ask for the same update, so the runner allows only
the standard forward update, once per stable release, and never removes your own
copy of the data. [How it works and
what it can and cannot do](deploy-vps.md#from-the-app-update-server).

```sh
cd deploy && git pull && ./update.sh                                    # Docker: copy the data, update, roll back on failure
git pull && pnpm install && sudo systemctl restart seira          # from source
```

`deploy/update.sh` is the whole routine for a Docker Compose install: the
stable image by digest, a copy of `/data` first, a health check that includes
"an engine can still start a bot", and the old image and the copy put back
when the check fails. It is safe to interrupt and to run twice, carries on
when the terminal closes, never goes to an older version unless told to
(`--allow-older`; a server on `latest` moves to stable once the stable version
is newer than the one it reports), and asks before it puts back data from an
update an earlier run left unfinished.
[Every step, the rollback and the exit codes](deploy-vps.md#update).

The npm service gets the same button, and the same steps with a way back, from
`deploy/service-update-runner.sh --install`
([how](deploy-vps.md#paths-a-and-c-npm-with-the-service-above-one-command-with-a-way-back)).
A server with either runner also updates by itself when no bot is working, at
most once in 6 hours; `SEIRA_AUTO_UPDATE=off` stops that. For a foreground invocation,
`npx --yes @seira-bot/seira@X.Y.Z serve --public-url https://seira.example.com` selects a particular published
release; replace `X.Y.Z` with that version.

The desktop and phone apps work with any server version that was the stable
one within the last 90 days. An older server keeps running, but the app says
it is behind, and newer features may not work until it is updated.

Routines and queued work survive restarts. A teammate turn in flight runs
again once at the next start, told to check what it already did, and the bot
that asked for it is told. A person's own turn and a running routine are not
run again: the conversation says it was interrupted. Update between runs
where you can.

Stop the server before a filesystem backup so SQLite is copied consistently.
Back up the entire app data directory and, separately, the service user's
engine credentials, browser state, and external workspaces. For Docker, the
whole `/data` volume includes the CLI homes. See the
[backup and restore instructions](deploy-vps.md#back-up) for the exact scope
and stop/start commands.

### Moving a server installed before v0.1.182

Seira v0.1.174 to v0.1.181 installed a server under earlier names. The current
installers move such a server to the current names. The data, the settings and
the HTTPS certificates stay.

| Earlier name | Docker installer | Podman installer | Git checkout |
|---|---|---|---|
| Folder | `/opt/openmausbot` | `~/.local/share/openmausbot` | the checkout's `deploy` folder |
| Settings | `OMB_<NAME>` in `.env` | `OMB_<NAME>` in `server.env` and `.env` | `OMB_<NAME>` in `.env` |
| Service | Compose project `openmausbot` | unit `openmausbot.container` | Compose service `omb` |
| Update runner | `openmausbot-update.path`, `/etc/mausbot/policy.json` | none | as the Docker installer, when you added it |
| Copies of the data | volumes labelled `com.mausbot.role=update-backup` | the same, as Podman volumes | as the Docker installer |

**Docker installer.** On the server, run the install command again:

```sh
curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/main/deploy/install.sh | sudo sh -s -- --domain seira.example.com
```

Without `--domain`, the installer uses the domain of the earlier install. Add
`--check` to see first what it finds; `--check` changes nothing. If the earlier
install is in another folder, add `--dir` and that folder: the installer then
changes it in the same folder.

The installer does these steps:

1. When the server runs a version older than v0.1.199, the installer runs
   the earlier install's own `update.sh` first. That script copies the data
   first, and goes back to the earlier version if the update fails. If it
   fails, the installer moves nothing.
2. It stops the earlier server and its update runner.
3. It keeps a copy of the earlier files (the Compose file, the `Caddyfile`,
   `.env`, `update.sh` and the runner's units) in `.before-seira` in the folder.
4. It moves the folder to `/opt/seira`. In `.env`, each earlier setting
   becomes `SEIRA_<NAME>`. A `SEIRA_<NAME>` line that is already there stays.
5. It copies the earlier update policy to `/etc/seira/policy.json` when that
   file is not there.
6. It starts the same version as the Compose project `seira`, with the current
   update runner, and waits until the server is healthy and HTTPS answers.

If a step after the stop fails, the installer puts the folder, the files and
the runner back, and starts the earlier server again. The move does not change
the version: only the earlier `update.sh` in step 1 does.

The installer changes nothing when `/opt/seira` holds an install too, when the
two folders are on different disks, and with `--tunnel`: an earlier install
serves its own domain, so use `--domain`.

When Seira runs as you want, delete `/opt/seira/.before-seira`. The copies of
the data from earlier updates stay; the installer names them. A connector
container of the earlier upstream service is not Seira's: the installer does not
move or change it.

**Podman installer.** As the same user, run the install command again:

```sh
curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/main/deploy/podman/install.sh | sh
```

It does the same steps for the earlier service. It keeps the port in
`server.env`, changes the earlier settings to `SEIRA_<NAME>`, replaces the
earlier unit with `seira.container`, and keeps the earlier files in
`~/.local/share/seira/.before-seira`. Before the earlier `update.sh` runs, it
adds a `SEIRA_<NAME>` copy of each earlier setting in `server.env`, so that a
port of your own stays the same through that update.

**A git checkout (`deploy/` with `docker compose`).** `./update.sh` stops with
exit code 4 while the server runs under the earlier service name. Move it by
hand, in the checkout's `deploy` folder. The steps start from the earlier
files. If you ran `git pull` already, put the earlier files back first with
`git checkout v0.1.181 -- .`, and in step 4 use `git checkout HEAD -- .` in
place of `git pull`.

1. Before `git pull`, update the server with the earlier script: `./update.sh`.
   It copies the data first and goes back on failure.
2. If you added the **Update server** button, remove the earlier runner:
   `sudo ./update-runner.sh --remove`.
3. Stop the server: `docker compose down`. Do not add `-v`: the volumes hold
   the data and the certificates.
4. Get the current files: `git pull`.
5. In `.env`, change each earlier setting to `SEIRA_<NAME>`: replace the
   earlier prefix at the start of each line, as the table shows. If a name is
   then set twice, keep one line.
6. Start the server: `docker compose up -d`. The volumes keep their names, so
   the data and the certificates stay.
7. To add the button again: `sudo ./update-runner.sh --install`. If the earlier
   update policy exists, copy it to `/etc/seira/policy.json`.
8. The current `update.sh` doesn't delete copies of the data that the earlier
   one made. List them with `docker volume ls --filter "label=LABEL"`, where
   `LABEL` is the label in the table. When Seira runs as you want, delete each
   with `docker volume rm` and its name.

### The doctor: checking and repairing the data

The doctor checks a server's data folder and repairs what can be repaired
without losing anything. It runs by itself on the first start of each new
version, before the server reads its data. It writes one log line for each
thing it found, and adds a short `doctor` summary to `/api/health` (as seen by
the owner): the names of the checks it fixed and of those left for you, never a
path. When the new version fails its health check, `update.sh` runs that
version's doctor with `--fix`. If the doctor repairs something, the update
starts the new version once more; otherwise it rolls back as before.

You can run it yourself, as the server's user:

```sh
seira doctor --data                 # check and report; changes nothing
seira doctor --data --fix           # also apply the safe repairs (stop the server first)
seira doctor --data --json          # the report as JSON
docker compose exec seira seira doctor --data   # Docker
```

Each line that reports a problem ends with the check's error code, such as
`(SEI-FILE-407)`, and `--json` has it as `code`. `--data-dir DIR` points it at
another folder. It exits 0 when everything is fine (after `--fix`, fine now)
and 8 when a problem is left. `--fix` changes nothing when it runs as a user
other than the data folder's owner (Linux and macOS).

| Check | Code | Looks at | Repaired by `--fix` |
|---|---|---|---|
| Data format | `SEI-FILE-403` | `data-format.json` | Never. Data from a newer version stops every repair: install that version, or roll back. |
| Data folder lease | `SEI-FILE-404` | `seira-server.lease` | A lease a dead process on this machine left is retired. A live server means nothing is changed. |
| Folders | `SEI-FILE-405` | the data folder, `events`, `native` | Missing folders are made. |
| Bots and rooms | `SEI-FILE-406` | `bots.json`, `groups.json` | A damaged file (not a whole list) is put back from the whole temp file of a save that was cut short. With no such copy, a copy of the damaged file is kept and you are told how to restore it. A file this user cannot read at all is reported as not checked and left alone. |
| Unfinished saves | `SEI-FILE-407` | `<file>.<pid>.<id>.tmp` at the top of the data folder | Moved into the backup. |
| Engine-run records | `SEI-FILE-408` | `engine-runs/` | Records with neither a server nor a process to stop are moved into the backup. |
| Messages database | `SEI-FILE-409` | `messages.db` | SQLite's `quick_check`. A write-ahead log over 64 MB is folded back into the database. A damaged database is reported, never rewritten. One that cannot be opened (permissions, another program's lock) is reported as not checked, not as damaged. |
| Private files | `SEI-FILE-410` | `config.json`, `sessions.json`, `bots.json`, `messages.db`, … | Made owner-only (0600). Not on Windows. |
| Settings file | `SEI-FILE-411` | `config.json` | Never: it tells you `seira config restore latest` when dated copies exist. |

Before changing anything, a repair copies it into
`<data>/doctor-backups/<time>/`, with a `manifest.json` that lists what changed
(for a file mode, the old mode). When a new run copies something, earlier runs
go: any beyond the ten newest, and, oldest first, as many as it takes to bring
the earlier runs together under 2 GB. A run that kept a copy of `bots.json` or
`groups.json` stays for at least 30 days either way. The copies stay on that
computer and are not part of a workspace backup.

As a server starts, the doctor reads `messages.db` through and copies it before
a checkpoint only while it and its write-ahead log come to 256 MB or less, so an update never waits on a large database;
`seira doctor --data` does both at any size.

### A bots.json or groups.json that does not load

When `bots.json` or `groups.json` is in the data folder and does not read as a
list (cut short, empty, not JSON, or a file this user cannot read), the server does
not start. It prints one line, exits with code 1, and does not change the file.
The server never replaces `bots.json` with the default bot, and never replaces
`groups.json` with an empty list of rooms. When it can read the file, it keeps a
copy as `bots.json.damaged-<id>` or `groups.json.damaged-<id>` in the same folder
(one copy for each content). Restore the file from a backup, fix its
permissions, or move it away, then start the server again. A data folder with no
`bots.json` or no `groups.json` starts as a new place.
