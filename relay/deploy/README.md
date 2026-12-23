# Deploy files of a relay node

`compose.yaml` and `Caddyfile` run one node. Use a machine that runs nothing else: `journald.conf` applies to every
log line of the machine.

## Log retention: 14 days

A relay node keeps its log lines for at most 14 days. Set this before the node takes its first connection:

```sh
sudo install -D -m 644 journald.conf /etc/systemd/journald.conf.d/seira-relay.conf
sudo systemctl restart systemd-journald
```

On a node that already ran without it, also delete the lines that are too old:

```sh
sudo journalctl --rotate
sudo journalctl --vacuum-time=13d
```

Check the result. The first line that the node still has must not be older than 14 days:

```sh
systemd-analyze cat-config systemd/journald.conf | grep -E '^(MaxRetentionSec|MaxFileSec)='
sudo journalctl -t seira-relay -t seira-relay-caddy --output=short-iso | head -2
```

journald deletes old lines when it starts a new file, and it looks for that when it writes. A node that is off keeps
its lines until it starts again.

If you send the journal to another machine, or back it up, set the same limit there.

## What the lines hold

The relay writes start, stop, session and host events. Each one has only the first 8 hex characters of a hash of the
host id, counts, durations and close codes. No line has an IP address, a token or an admission value. Caddy writes no
access log; do not add a `log` directive to `Caddyfile`. A Caddy error line, for example when the relay does not answer,
can have the IP address of the client. The 14 days apply to it too.
