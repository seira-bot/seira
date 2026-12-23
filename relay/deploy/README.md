# Deploy files of a relay node

`compose.yaml` and `Caddyfile` run one node. Use a machine that runs nothing else: `journald.conf` applies to every
log line of the machine.

## Log retention: 14 days

With `journald.conf`, a relay node keeps its log lines for at most 14 days. Set it before the node takes its first
connection.

On a node that already ran, export the journal first, to a file that only you can read
(`(umask 077; sudo journalctl -o export > <file>)`). journald deletes whole files, by the age of the first line in each,
and an older file can hold up to a month. So the restart below can already delete recent lines of the whole machine. The
14 days apply to the exported file too: delete it in time.

```sh
sudo install -D -m 644 journald.conf /etc/systemd/journald.conf.d/zz-seira-relay.conf
sudo systemctl restart systemd-journald
```

The limit is for the whole machine: sign-in, kernel and firewall lines go after the same 13 to 14 days.

A syslog daemon keeps its own copy of the lines. `ForwardToSyslog=no` stops the copy that journald sends. Some
distributions, such as Red Hat and Fedora, let rsyslog read the journal itself, so also turn the daemon off:

```sh
sudo systemctl disable --now rsyslog.service
sudo systemctl disable --now syslog-ng.service
```

An error that a unit does not exist is fine: the machine has no such daemon.

### A node that already ran without it

After the export above, delete the older files of the journal:

```sh
sudo journalctl --rotate
sudo journalctl --vacuum-time=13d
```

Then look for relay lines in the files of the syslog daemon, and delete each file that has them:

```sh
sudo grep -rlsE --exclude-dir=journal 'seira-relay(-caddy)?\[' /var/log
sudo find /var/log -name '*.gz' -exec zgrep -lsE 'seira-relay(-caddy)?\[' {} +
```

If the configuration of the daemon names files in another folder, look there too.

### Check the result

```sh
systemd-analyze cat-config systemd/journald.conf | grep -E '^(MaxRetentionSec|MaxFileSec|ForwardToSyslog)='
systemctl is-active rsyslog syslog-ng
sudo journalctl -t seira-relay -t seira-relay-caddy --output=short-iso | head -2
```

- The last value of each setting is `13day`, `1day` and `no`.
- No syslog daemon is `active`, and the two search commands above find no file.
- The first line that the node still has is not older than 14 days.

journald deletes old lines when it starts a new file, and it looks for that when it writes. A node that is off keeps
its lines until it starts again.

If you send the journal to another machine, or back it up, set the same limit there.

## What the lines hold

The relay writes start, stop, session and host events. Each one has only the first 8 hex characters of a hash of the
host id, counts, durations and close codes. No line has an IP address, a token or an admission value. Caddy writes no
access log; do not add a `log` directive to `Caddyfile`. A Caddy error line, for example when the relay does not answer,
can have the IP address of the client. The 14 days apply to it too.
