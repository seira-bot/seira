// The shell scripts that "Install on my server" (vps-install.mjs) runs on the person's server, beside the installer itself.

/**
 * Uploaded next to install.sh. `--detach` starts the install in its own session, so a dropped SSH link does not stop
 * it, and returns once its pid is written. The installer reads the emailed code from the `input` FIFO and writes to
 * `log`; the exit line tells a finished run from a dropped link. `input`, `log` and `pid` are made by the SSH user
 * before this runs, so they stay that user's files in that user's 0700 folder even when this runs as root. The log can
 * hold the first-admin pairing link, so a folder the app never came back to remove goes away after 15 minutes.
 */
export const RUNNER = `cd "$(dirname "$0")" || exit 1
if [ "$1" = --detach ]; then
  shift
  if command -v setsid >/dev/null 2>&1; then setsid sh ./run.sh --run "$@" </dev/null >/dev/null 2>&1 &
  else nohup sh ./run.sh --run "$@" </dev/null >/dev/null 2>&1 &
  fi
  tries=0
  while [ ! -s pid ] && [ "$tries" -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
  [ -s pid ]
  exit
fi
shift
echo $$ > pid
exec 3<>input
sh ./install.sh "$@" <&3 >>log 2>&1
echo "::seira-exit $?" >>log
folder=$(pwd)
(sleep 900; rm -rf -- "$folder") </dev/null >/dev/null 2>&1 &
`;

/** Makes new host keys on a server that started with keys this app handed over, and prints the new ed25519 key. */
export const ROTATE_HOST_KEYS = `keys=/etc/ssh
fresh=$(mktemp -d "$keys/.seira-keys.XXXXXXXXXX") || exit 1
trap 'rm -rf -- "$fresh"' EXIT
mkdir -p "$fresh/etc/ssh" &&
  ssh-keygen -A -f "$fresh" >/dev/null &&
  test -s "$fresh/etc/ssh/ssh_host_ed25519_key" &&
  test -s "$fresh/etc/ssh/ssh_host_ed25519_key.pub" &&
  mv -f "$fresh"/etc/ssh/ssh_host_* "$keys/" &&
  { systemctl reload ssh || systemctl reload sshd || service ssh reload; } >/dev/null 2>&1 &&
  cat "$keys/ssh_host_ed25519_key.pub"`;

/** The new server of a clone is the person's now: `$1` is the id of the attempt that made it. */
export const KEEP_ATTEMPT = `mark=\${SEIRA_INSTALL_DIR:-/opt/seira}/.new-install
[ "$(cat "$mark" 2>/dev/null)" != "$1" ] || rm -f -- "$mark"`;

export const REMOVE_MS = 180_000;
/**
 * Takes back a new server that was installed for a clone and that nobody was handed. `$1`: the id of the attempt,
 * `$2`: the installer, `$3`: the pid of the install, if it runs. The folder is removed only when it holds this id, which
 * the installer writes only into a folder that it made itself. Docker, its images and the sandbox's profiles stay. An
 * install that doesn't end in a minute is left alone, never killed: it may be installing packages.
 */
export const REMOVE_ATTEMPT = `dir=\${SEIRA_INSTALL_DIR:-/opt/seira}
case "$3" in "" | 0 | 1 | *[!0-9]*) ;; *)
  kill -TERM -"$3" 2>/dev/null
  tries=0
  while kill -0 -"$3" 2>/dev/null && [ "$tries" -lt 120 ]; do sleep 0.5; tries=$((tries + 1)); done
  if kill -0 -"$3" 2>/dev/null; then exit 1; fi
esac
[ -n "$1" ] || exit 1
[ -e "$dir" ] || exit 0
[ ! -L "$dir" ] && [ "$(cat "$dir/.new-install" 2>/dev/null)" = "$1" ] || exit 0
if [ -f "$dir/compose.yaml" ]; then
  sh "$2" --uninstall </dev/null >/dev/null 2>&1 || exit 1
  if [ -f "$dir/data/.seira/tunnel-account.json" ]; then
    (cd "$dir" && timeout 40 docker compose run --rm --no-deps -T seira seira logout && docker compose down --remove-orphans) </dev/null >/dev/null 2>&1
  fi
fi
rm -rf -- "$dir"
`;
