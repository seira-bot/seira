#!/usr/bin/env bash
# Updates this Docker Compose install to the stable version, with a way back:
#
#   ./update.sh                  the stable version (the newest release until a first version is made stable)
#   ./update.sh --version X.Y.Z  one released version
#   ./update.sh --check          say what would change, and change nothing
#   ./update.sh --rollback       put back the version and the data from before the last update (asks first; --yes)
#   ./update.sh --allow-older    go ahead when the version asked for is older than, or no newer than, the one running
#   ./update.sh --take-scripts   give this folder and the button the update.sh and update-runner.sh an update left due
#   ./update.sh --dir PATH       the install's folder, when it is not this one (the installer's: /opt/seira)
#
# It runs on the server itself, beside docker-compose.yml, because a server cannot replace its own container. The steps
# are the ones the Seira connector runs for a connected server (connector/src/home.ts `update`): download the new
# image by digest, stop the server and check that it stopped, copy its data into a new Docker volume and check the copy
# file by file, start the new image, and wait until it answers and can still start bots. When it does not, the old image
# and the copy are put back. The copy from the update before is removed only once the new copy has been checked.
#
# Each step is written to .update/journal before it starts. A closed terminal does not stop an update: it carries on,
# and says how it ended in .update/update.log. An update this run interrupts (Ctrl-C) is undone at once. One an earlier
# run left unfinished (a reboot, a kill) is kept when its new version is healthy; otherwise the next run asks before it
# puts the old data back, and says what that loses.
#
# It starts no version older than OLDEST_VERSION below, --allow-older or not. Going back to the version that ran before an
# update is always possible.
#
# Exit codes, the same ones the connector's update runner reads (connector/host/seira-update-runner.sh):
#   0    done, or nothing to do
#   1    the update failed, and the old version and its data are back
#   2    the old version or its data could not be brought back: see what it said; ./update.sh --rollback tries again
#   3    another update is running here
#   4    nothing was changed: refused, could not download, the folder cannot be written, or a question was not answered
#   5    nothing was changed: the version asked for is older than the one running, or either version cannot be told
#   6    nothing was changed: not enough free disk for a copy of the data (only on a run update-runner.sh started;
#        anyone else gets 4)
#   130  interrupted (Ctrl-C) before the new version started: nothing was changed, and the server was started again
set -uo pipefail
# SECURITY: the files this writes beside the Compose file (compose.yaml, Caddyfile) are what root starts; their modes never
# come from the caller's umask. .env and the journal keep their own, tighter ones.
umask 022
# An SSH session that drops sends SIGHUP, and a `| tee` that dies with it would send SIGPIPE: neither may stop an
# update half-way. Output to a terminal that has gone is lost; .update/update.log keeps it.
trap '' HUP PIPE

REPO="ghcr.io/seira-bot/seira"
PINNED="^ghcr\.io/seira-bot/seira@sha256:[0-9a-f]{64}$"
# The oldest server image that is supported (docs/deploy-vps.md, "Oldest supported version"). The installers name the same.
OLDEST_VERSION=0.1.199
STABLE_URL=${SEIRA_STABLE_URL:-https://raw.githubusercontent.com/seira-bot/seira/channels/stable.json}
NEWEST_URL=${SEIRA_NEWEST_URL:-https://api.github.com/repos/seira-bot/seira/releases/latest}
# Where an update in the installer's folder takes the update.sh and update-runner.sh of the version it installed: this
# repository at that version's tag, unless this, or else the button's own setting, names another copy of the repository
# (https://… or file:///…).
SCRIPTS_SOURCE=${SEIRA_UPDATE_SOURCE:-}
SERVICE=${SEIRA_UPDATE_SERVICE:-seira}
# A healthy server answers within seconds of starting; two minutes leaves room for a slow first start after an update,
# and is how long the server is down before a version that never answers is rolled back. SEIRA_UPDATE_WAIT_S for more.
WAIT_S=${SEIRA_UPDATE_WAIT_S:-120}
ENGINE_WAIT_S=${SEIRA_UPDATE_ENGINE_WAIT_S:-120}
POLL_S=${SEIRA_UPDATE_POLL_S:-5}
# Set by update-runner.sh: an update the server asked for (the app's Update server button). Whatever runs as the server's
# user can ask, so such a run trusts nothing the server says, writes nothing through a link in the install's folder,
# labels its copy of the data as the runner's, and keeps the runner's two newest copies and every copy a person's run made.
BY_RUNNER=${SEIRA_UPDATE_BY_RUNNER:-}
RUNNER_COPY="com.seira.by=runner"
# The runner's own folder: a person's run here lets the button try again a version it gave up on (update-runner.sh).
RUNNER_STATE=${SEIRA_UPDATE_STATE_DIR:-/var/lib/seira-update}
# Where update-runner.sh --install places root's copy of itself, which the button runs, and the unit with its settings.
SBIN_DIR=${SEIRA_SBIN_DIR:-/usr/local/sbin}
BUTTON_UNIT=${SEIRA_SYSTEMD_DIR:-/etc/systemd/system}/seira-update.service
KEEP_TAG="seira-before-update:local"
BACKUP_ROLE="com.seira.role=update-backup"
# The server's service in a Compose file of v0.1.181 and older. Such a folder moves by the steps of MOVE_DOCS first.
LEGACY_SERVICE=omb
MOVE_DOCS="https://github.com/seira-bot/seira/blob/main/docs/self-hosting.md#moving-a-server-installed-before-v01182"

# The install: --dir, else the folder this script is in when that holds a Compose file, else where the installer
# (deploy/install.sh) puts one.
DIR=${SEIRA_INSTALL_DIR:-}
want_dir=no
for arg in "$@"; do
  if [ "$want_dir" = yes ]; then DIR=$arg; want_dir=no; elif [ "$arg" = --dir ]; then want_dir=yes; fi
done
if [ -z "$DIR" ]; then
  DIR=$(cd "$(dirname "$0")" && pwd)
  if [ ! -f "$DIR/docker-compose.yml" ] && [ ! -f "$DIR/compose.yaml" ] && [ ! -f "$DIR/podman.unit" ] && [ -f /opt/seira/compose.yaml ]; then DIR=/opt/seira; fi
fi
STATE="$DIR/.update"
JOURNAL="$STATE/journal"
LAST="$STATE/last"
LOCK="$STATE/lock"
LOG="$STATE/update.log"
# The release whose update.sh and update-runner.sh the installer's folder and the button still have to take: it stays
# until they all have them, and a later run that finds the server healthy on that release tries again.
REFRESH="$STATE/refresh"
cd "$DIR" 2>/dev/null || { printf '%s\n' "There is no folder $DIR."; exit 4; }
# The pin is read from .env, never from the shell that happens to run this.
unset SEIRA_IMAGE
# A rootless Podman install (deploy/podman/install.sh) runs the server as its user's own systemd service, from the Quadlet
# unit that podman.unit names. The steps are the same, through Podman and `systemctl --user` (podman_compose below).
UNIT=""
STORE=Docker
# The commands this script names when a person has to step in.
STOP_HINT="docker compose stop" START_HINT="docker compose up -d" LOGS_HINT="docker compose logs $SERVICE"
if [ -f podman.unit ]; then
  UNIT=$(head -n 1 podman.unit)
  STORE=Podman
fi

# A step interrupted while its output goes to the log still speaks to the terminal.
exec 3>&1
# The answers to its questions are read from fd 4, and nothing else this script starts sees them: `docker compose exec`
# forwards its standard input to the container and would swallow a `yes` typed or piped ahead of the question.
exec 4<&0 </dev/null
say() {
  printf '%s\n' "$*" >&3 2>/dev/null
  if [ -d "$STATE" ] && [ ! -L "$STATE" ] && [ ! -L "$LOG" ]; then printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG" 2>/dev/null; fi
  return 0
}
refuse() {
  say "$*"
  exit 4
}
# What was typed after `question`, or nothing when there is no one to answer (no terminal, end of input).
ask() {
  local answer=""
  printf '%s' "$1" >&3 2>/dev/null
  read -r answer <&4 || answer=""
  # A terminal echoes the Enter that ends the answer; anything else does not.
  [ -t 4 ] || printf '\n' >&3 2>/dev/null
  printf '%s' "$answer"
}
compose() { docker compose "$@"; }
container() { compose ps -aq "$SERVICE" 2>/dev/null | head -n 1; }
inspect() { docker inspect -f "$1" "$2" 2>/dev/null; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null; }
published_ref() { docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$1" 2>/dev/null | grep -E "^$REPO@" | head -n 1; }
# The released version an image is labelled with; nothing for a build of main, whose label is the branch.
image_version() { docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$1" 2>/dev/null | sed -n 's/^v\{0,1\}\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$/\1/p'; }
if [ -n "$UNIT" ]; then
  # The unit's name is its container's: seira.container runs seira.service, container seira.
  SERVER_UNIT=$(basename "$UNIT" .container)
  STOP_HINT="systemctl --user stop $SERVER_UNIT" START_HINT="systemctl --user start $SERVER_UNIT" LOGS_HINT="journalctl --user -u $SERVER_UNIT"
  # Podman takes the same commands as Docker here. The helpers mount the data folder, which SELinux labels for the
  # server's container alone, so they run without a label of their own.
  docker() { if [ "$1" = run ]; then shift; podman run --security-opt label=disable "$@"; else podman "$@"; fi; }
  compose() { podman_compose "$@"; }
fi
# Image= in the unit follows SEIRA_IMAGE in .env, the one place an update pins it.
unit_image() {
  local image
  image=$(sed -n 's/^SEIRA_IMAGE=//p' .env 2>/dev/null | tail -n 1)
  printf '%s' "$image" | grep -Eqx '[A-Za-z0-9/:._@-]+' || return 1
  [ -f "$UNIT" ] && grep -q '^Image=' "$UNIT" || return 1
  sed "s|^Image=.*|Image=$image|" "$UNIT" >"$UNIT.update.tmp" && mv "$UNIT.update.tmp" "$UNIT"
}
# The Compose commands this script uses, for the one service of a Podman install. It has no Caddy.
podman_compose() {
  local verb=$1
  shift
  case "$verb" in
    stop) systemctl --user stop "$SERVER_UNIT.service" ;;
    up) unit_image && systemctl --user daemon-reload && systemctl --user restart "$SERVER_UNIT.service" ;;
    ps) if [ "${1:-}" = -aq ]; then podman ps -aq --filter "name=^$SERVER_UNIT\$"; fi ;;
    exec)
      # `exec -T seira …`: the container is the unit's, and nothing is forwarded to its standard input.
      shift 2
      podman exec "$SERVER_UNIT" "$@" </dev/null
      ;;
    # The container's own lines: not systemd's about it, nor the container id Podman prints as it starts one.
    logs) journalctl --user -u "$SERVER_UNIT.service" -t "$SERVER_UNIT" -n 40 -o cat --no-pager | grep -Ev '^[0-9a-f]{64}$' ;;
    *) return 1 ;;
  esac
}
name_of() { if [ -n "${2:-}" ]; then printf '%s' "$2"; else printf '%s' "$1" | sed 's/^.*sha256:\(.\{12\}\).*$/image \1/'; fi; }
old_name() { name_of "${J_previous:-$J_previous_id}" "$J_previous_version"; }
new_name() { name_of "$J_target" "$J_version"; }
is_version() { printf '%s' "$1" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+'; }
# True when version $1 is older than version $2 (both X.Y.Z).
older_than() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" = "$1" ]; }

# The string value of a top-level key of the JSON object on stdin, when the object has that key exactly once and it is
# a string. Nested objects and arrays (a record's `history`) are stepped over, never matched.
json_top() {
  LC_ALL=C awk -v want="$1" '
    { text = text $0 "\n" }
    END {
      n = length(text)
      depth = 0
      expect = ""
      key = ""
      found = 0
      value = ""
      for (i = 1; i <= n; i++) {
        c = substr(text, i, 1)
        if (c == "\"") {
          start = i + 1
          for (i++; i <= n; i++) {
            c = substr(text, i, 1)
            if (c == "\\") i++
            else if (c == "\"") break
          }
          s = substr(text, start, i - start)
          if (depth == 1 && expect == "value") {
            if (key == want) { found++; value = s }
            expect = ""
          } else if (depth == 1) key = s
        } else if (c == ":") {
          if (depth == 1) expect = "value"
        } else if (c == "{" || c == "[") {
          if (depth == 1 && expect == "value") { if (key == want) found += 2; expect = "" }
          depth++
        } else if (c == "}" || c == "]") {
          depth--
        } else if (c == ",") {
          if (depth == 1) expect = ""
        } else if (c !~ /[ \t\r\n]/ && depth == 1 && expect == "value") {
          if (key == want) found += 2
          expect = ""
        }
      }
      if (found != 1) exit 1
      print value
    }'
}

# GET $1 into BODY. Returns 0 with the body, 1 when there is no such file (HTTP 404, or a file:// path that is not
# there), 2 when it could not be asked (no network, a timeout, any other answer).
fetch() {
  local url=$1 got code rc headers
  BODY=""
  if command -v curl >/dev/null 2>&1; then
    got=$(curl -sSL --max-time 20 -w '\n%{http_code}' "$url" 2>/dev/null)
    rc=$?
    code=${got##*$'\n'}
    BODY=${got%$'\n'*}
    case "$rc:$code" in
      0:200 | 0:000) return 0 ;;
      0:404 | 37:*) BODY=""; return 1 ;;
      *) BODY=""; return 2 ;;
    esac
  fi
  headers=$(mktemp) || return 2
  BODY=$(wget -S -T 20 -qO- "$url" 2>"$headers")
  rc=$?
  if [ "$rc" = 0 ]; then rm -f "$headers"; return 0; fi
  BODY=""
  if grep -q 'HTTP/[0-9.]* 404' "$headers"; then rm -f "$headers"; return 1; fi
  rm -f "$headers"
  return 2
}

# The journal: one `key=value` per line, written whole and renamed into place.
J_phase="" J_target="" J_target_id="" J_version="" J_previous="" J_previous_id="" J_previous_version=""
J_data="" J_backup="" J_nonce="" J_engine="" J_caddy="" J_running="" J_started="" J_project=""
JOURNAL_KEYS="phase target target_id version previous previous_id previous_version data backup nonce engine caddy running started project"
write_record() {
  local file=$1 key
  for key in $JOURNAL_KEYS; do eval "printf '%s=%s\n' \"$key\" \"\$J_$key\"" || return 1; done >"$file.tmp" && mv "$file.tmp" "$file"
}
read_record() {
  local file=$1 key value
  [ -f "$file" ] || return 1
  # shellcheck disable=SC2034 # `value` is read by the eval
  while IFS='=' read -r key value; do
    case " $JOURNAL_KEYS " in *" $key "*) eval "J_$key=\$value" ;; esac
  done <"$file"
}
phase() {
  J_phase=$1
  write_record "$JOURNAL"
}

file_owner() { stat -c %u "$1" 2>/dev/null || stat -f %u "$1" 2>/dev/null; }
# SECURITY: at the server's request, root runs this in a folder its owner can change (a checkout): then nothing is written
# through a link there, nor into a .update that belongs to anyone but this user or the folder's owner. A person's own run
# is theirs to decide, links included.
unsafe_path() {
  local path owner
  for path in "$STATE" "$JOURNAL" "$JOURNAL.tmp" "$LAST" "$LAST.tmp" "$LOCK" "$LOG" "$STATE/env.before" "$STATE/env.absent" \
    "$STATE/compose.yaml.before" "$STATE/Caddyfile.before" "$REFRESH" "$REFRESH.tmp" "$STATE/update.sh.new" "$STATE/update-runner.sh.new" \
    .env .env.update.tmp compose.yaml compose.yaml.update.tmp Caddyfile Caddyfile.update.tmp; do
    if [ -L "$path" ]; then printf '%s is a link' "${path#"$DIR"/}"; return 0; fi
  done
  if [ -d "$STATE" ]; then
    owner=$(file_owner "$STATE")
    if [ "$owner" != "$(id -u)" ] && [ "$owner" != "$(file_owner "$DIR")" ]; then printf '.update belongs to someone else'; return 0; fi
  fi
  return 1
}

# A lock is taken in two steps, mkdir and then its process id: one with no id is being taken, unless it is more than
# a minute old. Earlier releases of update.sh take it without flock.
lock_left_behind() { [ -n "$(find "$1" -maxdepth 0 -mmin +1 2>/dev/null)" ]; }
# SECURITY: one process at a time takes the lock or takes over one left behind, so two never hold it together.
# The installer takes the same flock. Without flock, only mkdir can acquire a new lock.
take_lock() {
  local unsafe can_recover=no
  if [ "$BY_RUNNER" = 1 ] && unsafe=$(unsafe_path); then
    printf '%s\n' "$DIR/$unsafe, so nothing was changed: this script does not write through it. Remove it, then run this again."
    exit 4
  fi
  if ! mkdir -p "$STATE" 2>/dev/null || ! chmod 700 "$STATE" 2>/dev/null || [ ! -w "$STATE" ] || [ ! -w "$DIR" ]; then
    printf '%s\n' "$DIR cannot be written by this user, so the update could not keep its journal or change .env. Nothing was changed. Run it as the user who owns $DIR, or with sudo."
    exit 4
  fi
  if command -v flock >/dev/null 2>&1; then
    exec 8<"$STATE" && flock -w 10 8 || { printf '%s\n' "An update is starting here. Wait for it to finish."; exit 3; }
    can_recover=yes
  fi
  if ! mkdir "$LOCK" 2>/dev/null; then
    local other
    other=$(cat "$LOCK/pid" 2>/dev/null || true)
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
      printf '%s\n' "An update is already running here (process $other). Wait for it to finish."
      exit 3
    fi
    if [ -z "$other" ] && ! lock_left_behind "$LOCK"; then
      printf '%s\n' "An update is starting here. Wait for it to finish."
      exit 3
    fi
    if [ "$can_recover" != yes ]; then
      printf '%s\n' "Cannot recover the update lock without flock. Install flock and try again."
      exit 3
    fi
    rm -rf "$LOCK"
    mkdir "$LOCK" 2>/dev/null || { printf '%s\n' "Another update took the lock in $LOCK just now. Wait for it to finish."; exit 3; }
  fi
  echo $$ >"$LOCK/pid"
  exec 8<&-
  trap 'rm -rf "$LOCK"' EXIT
}

# Helpers run in a short-lived container from the server's own image, as root and without a network.
helper() { # image, then `-v` mounts as source:target[:ro], then `--` and the shell script
  local image=$1 mounts=()
  shift
  while [ "$1" != -- ]; do mounts+=(-v "$1"); shift; done
  shift
  docker run --rm --network none --user 0:0 --label com.seira.role=update-helper "${mounts[@]}" --entrypoint bash "$image" -o pipefail -c "$1"
}
# GNU tar cannot store Unix sockets. The server creates them again at startup.
# SECURITY: the key of the owner hand-off and the choices about it (server/owner-handoff.ts) stay out of the copy, and
# put_back keeps the ones in the data: an old key, or a hand-off that was turned off since, must not come back.
BACKUP_FILES=$(cat <<'WALK'
backup_files() {
  find . -type d \( \
    -path ./.cache -o -path ./.npm/_cacache -o -path ./.seira/cache -o -path ./.seira/.cache -o \
    -path ./.seira/tools/npm-home/cache -o \
    \( -path "./.seira/workspaces/*/*" -o -path "./.seira/task-workspaces/*/*/*" \) \
    ! -path "*/.git/*" ! -path "*/.pruned/*" \( \
      -name node_modules -o -name .cache -o -name .pnpm-store -o -name __pycache__ -o -name .pytest_cache -o \
      -name .mypy_cache -o -name .ruff_cache -o -name .turbo -o -name .parcel-cache -o \
      \( -path "./.seira/workspaces/*/*/*" -o -path "./.seira/task-workspaces/*/*/*/*" \) \
        \( -path "*/.next/cache" -o -path "*/.npm/_cacache" \) -o \
      \( -name .venv -o -name venv \) -exec test ! -L "{}/pyvenv.cfg" \; -exec test -f "{}/pyvenv.cfg" \; \
    \) \
  \) -prune -o ! -type s ! -path ./.seira/owner-handoff-key.json ! -path ./.seira/owner-handoff.json "$@"
}
backup_kb() {
  backup_files -printf "%n %D:%i %b\n" |
    awk '$1 == 1 || !seen[$2]++ {blocks += $3} END {printf "%.0f\n", int((blocks + 1) / 2)}'
}
WALK
)
VERIFY='all_files() { find . "$@"; }
manifest() { (cd "$1" && "$2" -print0 | LC_ALL=C sort -z && "$2" -type f -exec sha256sum {} + | LC_ALL=C sort); }
same() {
  a=$(manifest "$1" "${3:-all_files}" | sha256sum) && b=$(manifest "$2" all_files | sha256sum) || return 1
  if [ "$a" != "$b" ]; then echo "the copy differs from the original"; return 1; fi
  echo "checked: $(cd "$2" && find . -print | wc -l) entries, every file by checksum"
}
'
# A new volume for the copy, named for this update, so the copy from the update before stays until this one is checked.
new_backup_name() {
  local base name at=1
  base="${J_project:-deploy}_data-before-update-$(date -u +%Y%m%dT%H%M%SZ)"
  name=$base
  while docker volume inspect "$name" >/dev/null 2>&1; do at=$((at + 1)); name="$base-$at"; done
  printf '%s' "$name"
}
make_backup_volume() { # name image
  local by=()
  [ "$BY_RUNNER" = 1 ] && by=(--label "$RUNNER_COPY")
  [ -n "$J_nonce" ] && by+=(--label "com.seira.copy=$J_nonce")
  docker volume create --label "$BACKUP_ROLE" --label "com.seira.project=$J_project" --label "com.seira.data=$J_data" --label "com.seira.image=$2" ${by[@]+"${by[@]}"} "$1" >/dev/null
}
# Docker reuses a volume with the same name and driver. Only this update can discard its unfinished copy.
owns_new_volume() {
  if [ -z "$J_nonce" ]; then [ "$STORE" = Podman ]; return; fi
  [[ $J_nonce =~ ^[0-9a-f]{32}$ ]] && [ "$(docker volume inspect -f '{{index .Labels "com.seira.copy"}}' "$J_backup" 2>/dev/null)" = "$J_nonce" ]
}
discard_unfinished_copy() {
  [ -n "$J_backup" ] && owns_new_volume && docker volume rm -f "$J_backup" >/dev/null 2>&1
}
# Without --absolute-names, GNU tar delays every link whose target is absolute or holds `..` until the end, and scans its
# list of delayed links for each hard link (tar 1.34, the server image's) and its list of folders for each folder (1.35
# as well): hours for a bun install.
# SECURITY: tar then makes such a link at once, so a later entry could write through it. None can: the server has
# stopped, the data is read-only here, and every name comes from `find` below /from, so no name passes through a link.
# Were that ever false, the write stays in this helper, which mounts nothing but the read-only data and the new copy.
copy_aside() { # data backup image: copy, then check the copy against the data, file by file
  helper "$3" "$1:/from:ro" "$2:/to" -- "$BACKUP_FILES
cd /from && backup_files -print0 |
  tar --no-recursion --null --numeric-owner --acls --xattrs --sparse -cf - -T - |
  tar --numeric-owner --acls --xattrs --absolute-names -xpf - -C /to" || return 1
  helper "$3" "$1:/from:ro" "$2:/to:ro" -- "$BACKUP_FILES
${VERIFY}same /from /to backup_files"
}
# Every copy of this install's data but the one this update made, dropped once that one has been checked. On a run the
# server asked for, only the runner's own, and never the newest one before this: a server that damaged its data and then
# asked would otherwise leave only the damaged copy.
list_copies() { # [runner] → the copies of this install's data, newest name first
  local by=()
  [ "${1:-}" = runner ] && by=(--filter "label=$RUNNER_COPY" --filter "label=com.seira.project=$J_project")
  docker volume ls -q --filter "label=$BACKUP_ROLE" --filter "label=com.seira.data=$J_data" ${by[@]+"${by[@]}"} 2>/dev/null | LC_ALL=C sort -ru
}
drop_older_copies() {
  local volume previous="" copies
  if [ "$BY_RUNNER" = 1 ]; then
    copies=$(list_copies runner) || return 0
    if [ -f "$LAST" ]; then previous=$(sed -n 's/^backup=//p' "$LAST"); fi
    if [ -z "$previous" ] || ! grep -Fxq -- "$previous" <<<"$copies"; then previous=""; fi
    for volume in $copies; do
      [ "$volume" = "$J_backup" ] && continue
      if [ -z "$previous" ]; then previous=$volume; fi
      [ "$volume" = "$previous" ] || docker volume rm -f "$volume" >>"$LOG" 2>&1
    done
    return 0
  fi
  for volume in $(list_copies); do
    [ "$volume" = "$J_backup" ] || docker volume rm -f "$volume" >>"$LOG" 2>&1
  done
}
# Which of two servers may run after a clone is in clone-move.json. Going back to another state of it would let both run,
# so the data goes back only with the record as it is now. 0: it may; 3: it may not; else there is no answer. 1000000000 is
# the format a held folder has in its marker (server/data-format.ts). Without a copy, any record or hold is 3.
clone_record_kept() { # backup or nothing, data, image
  local from=()
  [ -z "$1" ] || from=("$1:/from:ro")
  helper "$3" ${from[@]+"${from[@]}"} "$2:/to:ro" -- 'live=/to/.seira copy=/from/.seira
[ -e "$live" ] || [ -L "$live" ] || exit 0
[ -d "$live" ] && [ ! -L "$live" ] || exit 3
if [ ! -e "$live/clone-move.json" ] && [ ! -L "$live/clone-move.json" ]; then
  marker=$live/data-format.json
  [ -e "$marker" ] || [ -L "$marker" ] || exit 0
  [ -f "$marker" ] && [ ! -L "$marker" ] || exit 3
  grep -q 1000000000 "$marker"
  case $? in 0) exit 3 ;; 1) exit 0 ;; *) exit 4 ;; esac
fi
[ ! -L "$copy" ] || exit 3
for folder in "$live" "$copy"; do [ -f "$folder/clone-move.json" ] && [ ! -L "$folder/clone-move.json" ] || exit 3; done
cmp -s "$live/clone-move.json" "$copy/clone-move.json"
case $? in 0) exit 0 ;; 1) exit 3 ;; *) exit 4 ;; esac'
}
# Puts the copy back. The copy goes into a new folder in the data first and is checked there; only then are the data's
# entries swapped for it, by renames on one filesystem. A restore that fails before the swap leaves the data as it was.
put_back() { # backup data image
  helper "$3" "$1:/from:ro" "$2:/to" -- "$VERIFY"'set -u
stage=/to/.seira-restore
old=/to/.seira-replaced
rm -rf "$stage" "$old"
mkdir "$stage" || exit 1
if ! cp -a /from/. "$stage"/ || ! same /from "$stage"; then rm -rf "$stage"; exit 1; fi
if [ -d "$stage/.seira" ] && [ ! -L "$stage/.seira" ]; then
  for name in owner-handoff-key.json owner-handoff.json; do
    rm -f "$stage/.seira/$name" || exit 1
    if [ -d /to/.seira ] && [ ! -L /to/.seira ] && { [ -e "/to/.seira/$name" ] || [ -L "/to/.seira/$name" ]; }; then cp -a "/to/.seira/$name" "$stage/.seira/$name" || exit 1; fi
  done
fi
mkdir "$old" || exit 1
find /to -mindepth 1 -maxdepth 1 ! -name .seira-restore ! -name .seira-replaced -exec mv {} "$old"/ \; || exit 1
find "$stage" -mindepth 1 -maxdepth 1 -exec mv {} /to/ \; || exit 1
rmdir "$stage" && rm -rf "$old"'
}
space_report() {
  if [ "$BY_RUNNER" = 1 ] && [ -n "${SEIRA_UPDATE_REPORT:-}" ]; then
    printf '%s\n' "$@" >>"$SEIRA_UPDATE_REPORT"
  fi
}

measure_space() {
  local sizes used free
  sizes=$(helper "$J_previous_id" "$J_data:/from:ro" "$J_backup:/to" -- "$BACKUP_FILES
cd /from && backup_kb && df -Pk /to" 2>/dev/null) || return 1
  used=$(printf '%s\n' "$sizes" | awk 'NR == 1 {print $1}')
  free=$(printf '%s\n' "$sizes" | awk 'NR == 3 {print $4}')
  [[ $used =~ ^[1-9][0-9]{0,14}$ && $free =~ ^(0|[1-9][0-9]{0,14})$ ]] || return 1
  DATA_KB=$used
  FREE_KB=$free
  NEEDED_MB=$(((used + used / 10) / 1024 + 1024))
  FREE_MB=$((free / 1024))
}

# Rollback stages a full copy next to the data, which can be on a different disk.
rollback_fits() {
  local info free source dest
  info=$(helper "$J_previous_id" "$J_data:/from:ro" "$J_backup:/to:ro" -- 'df -Pk /from && stat -c %d /from /to' 2>/dev/null) || return 1
  free=$(printf '%s\n' "$info" | awk 'NR == 2 {print $4}')
  source=$(printf '%s\n' "$info" | sed -n 3p)
  dest=$(printf '%s\n' "$info" | sed -n 4p)
  [[ $free =~ ^(0|[1-9][0-9]{0,14})$ && $source =~ ^[0-9]+$ && $dest =~ ^[0-9]+$ ]] || return 1
  if [ "$source" = "$dest" ]; then
    [ $((FREE_KB + $1)) -ge $((2 * DATA_KB)) ]
  else
    [ "$free" -ge "$DATA_KB" ]
  fi
}

local_copy_info() {
  local info labels
  info=$(docker volume inspect -f '{{.Driver}}|{{if .Options}}1{{else}}0{{end}}|{{.CreatedAt}}|{{index .Labels "com.seira.image"}}|{{index .Labels "com.seira.copy"}}|{{index .Labels "com.seira.role"}}|{{index .Labels "com.seira.by"}}|{{index .Labels "com.seira.project"}}|{{index .Labels "com.seira.data"}}' "$1" 2>/dev/null) || return 1
  labels="|update-backup|runner|$J_project|$J_data"
  [[ $info == *"$labels" ]] || return 1
  info=${info%"$labels"}
  [[ $info =~ ^local\|0\|[0-9TZ:.+-]+\|sha256:[0-9a-f]{64}\|([0-9a-f]{32})?$ ]] || return 1
  printf '%s' "$info"
}

# SECURITY: the caller can repeat an offer but cannot supply a volume name. The two copies must belong to
# this installation, with the newest one recorded as the recovery point for the running image.
select_older_copy() {
  local op=$1 name names previous nonce older latest mounts info created latest_created size source dest digest
  [ -n "$op" ] && [ -n "$J_project" ] && [ -f "$LAST" ] && [ ! -L "$LAST" ] || return 1
  [ "$(sed -n 's/^data=//p' "$LAST")" = "$J_data" ] && [ "$(sed -n 's/^project=//p' "$LAST")" = "$J_project" ] || return 1
  [ "$(sed -n 's/^target_id=//p' "$LAST")" = "$J_previous_id" ] && [ "$(sed -n 's/^phase=//p' "$LAST")" = wait ] || return 1
  previous=$(sed -n 's/^backup=//p' "$LAST")
  names=$(docker volume ls -q --filter "label=$BACKUP_ROLE" --filter "label=$RUNNER_COPY" \
    --filter "label=com.seira.project=$J_project" --filter "label=com.seira.data=$J_data" |
    awk -v new="$J_backup" '$0 != new' | LC_ALL=C sort -r) || return 1
  [ "$(printf '%s\n' "$names" | wc -l)" -eq 2 ] && [ "${names%%$'\n'*}" = "$previous" ] || return 1
  CANDIDATE=${names#*$'\n'}
  for name in "$previous" "$CANDIDATE"; do
    [[ $name == "${J_project}_data-before-update-"* && ${name#"${J_project}_data-before-update-"} =~ ^[0-9]{8}T[0-9]{6}Z(-[0-9]+)?$ ]] || return 1
    [ "$name" != "$J_data" ] && [ "$name" != "$J_backup" ] || return 1
  done
  latest=$(local_copy_info "$previous") && older=$(local_copy_info "$CANDIDATE") || return 1
  nonce=$(sed -n 's/^nonce=//p' "$LAST") || return 1
  [ "${latest##*|}" = "$nonce" ] || return 1
  latest_created=$(date -u -d "$(printf '%s' "$latest" | cut -d'|' -f3)" +%s) || return 1
  created=$(date -u -d "$(printf '%s' "$older" | cut -d'|' -f3)" +%s) || return 1
  [ "$created" -gt 0 ] && [ "$created" -lt "$latest_created" ] || return 1
  mounts=$(docker ps -aq --filter "volume=$CANDIDATE") && [ -z "$mounts" ] || return 1
  info=$(helper "$J_previous_id" "$CANDIDATE:/from:ro" "$J_backup:/to:ro" -- 'du -sk /from && stat -c %d /from /to' 2>/dev/null) || return 1
  size=$(printf '%s\n' "$info" | awk 'NR == 1 {print $1}')
  source=$(printf '%s\n' "$info" | sed -n 2p)
  dest=$(printf '%s\n' "$info" | sed -n 3p)
  [[ $size =~ ^[1-9][0-9]{0,14}$ && $source =~ ^[0-9]+$ && $source = "$dest" ]] || return 1
  [ $((FREE_KB + size)) -ge $((NEEDED_MB * 1024)) ] && rollback_fits "$size" || return 1
  digest=$(printf '%s\0' "$op" "$J_project" "$J_data" "$J_previous_id" "$J_target_id" "$previous" "$latest" "$CANDIDATE" "$older" "$size" | sha256sum) || return 1
  OFFER=${digest:0:32}
  CREATED=$created
  SIZE_MB=$(((size + 1023) / 1024))
  [ "$(local_copy_info "$previous")" = "$latest" ] && [ "$(local_copy_info "$CANDIDATE")" = "$older" ] && owns_new_volume
}

storage_failure() {
  space_report "storage=$1"
  abandon
  refuse "$2"
}

check_copy_space() {
  local token=${SEIRA_UPDATE_CLEANUP:-} outcome="Nothing was changed."
  if ! measure_space; then
    [ "$BY_RUNNER" = 1 ] || return 0
    storage_failure measure "Cannot measure space for a backup. Check Docker and the data folder."
  fi
  if [ "$FREE_MB" -ge "$NEEDED_MB" ]; then
    if [ "$BY_RUNNER" = 1 ] && [ -n "$token" ]; then
      storage_failure changed "The update has enough space now. Try again without early removal."
    fi
    return 0
  fi
  if [ "$BY_RUNNER" = 1 ] && [ -n "$token" ]; then
    if ! select_older_copy "${SEIRA_UPDATE_PREVIOUS_OP:-}" || [ "$OFFER" != "$token" ] ||
       [ "$(date +%s)" -ge "${SEIRA_UPDATE_EXPIRES:-0}" ]; then
      storage_failure changed "The backup or the available space changed. Check for updates again."
    fi
    docker volume rm -- "$CANDIDATE" >>"$LOG" 2>&1 || storage_failure remove "Docker could not remove the older backup. See $LOG."
    outcome="The older backup is gone. The server still runs the previous version."
    space_report removed=yes
    say "Removed the older automatic backup $CANDIDATE."
    measure_space || storage_failure measure "Cannot measure space after removal. Check Docker and the data folder."
    if [ "$FREE_MB" -ge "$NEEDED_MB" ]; then
      rollback_fits 0 || storage_failure changed "The server needs more space for rollback."
      return 0
    fi
  elif [ "$BY_RUNNER" = 1 ] && select_older_copy "${SEIRA_UPDATE_OP:-}"; then
    space_report "created=$CREATED" "size=$SIZE_MB" "offer=$OFFER"
  fi
  space_report "needed=$NEEDED_MB" "free=$FREE_MB"
  abandon
  say "There is not enough free disk for a copy of the data: it needs about $NEEDED_MB MB and $FREE_MB MB are free. Free some space, then run this again. $outcome"
  if [ "$BY_RUNNER" = 1 ]; then exit 6; fi
  exit 4
}

# After a rollback .env is exactly as it was, unless it named a tag that moves: the installer's `stable`, `latest`, or no
# image at all (the Compose file's `latest`). Such a tag may have moved since, and a later run of the installer or
# `docker compose pull` would follow it and undo the rollback, so the version that ran before is pinned by its digest
# instead. A digest or a released version's own tag (`:v0.1.150`) never moves, and stays as it was. A version built on
# this machine has no digest to pin.
pin_previous() {
  local named
  case "$J_previous" in "$REPO@sha256:"*) ;; *) return 0 ;; esac
  named=$(sed -n 's/^SEIRA_IMAGE=//p' .env 2>/dev/null | tail -n 1)
  case "$named" in
    *@sha256:* | *:v[0-9]*.[0-9]*.[0-9]*) return 0 ;;
  esac
  pin_image "$J_previous"
}
pin_image() { # writes SEIRA_IMAGE=<ref> into .env, keeping every other line and the file's mode
  local tmp="$DIR/.env.update.tmp"
  if [ -f .env ]; then cp -p .env "$tmp" && grep -v '^SEIRA_IMAGE=' .env >"$tmp"; else : >"$tmp" && chmod 600 "$tmp"; fi
  printf 'SEIRA_IMAGE=%s\n' "$1" >>"$tmp" && mv "$tmp" .env
}
keep_env() {
  rm -f "$STATE/env.before" "$STATE/env.absent" "$STATE/compose.yaml.before" "$STATE/Caddyfile.before"
  if [ -f .env ]; then cp -p .env "$STATE/env.before" && chmod 600 "$STATE/env.before"; else : >"$STATE/env.absent"; fi
}
# The settings go back with the data, and with them the installer's files when this update moved them.
restore_env() {
  if [ -f "$STATE/env.before" ]; then cp -p "$STATE/env.before" "$DIR/.env.update.tmp" && mv "$DIR/.env.update.tmp" .env
  elif [ -f "$STATE/env.absent" ]; then rm -f .env; fi
  local file
  for file in compose.yaml Caddyfile; do
    if [ -f "$STATE/$file.before" ]; then cp -p "$STATE/$file.before" "$DIR/$file.update.tmp" && mv "$DIR/$file.update.tmp" "$file"; fi
  done
}

# An install the installer (deploy/install.sh) made before Caddy got its own container. Caddy shared the server's
# network then, and stayed in the old, dead one whenever the server restarted without it: HTTPS refused while both
# containers looked healthy. The installer rewrites its own two files at every run; an update does the same, with the
# copies below, which are the installer's own (scripts/server-installer.test.ts keeps them equal).
INSTALLER_MARK="# Written by Seira's installer (deploy/install.sh)"
old_installer_layout() { [ -f compose.yaml ] && grep -qF "$INSTALLER_MARK" compose.yaml && grep -q '^ *network_mode: "service:seira"' compose.yaml; }
# A Compose file of this repository's (path B) with Caddy in the server's network: `git pull` brings the current one.
old_repository_layout() { [ -f docker-compose.yml ] && grep -q '^ *network_mode: "service:seira"' docker-compose.yml; }
# An install made with --tunnel has no Caddy, no Caddyfile and no published port: its Compose file is the installer's
# tunnel one, and an update never gives it a Caddy.
tunnel_install() { [ "$(sed -n 's/^SEIRA_ACCESS=//p' .env 2>/dev/null | tail -n 1)" = tunnel ]; }
move_installer_layout() {
  if tunnel_install; then
    cp -p compose.yaml "$STATE/compose.yaml.before" || return 1
    installer_tunnel_compose >compose.yaml.update.tmp && mv compose.yaml.update.tmp compose.yaml
    return
  fi
  cp -p compose.yaml "$STATE/compose.yaml.before" && cp -p Caddyfile "$STATE/Caddyfile.before" || return 1
  installer_compose >compose.yaml.update.tmp && mv compose.yaml.update.tmp compose.yaml &&
    installer_caddyfile >Caddyfile.update.tmp && mv Caddyfile.update.tmp Caddyfile
}
installer_compose() {
  cat <<'COMPOSE'
# Written by Seira's installer (deploy/install.sh), and written again each time it runs: put your own settings in
# .env beside this file, which the installer keeps. The server only listens on loopback inside its container, and on
# two Unix sockets in the `edge` volume, which Caddy, in its own container, reaches it through. A request on a socket is
# always a remote one to the server. Caddy does not share the server's network: a server that restarted on its own came
# back in a new one, and left Caddy refusing HTTPS in the old one.
name: seira
services:
  seira:
    image: ${SEIRA_IMAGE:?run the installer again}
    restart: unless-stopped
    init: true
    shm_size: 512m
    volumes:
      - ./data:/data
      - edge:/run/seira
      # The Update server button (update-runner.sh, root's folder): the server leaves a request in the first, reads the
      # outcome in the second.
      - /var/lib/seira-update/request:/run/seira-update/request
      - /var/lib/seira-update/status:/run/seira-update/status:ro
    environment:
      SEIRA_PORT: "8799"
      SEIRA_WEBHOOK_PORT: "8800"
      SEIRA_TUNNEL_SOCKET: /run/seira/http.sock
      SEIRA_WEBHOOK_SOCKET: /run/seira/hooks.sock
      SEIRA_WEBHOOK_PUBLIC_URL: https://${DOMAIN}
      SEIRA_PUBLIC_URL: https://${DOMAIN}
      SEIRA_SERVER_NAME: ${SEIRA_SERVER_NAME:-${DOMAIN}}
      # Passed only when .env sets them: an empty one would still be set, and Settings' own lists are used when not.
      SEIRA_SIGNIN_EMAILS:
      SEIRA_SIGNIN_MEMBER_EMAILS:
      SEIRA_SIGNIN_SMTP_URL:
      SEIRA_SIGNIN_SMTP_FROM:
      # "1": phones pair by QR through Seira Relay. Needs an account service (SEIRA_CONTROL_PLANE_URL), then sign in once:
      # docker compose exec seira seira login --relay
      SEIRA_CONTROL_PLANE_URL:
      SEIRA_PHONE_RELAY:
      # Who a request from inside the container acts as: "service" or "owner". Unset or empty: the server's own default.
      SEIRA_LOOPBACK_TRUST:
    healthcheck:
      test: ["CMD-SHELL", "curl -sf http://127.0.0.1:8799/api/health | grep -q seira"]
      interval: 30s
      timeout: 5s
      retries: 3

  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    # Started with the server, not after it is healthy: Caddy reaches it over the socket
    # whenever it answers, so `up` never waits on the server's health.
    depends_on:
      seira:
        condition: service_started
    environment:
      DOMAIN: ${DOMAIN}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - edge:/run/seira
      - ./caddy/data:/data
      - ./caddy/config:/config

volumes:
  # The two sockets: in memory, made afresh by the server at each start. Not under /data, which every bot's sandbox
  # sees; the sandbox has its own /run.
  edge:
    driver_opts:
      type: tmpfs
      device: tmpfs
      o: mode=1777,size=1m
COMPOSE
}
installer_tunnel_compose() {
  cat <<'TUNNELCOMPOSE'
# Written by Seira's installer (deploy/install.sh), and written again each time it runs: put your own settings in
# .env beside this file, which the installer keeps. The server publishes no port: people reach it at the address
# your Seira account gives it, through the tunnel connector that runs in this container.
name: seira
services:
  seira:
    image: ${SEIRA_IMAGE:?run the installer again}
    restart: unless-stopped
    hostname: ${SEIRA_HOSTNAME:-seira}
    init: true
    shm_size: 512m
    volumes:
      - ./data:/data
      # The Update server button (update-runner.sh, root's folder): the server leaves a request in the first, reads the
      # outcome in the second.
      - /var/lib/seira-update/request:/run/seira-update/request
      - /var/lib/seira-update/status:/run/seira-update/status:ro
    environment:
      SEIRA_PORT: "8799"
      SEIRA_WEBHOOK_PORT: "8800"
      SEIRA_ACCESS: ${SEIRA_ACCESS:?run the installer again}
      SEIRA_SERVER_NAME: ${SEIRA_SERVER_NAME:-seira}
      # Passed only when .env sets them: an empty one would still be set, and Settings' own lists are used when not.
      SEIRA_SIGNIN_EMAILS:
      SEIRA_SIGNIN_MEMBER_EMAILS:
      SEIRA_SIGNIN_SMTP_URL:
      SEIRA_SIGNIN_SMTP_FROM:
      SEIRA_CONTROL_PLANE_URL:
      SEIRA_TUNNEL_HOST_SUFFIX:
      SEIRA_CLOUD_ORIGIN:
      # Who a request from inside the container acts as: "service" or "owner". Unset or empty: the server's own default.
      SEIRA_LOOPBACK_TRUST:
    healthcheck:
      test: ["CMD-SHELL", "curl -sf http://127.0.0.1:8799/api/health | grep -q seira"]
      interval: 30s
      timeout: 5s
      retries: 3
TUNNELCOMPOSE
}
installer_caddyfile() {
  cat <<'CADDY'
{$DOMAIN} {
	encode zstd gzip

	# Webhook ingress is designed to be reachable by third parties (it has its
	# own per-hook secrets), so it sits outside any login. The path is passed
	# through unchanged: the receiver routes on /hooks/<id>.
	handle /hooks/* {
		reverse_proxy unix//run/seira/hooks.sock
	}

	handle {
		# Optional second wall in front of pairing (a shared password):
		#   basic_auth {
		#     {$BASIC_AUTH_USER} {$BASIC_AUTH_HASH}
		#   }
		# and set both variables in .env (hash with `caddy hash-password`,
		# every `$` doubled for Compose).
		reverse_proxy unix//run/seira/http.sock {
			# SSE: stream events as they arrive
			flush_interval -1
			# Compression is `encode`'s job above; the server would gzip its
			# JSON on its socket otherwise, as for the phone tunnel.
			header_up -Accept-Encoding
		}
	}
}
CADDY
}

# Stops the whole project and checks that the server's container is no longer running: no copy is taken of live data.
stop_server() {
  local cid
  compose stop >>"$LOG" 2>&1 || return 1
  cid=$(container)
  [ -z "$cid" ] || [ "$(inspect '{{.State.Running}}' "$cid")" = false ]
}

# Set while the version from before an update starts again. It may be older than OLDEST_VERSION, and v0.1.182 and older
# do not give the name Seira. wait_healthy has checked by then that the container runs that version's image.
ANY_NAME=no
answers() {
  local body
  body=$(compose exec -T "$SERVICE" sh -c 'curl -sf --max-time 5 "http://127.0.0.1:${SEIRA_PORT:-8799}/api/health"' 2>/dev/null) && [ -n "$body" ] || return 1
  [ "$ANY_NAME" = yes ] || printf '%s' "$body" | grep -q seira
}
reported_version() {
  compose exec -T "$SERVICE" sh -c 'curl -sf --max-time 5 "http://127.0.0.1:${SEIRA_PORT:-8799}/.well-known/seira/environment"' 2>/dev/null | json_top version
}
# How many engines can start a bot, as the server counts them (GET /api/health/engines, which a hardened server answers
# a local caller without a session); nothing from a version without that count.
engine_count() {
  compose exec -T "$SERVICE" sh -c 'curl -sf --max-time 10 "http://127.0.0.1:${SEIRA_PORT:-8799}/api/health/engines"' 2>/dev/null |
    sed -n 's/.*"engines":\([0-9][0-9]*\).*/\1/p' | head -n 1
}
# At least one engine can start a bot, within $1 seconds: the server's count, or `seira doctor` on a version that
# has no count (it needs the owner's trust, so on a hardened version without the count this cannot tell).
engine_ready() {
  local deadline=$(($(date +%s) + ${1:-0})) count
  while :; do
    count=$(engine_count)
    if [ -n "$count" ]; then
      [ "$count" -gt 0 ] && return 0
    elif compose exec -T "$SERVICE" seira doctor >/dev/null 2>&1; then
      return 0
    fi
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep "$POLL_S"
  done
}
caddy_runs() { compose ps --status running --services 2>/dev/null | grep -qx caddy; }
last_words() { compose logs --no-color --no-log-prefix --tail 40 "$SERVICE" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 1 | cut -c 1-300; }

# The server runs image $1, answers /api/health three times in a row, and (with $2) says it is version $2. Sets WHY.
# Past WAIT_S, only a poll it does not answer ends the wait.
wait_healthy() {
  local want=$1 version=${2:-} deadline=$(($(date +%s) + WAIT_S)) streak=0 cid state status restarts image said
  WHY=""
  while :; do
    cid=$(container)
    # A Podman install's container goes with the process it ran (systemd starts a new one): gone is stopped.
    if [ -z "$cid" ] && [ -n "$UNIT" ]; then WHY="it stopped as it started ($(last_words))"; return 1; fi
    if [ -z "$cid" ]; then WHY="its container is gone"; return 1; fi
    state=$(inspect '{{.State.Status}} {{.RestartCount}} {{.Image}}' "$cid")
    status=${state%% *}
    restarts=$(printf '%s' "$state" | cut -d' ' -f2)
    image=${state##* }
    if [ "$image" != "$want" ]; then WHY="the server is not running the image it should"; return 1; fi
    case "$status" in
      exited | dead) WHY="it stopped as it started ($(last_words))"; return 1 ;;
    esac
    if [ "${restarts:-0}" -ge 3 ] 2>/dev/null; then WHY="it kept stopping as it started ($(last_words))"; return 1; fi
    if [ "$status" = running ] && answers; then streak=$((streak + 1)); else streak=0; fi
    [ "$streak" -ge 3 ] && break
    if [ "$streak" -eq 0 ] && [ "$(date +%s)" -ge "$deadline" ]; then WHY="it did not answer within $WAIT_S seconds"; return 1; fi
    sleep "$POLL_S"
  done
  if [ -n "$version" ]; then
    said=$(reported_version)
    if [ "$said" != "$version" ]; then WHY="it says it is version ${said:-unknown}, not $version"; return 1; fi
  fi
}
# What worked before the update still works: an engine that could start a bot, and Caddy in front.
wait_whole() {
  local tries=0
  if [ "$J_engine" = ready ] && ! engine_ready "$ENGINE_WAIT_S"; then WHY="no engine can start a bot on it, and one could before"; return 1; fi
  if [ "$J_caddy" = running ]; then
    until caddy_runs; do
      tries=$((tries + 1))
      if [ "$tries" -ge 12 ]; then WHY="Caddy, which serves it to the internet, did not start again"; return 1; fi
      sleep "$POLL_S"
    done
  fi
}

# The new version did not become healthy. Its own doctor may repair what stopped it (a cut-short save, a lease a killed
# server left): `seira doctor --data --fix` in the server's container while it is up, else, with the server
# stopped, in a one-off container of the new image. The doctor changes nothing while a server uses the data, copies what
# it changes into the data folder first, and repairs only what cannot lose data. Succeeds when it repaired something,
# and the new version is then started once more. A version without the doctor answers a usage error: nothing repaired.
doctor_repaired() {
  local out cid
  say "Running $(new_name)'s doctor on the data before going back…"
  cid=$(container)
  if [ -n "$cid" ] && [ "$(inspect '{{.State.Running}}' "$cid")" = true ]; then
    out=$(compose exec -T "$SERVICE" seira doctor --data --fix --json </dev/null 2>>"$LOG")
  else
    compose stop "$SERVICE" >>"$LOG" 2>&1
    out=$(compose run --rm --no-deps -T "$SERVICE" seira doctor --data --fix --json </dev/null 2>>"$LOG")
  fi
  printf '%s\n' "$out" >>"$LOG"
  printf '%s\n' "$out" | grep -Eq '"fixed": ?[1-9]' || return 1
  say "The doctor repaired the data (see $LOG). Starting $(new_name) once more…"
  # New containers: the one that kept stopping carries its restart count (and Caddy, in a Compose file that runs it in
  # the server's network, must join the new one's).
  compose up -d --no-build --force-recreate >>"$LOG" 2>&1
}

save_recovery_point() {
  if [ "$1" = healthy ]; then
    grep -qx 'phase=wait' "$JOURNAL" || phase wait || return 1
    due_scripts || { rm -f "$REFRESH.tmp"; return 1; }
  fi
  [ ! -d "$LAST" ] && mv -f "$JOURNAL" "$LAST"
}

finish() {
  if ! save_recovery_point healthy; then
    say "$(new_name) runs and is healthy, but $STATE could not be written, so the update is not marked as done. Is the disk full?"
    say "The next ./update.sh marks it as done. Until then, ./update.sh --rollback can still put back the data from the $STORE volume $J_backup."
    return 1
  fi
  say "Updated from $(old_name) to $(new_name)."
  if old_repository_layout; then
    say "Note: this docker-compose.yml runs Caddy in the server's network, so HTTPS goes down whenever the server restarts without Caddy (a crash, docker compose restart). git pull brings the current one, then: docker compose up -d"
  fi
  say "The data from before the update is kept in the $STORE volume $J_backup until the next update."
  say "To go back to it: ./update.sh --rollback"
}

download() { # url file: 0 when the file came and is not empty
  rm -f "$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 60 -o "$2" "$1" 2>/dev/null || return 1
  else
    wget -q -T 60 -O "$2" "$1" 2>/dev/null || return 1
  fi
  [ -s "$2" ]
}

# A newer server may need a newer runner than the one the installer placed. A checkout's owner gets both with git pull.
# A move to an older release keeps the newer scripts, and the refresh still due for newer ones.
due_scripts() {
  local before=${RUNNING_VERSION:-$J_previous_version} due
  if [ -n "$UNIT" ] || [ ! -f compose.yaml ] || ! grep -qF "$INSTALLER_MARK" compose.yaml || ! is_version "$J_version"; then
    rm -f "$REFRESH"
    return 0
  fi
  due=$(head -n 1 "$REFRESH" 2>/dev/null)
  if is_version "$due" && older_than "$J_version" "$due"; then return 0; fi
  if is_version "$before" && older_than "$J_version" "$before"; then
    rm -f "$REFRESH"
    return 0
  fi
  printf '%s\n' "$J_version" >"$REFRESH.tmp" && mv -f "$REFRESH.tmp" "$REFRESH"
}

# The button runs root's own copies of both files, and refuses to run while the folder's update.sh differs from its copy.
button_agrees() {
  cmp -s "$DIR/update.sh" "$RUNNER_STATE/update.sh" && cmp -s "$DIR/update-runner.sh" "$SBIN_DIR/seira-update-runner"
}
button_setting() { sed -n 's/^Environment=//p' "$BUTTON_UNIT" 2>/dev/null | tr ' "' '\n\n' | sed -n "s/^$1=//p" | head -n 1; }

# SECURITY: root runs both files later. They come only from the tag of the release that now runs, as the installer's
# do, or from the copy of the repository that root named, and each replaces the old file whole, by a rename, or not at all.
# After a rollback, the release due is the newer one that ran before it: an older release keeps the newer files.
take_scripts() { # the release that runs
  local due source name button=no changed=no
  due=$(head -n 1 "$REFRESH" 2>/dev/null) || return 0
  [ -n "$due" ] && is_version "$1" || return 0
  # A record for a release older than the one that runs is dropped: the server moved past it another way.
  if ! is_version "$due" || older_than "$due" "$1"; then
    rm -f "$REFRESH"
    return 0
  fi
  if grep -qx "dir=$DIR" "$RUNNER_STATE/status/runner" 2>/dev/null; then button=yes; fi
  # Only root can give the button its copies.
  if [ "$button" = yes ] && [ "$(id -u)" != 0 ]; then return 0; fi
  source=$SCRIPTS_SOURCE
  if [ -z "$source" ] && [ "$button" = yes ]; then source=$(button_setting SEIRA_UPDATE_SOURCE); fi
  source=${source:-https://raw.githubusercontent.com/seira-bot/seira/v$due}
  if ! download "$source/deploy/update.sh" "$STATE/update.sh.new" || ! download "$source/deploy/update-runner.sh" "$STATE/update-runner.sh.new" ||
    ! bash -n "$STATE/update.sh.new" 2>/dev/null || ! sh -n "$STATE/update-runner.sh.new" 2>/dev/null; then
    rm -f "$STATE/update.sh.new" "$STATE/update-runner.sh.new"
    say "update.sh and update-runner.sh stay as they were: those of $due could not be downloaded whole. The next ./update.sh tries again."
    return 0
  fi
  # The runner of a release from before --keep-settings cannot set the button up again, and its update.sh cannot retry.
  if ! grep -qF -- '--keep-settings)' "$STATE/update-runner.sh.new"; then
    rm -f "$STATE/update.sh.new" "$STATE/update-runner.sh.new" "$REFRESH"
    say "update.sh and update-runner.sh stay as they are, because they are newer than those of $due."
    return 0
  fi
  for name in update.sh update-runner.sh; do
    if cmp -s "$STATE/$name.new" "$DIR/$name"; then
      rm -f "$STATE/$name.new"
    elif chmod 755 "$STATE/$name.new" && mv -f "$STATE/$name.new" "$DIR/$name"; then
      changed=yes
    else
      rm -f "$STATE/update.sh.new" "$STATE/update-runner.sh.new"
      say "$name stays as it was: it could not be replaced in $DIR. The next ./update.sh tries again."
      return 0
    fi
  done
  [ "$changed" = no ] || say "update.sh and update-runner.sh are now those of $due."
  # update-runner.sh --install places both copies before it sets up systemd: only its exit says that it finished.
  if [ "$button" = yes ]; then
    if sh "$DIR/update-runner.sh" --install --keep-settings --dir "$DIR" --no-restart >>"$LOG" 2>&1 && button_agrees; then
      say "The Update server button runs them too."
    else
      say "The Update server button could not take them (see $LOG). To try again: cd $DIR && sudo ./update.sh"
      return 0
    fi
  fi
  rm -f "$REFRESH"
}
# A release whose files could not be taken is not tried again in the same run. An interruption leaves the release in
# $REFRESH for the next run.
REFRESHING="" REFRESH_RUNS="" REFRESH_TRIED=""
refresh_scripts() { # the release that runs
  local due
  due=$(head -n 1 "$REFRESH" 2>/dev/null) || return 0
  [ -n "$1" ] && [ -n "$due" ] && [ "$REFRESH_TRIED" != "$due" ] || return 0
  REFRESHING=$due REFRESH_RUNS=$1
  take_scripts "$1"
  REFRESHING=""
  [ ! -s "$REFRESH" ] || REFRESH_TRIED=$due
}

# Puts back the settings, the data and the image from before the update, then says what happened and exits. The journal
# stays until the data is back, so a rollback that could not finish is tried again, never forgotten.
roll_back() { # why, exit code when the old version is back
  local why=$1 code=$2 helper_image=$J_previous_id back=no kept copy=$J_backup
  trap '' INT TERM
  phase rollback
  say "$why"
  say "Putting back the version and the data from before the update…"
  if ! stop_server; then
    say "The server could not be stopped (see $LOG), so its data was left as it is. The update's journal is kept: run ./update.sh --rollback again once $STOP_HINT works."
    exit 2
  fi
  docker volume inspect "$J_backup" >/dev/null 2>&1 || copy=""
  clone_record_kept "$copy" "$J_data" "$helper_image" >>"$LOG" 2>&1
  kept=$?
  if [ "$kept" = 3 ]; then
    compose up -d --no-build >>"$LOG" 2>&1
    say "This server took part in a move to or from another server after the copy of its data was made. Going back would let both servers work, so the version and the data were left as they are, and the server was started again. A newer version can still be installed: ./update.sh"
    if [ -f "$LAST" ]; then rm -f "$JOURNAL"; exit 4; fi
    # An unfinished update can't be undone any more, so it no longer stands in the way of the next one.
    J_phase=wait
    write_record "$JOURNAL" && save_recovery_point keep
    exit 2
  fi
  if [ -z "$copy" ] && [ "$kept" = 0 ]; then
    restore_env
    pin_previous
    compose up -d --no-build >>"$LOG" 2>&1
    rm -f "$JOURNAL" "$LAST"
    say "The copy of the data from before the update ($J_backup) is missing, so the data was left as it is. The server runs $(old_name) again."
    refresh_scripts "$J_previous_version"
    exit 2
  fi
  # The settings go back with the data, never before it: an old version is not started on data a newer one left.
  if [ "$kept" != 0 ] || ! put_back "$J_backup" "$J_data" "$helper_image" >>"$LOG" 2>&1; then
    say "The data could not be put back from the $STORE volume $J_backup (see $LOG). Neither was changed: the data is as $(new_name) left it, and the volume still holds the copy. The server is stopped."
    say "Once the cause is fixed (often disk space), ./update.sh --rollback tries again. To run the server on the data as it is instead: $START_HINT (that starts $(new_name) again)."
    exit 2
  fi
  restore_env
  pin_previous
  compose up -d --no-build >>"$LOG" 2>&1
  if [ "$(inspect '{{.Image}}' "$(container)")" != "$J_previous_id" ]; then
    # .env named a tag that has moved since: the image kept aside at the swap is the one that ran.
    pin_image "$KEEP_TAG"
    compose up -d --no-build >>"$LOG" 2>&1
  fi
  if ANY_NAME=yes wait_healthy "$J_previous_id"; then back=yes; fi
  rm -f "$JOURNAL" "$LAST"
  if [ "$back" = yes ]; then
    say "Your server runs $(old_name) again, with its data as it was before the update."
  else
    say "$(old_name) and its data are back, but it did not become healthy either ($WHY). See: $LOGS_HINT"
    code=2
  fi
  refresh_scripts "$J_previous_version"
  exit "$code"
}

# An update an earlier run left in its swap, wait or rollback step. Kept when its new version is healthy; otherwise
# nothing happens to the data until someone who can see what it costs says so.
earlier_update() {
  local answer wait=60
  [ "$WAIT_S" -lt 60 ] 2>/dev/null && wait=$WAIT_S
  if [ "$J_phase" != rollback ] && [ "$MODE" != rollback ] && WAIT_S=$wait wait_healthy "$J_target_id" "$J_version" && wait_whole; then
    say "The last update was interrupted after the new version had started, and it is healthy."
    finish || exit 4
    refresh_scripts "$J_version"
    return 0
  fi
  if [ "$J_phase" = rollback ]; then
    say "An earlier update to $(new_name) was being undone, and putting its data back did not finish."
  elif [ "$MODE" = rollback ]; then
    say "An earlier update to $(new_name), started ${J_started:-earlier}, did not finish."
  else
    say "An earlier update to $(new_name), started ${J_started:-earlier}, did not finish, and $(new_name) is not healthy now ($WHY)."
  fi
  say "Going back puts $(old_name) and the data as it was at ${J_started:-that update} back, from the $STORE volume $J_backup. Everything made on this server since then (chats, files, settings) is lost."
  if [ "$MODE" = rollback ] && [ "$ASSUME_YES" = yes ]; then
    answer=yes
  elif [ "$MODE" = rollback ]; then
    answer=$(ask "Type yes to go back: ")
  else
    answer=$(ask "Type yes to go back, or keep to leave the server as it is and forget that update: ")
  fi
  case "$MODE:$answer" in
    rollback:yes) roll_back "Going back, as asked." 0 ;;
    update:yes) roll_back "Going back, as asked." 1 ;;
    update:keep)
      save_recovery_point keep || refuse "Cannot save the recovery point. Check $JOURNAL."
      say "Left as it is. The copy from before that update stays in the $STORE volume $J_backup; ./update.sh --rollback puts it back."
      ;;
    *) refuse "Nothing was changed. The unfinished update stays recorded in $JOURNAL, and the next ./update.sh asks again." ;;
  esac
}

# Finishes or undoes an update that was cut short. `signal`: this run was interrupted; otherwise an earlier one was.
recover() {
  local how=${1:-}
  read_record "$JOURNAL" || return 0
  case "$J_phase" in
    pull)
      # Only this update's own, new copy is removed; the copy from the update before is never touched here.
      discard_unfinished_copy
      rm -f "$JOURNAL"
      [ -n "$how" ] && say "Stopped before anything was changed."
      ;;
    backup)
      discard_unfinished_copy
      [ "$J_running" = yes ] && compose up -d --no-build >>"$LOG" 2>&1
      rm -f "$JOURNAL"
      say "The update stopped while it copied the data aside. Nothing was changed, and the server was started again."
      ;;
    swap | wait | rollback)
      if [ -n "$how" ]; then roll_back "The update to $(new_name) was interrupted." 1; fi
      earlier_update
      ;;
    *) rm -f "$JOURNAL" ;;
  esac
}
# Ctrl-C undoes only what this run started. While it looks at or asks about an earlier run's update, nothing changes.
THIS_RUN=no
interrupted() {
  trap '' INT TERM
  say ""
  say "Interrupted."
  if [ -n "$REFRESHING" ]; then
    rm -f "$STATE/update.sh.new" "$STATE/update-runner.sh.new"
    say "The server runs $REFRESH_RUNS. The next ./update.sh gives this folder and the button the update.sh and update-runner.sh of $REFRESHING."
    [ "$MODE" != scripts ] || exit 130
    exit 0
  fi
  if [ "$THIS_RUN" = yes ]; then recover signal; else say "Nothing was changed."; fi
  exit 130
}

# The image and version a plain run takes: the stable channel's, or the newest release before any is stable. Sets
# CHANNEL, J_target and J_version, or refuses.
resolve_target() {
  CHANNEL=""
  if [ -n "$WANT_IMAGE" ]; then
    J_target=$WANT_IMAGE
  elif [ -n "$WANT_VERSION" ]; then
    J_target="$REPO:v$WANT_VERSION"
    J_version=$WANT_VERSION
  else
    fetch "$STABLE_URL"
    case $? in
      0)
        CHANNEL=stable
        J_target=$(printf '%s' "$BODY" | json_top image)
        J_version=$(printf '%s' "$BODY" | json_top version)
        printf '%s' "$J_target" | grep -Eq "$PINNED" && is_version "$J_version" || refuse "The stable channel names no image this script accepts. Nothing was changed."
        ;;
      1)
        # No version has been made stable yet: the newest release, as the server's own update check says then.
        fetch "$NEWEST_URL" || refuse "Could not find the newest release ($NEWEST_URL). Nothing was changed. To name a version yourself: ./update.sh --version X.Y.Z"
        J_version=$(printf '%s' "$BODY" | json_top tag_name)
        J_version=${J_version#v}
        is_version "$J_version" || refuse "The newest release names no version this script accepts. Nothing was changed."
        CHANNEL=newest
        J_target="$REPO:v$J_version"
        ;;
      *) refuse "Could not read the stable channel ($STABLE_URL). Nothing was changed. To name a version yourself: ./update.sh --version X.Y.Z" ;;
    esac
  fi
}

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

MODE=update WANT_VERSION="" WANT_IMAGE="" ASSUME_YES=no REPLACE_BUILD=no ALLOW_OLDER=no
while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || usage 4; WANT_VERSION=${2#v}; shift ;;
    --image) [ $# -ge 2 ] || usage 4; WANT_IMAGE=$2; shift ;;
    --dir) [ $# -ge 2 ] || usage 4; shift ;;
    --check) MODE=check ;;
    --rollback) MODE=rollback ;;
    --yes | -y) ASSUME_YES=yes ;;
    --replace-local-build) REPLACE_BUILD=yes ;;
    --allow-older) ALLOW_OLDER=yes ;;
    --print-target) MODE=target ;;
    --take-scripts) MODE=scripts ;;
    -h | --help) usage 0 ;;
    *) printf 'Unknown option: %s\n\n' "$1"; usage 4 ;;
  esac
  shift
done
if [ -n "$WANT_VERSION" ] && ! is_version "$WANT_VERSION"; then refuse "--version takes a released version such as 0.1.151."; fi

# Why version $1 may not start here at all, or nothing. No option changes that.
unsupported_reason() {
  if is_version "$1" && older_than "$1" "$OLDEST_VERSION"; then
    printf '%s' "$1 is older than $OLDEST_VERSION, the oldest version that this update.sh can start, also with --allow-older."
  fi
}
refuse_unsupported() { # version
  local reason
  reason=$(unsupported_reason "$1")
  [ -z "$reason" ] || refuse "$reason Nothing was changed."
}

# update-runner.sh asks what a plain run would take before it runs one: "image version", nothing changed.
if [ "$MODE" = target ]; then
  resolve_target
  refuse_unsupported "$J_version"
  printf '%s %s\n' "$J_target" "$J_version"
  exit 0
fi

if [ "$MODE" = scripts ]; then
  [ -d "$STATE" ] || exit 0
  take_lock
  trap interrupted INT TERM
  [ ! -e "$JOURNAL" ] || refuse "An earlier update did not finish, so nothing was changed. Run ./update.sh first: it finishes or undoes that update. Then run this again."
  [ -s "$REFRESH" ] || exit 0
fi

if [ -n "$UNIT" ]; then
  # Root has Podman images and services of its own, not this user's.
  [ "$(id -u)" != 0 ] || refuse "This is a Podman install of your own user: run it as that user, without sudo."
  if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
    XDG_RUNTIME_DIR="/run/user/$(id -u)"
    export XDG_RUNTIME_DIR
  fi
  command -v podman >/dev/null 2>&1 || refuse "This needs Podman (podman version)."
  systemctl --user show-environment >/dev/null 2>&1 || refuse "systemd for your user is not reachable (systemctl --user). Log in to this machine directly or over SSH, then run this again."
  [ -f "$UNIT" ] || refuse "The service's unit $UNIT is gone. Run the Podman installer again, then this."
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" = no ]; then
    say "Note: your user may not run services while logged out (linger is off), so the server stops when you log out and does not start at boot. Once, as an administrator: sudo loginctl enable-linger $(id -un)"
  fi
else
docker compose version >/dev/null 2>&1 || refuse "This needs Docker with the Compose plugin (docker compose version)."
[ -f docker-compose.yml ] || [ -f compose.yaml ] || [ -n "${COMPOSE_FILE:-}" ] || refuse "There is no docker-compose.yml or compose.yaml in $DIR. Name the install's folder: ./update.sh --dir PATH"
if [ -z "$(container)" ] && [ -n "$(docker ps -aq --filter "label=com.docker.compose.project.working_dir=$DIR" --filter "label=com.docker.compose.service=$LEGACY_SERVICE" 2>/dev/null)" ]; then
  refuse "The server in $DIR still runs under the service name of Seira v0.1.181 and older, so nothing was changed. Move it to the current names first, as the section \"Moving a server installed before v0.1.182\" says: $MOVE_DOCS"
fi
fi

if [ "$MODE" != check ] && [ "$MODE" != scripts ]; then
  take_lock
  trap interrupted INT TERM
  if [ "$BY_RUNNER" != 1 ] && grep -qx "dir=$DIR" "$RUNNER_STATE/status/runner" 2>/dev/null; then rm -f "$RUNNER_STATE/blocked" 2>/dev/null; fi
  recover
fi

if [ "$MODE" = rollback ]; then
  read_record "$LAST" || refuse "There is no earlier update to go back from."
  if [ "$ASSUME_YES" != yes ]; then
    say "This puts back $(old_name) and the data as it was before the last update${J_started:+ (taken $J_started)}."
    [ "$(ask "Everything made since then (chats, files, settings) is lost. Type yes to go on: ")" = yes ] || refuse "Nothing was changed."
  fi
  roll_back "Going back, as asked." 0
fi

# A fresh record for this update: nothing of a journal read above carries over.
J_phase="" J_target="" J_target_id="" J_version="" J_engine="" J_caddy="" J_started=""
CID=$(container)
if [ -z "$CID" ] && [ -n "$UNIT" ]; then refuse "The server is not running. Start it first: systemctl --user start $SERVER_UNIT"; fi
[ -n "$CID" ] || refuse "This install has no server yet. Start it once first: docker compose up -d"
J_previous_id=$(inspect '{{.Image}}' "$CID")
J_previous=$(published_ref "$J_previous_id")
J_previous_version=$(image_version "$J_previous_id")
J_data=$(inspect '{{range .Mounts}}{{if eq .Destination "/data"}}{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}' "$CID")
J_project=$(inspect '{{index .Config.Labels "com.docker.compose.project"}}' "$CID")
[ -z "$UNIT" ] || J_project=$SERVER_UNIT
[ -n "$J_data" ] || refuse "The server's container has no /data volume, so its data cannot be copied aside. Nothing was changed."
if [ "$(inspect '{{.State.Running}}' "$CID")" = true ]; then J_running=yes; else J_running=no; fi
# The version the server says it is decides what counts as older: a build of main (`latest`) is labelled with the
# branch, not a version, and says the version of the release it was built after.
RUNNING_VERSION=""
[ "$J_running" = yes ] && RUNNING_VERSION=$(reported_version)
if [ "$BY_RUNNER" = 1 ]; then
  # SECURITY: a server that says it is older than its image would be "updated" down onto data a newer version wrote.
  if [ -n "$RUNNING_VERSION" ] && [ "$RUNNING_VERSION" != "$J_previous_version" ]; then
    refuse "The server says it is version $RUNNING_VERSION, but its image is ${J_previous_version:-not a released version}. An update asked for from the app goes by the image alone, so nothing was changed. To update anyway, run ./update.sh here."
  fi
  RUNNING_VERSION=$J_previous_version
fi
is_version "$RUNNING_VERSION" || RUNNING_VERSION=$J_previous_version
if [ "$MODE" = scripts ]; then
  refresh_scripts "$J_previous_version"
  [ ! -s "$REFRESH" ] || exit 4
  exit 0
fi
# Work an earlier update left for the release whose image runs: before the next version is chosen, which may be older.
[ "$MODE" = update ] && [ "$J_running" = yes ] && refresh_scripts "$J_previous_version"

resolve_target
# Why the version asked for may not replace the one running without --allow-older, or nothing.
older_reason() {
  if [ -z "$J_version" ]; then
    printf '%s' "$J_target names no released version, so this cannot tell whether it is older than the version running."
  elif [ -z "$RUNNING_VERSION" ]; then
    printf '%s' "This cannot tell which version the server runs (it does not answer, and its image names no released version), so it cannot tell whether $J_version is older."
  elif older_than "$J_version" "$RUNNING_VERSION"; then
    printf '%s' "This server runs $RUNNING_VERSION, which is newer than $J_version. An older version may not read what a newer one wrote."
  elif [ "$J_version" = "$RUNNING_VERSION" ] && [ -z "$J_previous_version" ]; then
    printf '%s' "This server runs a build of main that says $RUNNING_VERSION, and may hold changes made after $J_version was released. It moves to stable by itself once a version newer than $RUNNING_VERSION is stable."
  fi
}

if [ "$MODE" = check ]; then
  [ -n "$J_version" ] || J_version=$(image_version "$J_target")
  if [ -n "$RUNNING_VERSION" ] && [ "$RUNNING_VERSION" != "$J_previous_version" ]; then printf '%s\n' "This server runs $(old_name), which says it is $RUNNING_VERSION."
  else printf '%s\n' "This server runs $(old_name)."; fi
  [ "$CHANNEL" = newest ] && printf '%s\n' "No version has been made stable yet, so ./update.sh takes the newest release, $J_version."
  [ -f "$JOURNAL" ] && printf '%s\n' "An earlier update did not finish. ./update.sh first says what it would cost to go back, and asks."
  if [ -n "$J_previous" ] && [ "$J_previous" = "$J_target" ]; then printf '%s\n' "That is the version asked for. Nothing to do."
  elif [ -n "$(unsupported_reason "$J_version")" ]; then printf '%s\n' "$(unsupported_reason "$J_version")" "./update.sh would change nothing."
  elif [ "$ALLOW_OLDER" != yes ] && [ -n "$(older_reason)" ]; then printf '%s\n' "$(older_reason)" "./update.sh would change nothing without --allow-older."
  else printf '%s\n' "./update.sh would update it to $(new_name)."; fi
  if old_installer_layout; then printf '%s\n' "It would also move Caddy to its own container: in the server's network, HTTPS goes down whenever the server restarts without it."
  elif old_repository_layout; then printf '%s\n' "This docker-compose.yml runs Caddy in the server's network, where HTTPS goes down whenever the server restarts without it: git pull brings the current one."; fi
  exit 0
fi

refuse_unsupported "$J_version"
if [ -z "$J_previous" ] && [ "$REPLACE_BUILD" != yes ]; then
  refuse "This server runs an image built on this machine (docker compose up --build), with whatever ENGINES you baked into it. To stay on your own build: git pull && docker compose up -d --build. To move to the published image instead: ./update.sh --replace-local-build"
fi

J_backup=$(new_backup_name)
J_nonce=""
if [ "$STORE" = Docker ]; then
  J_nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')
  [[ $J_nonce =~ ^[0-9a-f]{32}$ ]] || refuse "Cannot identify a new backup volume."
fi
# Gives up before anything was changed: this update's journal and its own, new copy go; nothing else does.
BACKUP_MADE=no
abandon() {
  [ "$BACKUP_MADE" = yes ] && discard_unfinished_copy
  rm -f "$JOURNAL"
}
THIS_RUN=yes
phase pull || storage_failure journal "Cannot save the update journal. Check free space and permissions."
[ "$CHANNEL" = newest ] && say "No version has been made stable yet, so this takes the newest release, $J_version."
say "Downloading $(new_name)…"
if ! docker pull -q "$J_target" >>"$LOG" 2>&1 && [ -z "$(image_id "$J_target")" ]; then
  abandon
  refuse "Could not download $J_target (see $LOG). Nothing was changed."
fi
J_target_id=$(image_id "$J_target")
case "$J_target" in
  *@sha256:*) ;;
  *) PUBLISHED=$(published_ref "$J_target_id"); [ -n "$PUBLISHED" ] && J_target=$PUBLISHED ;;
esac
[ -n "$J_version" ] || J_version=$(image_version "$J_target_id")

if [ "$J_target_id" = "$J_previous_id" ]; then
  abandon
  say "This server already runs $(new_name). Nothing to do."
  exit 0
fi
# The image's own label too: --image names no version, and a tag can be on another image than its name says.
LABELLED=$(image_version "$J_target_id")
if [ -n "$(unsupported_reason "$LABELLED")" ]; then
  abandon
  refuse_unsupported "$LABELLED"
fi
if [ "$ALLOW_OLDER" != yes ] && [ -n "$(older_reason)" ]; then
  abandon
  say "$(older_reason)"
  say "Nothing was changed. To go ahead anyway, with the data copied first: ./update.sh --allow-older${WANT_VERSION:+ --version $WANT_VERSION}${WANT_IMAGE:+ --image $WANT_IMAGE}"
  exit 5
fi
if [ -z "$UNIT" ] && ! SEIRA_IMAGE="$J_target" docker compose config 2>/dev/null | grep -qF "image: $J_target"; then
  abandon
  refuse "The Compose file in $DIR does not take its image from SEIRA_IMAGE. Get the current one (git pull, or run the installer again), then run this again. Nothing was changed."
fi
if ! make_backup_volume "$J_backup" "$J_previous_id" || ! owns_new_volume; then
  storage_failure create "Cannot create a new backup volume. Check Docker on this server."
fi
BACKUP_MADE=yes
check_copy_space

J_engine=unknown
J_caddy=stopped
if [ "$J_running" = yes ]; then
  engine_ready && J_engine=ready
  caddy_runs && J_caddy=running
fi

J_started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
phase backup || storage_failure journal "Cannot save the update journal. Check free space and permissions."
say "Stopping the server and copying its data aside…"
copied=no
if stop_server; then
  if copy_aside "$J_data" "$J_backup" "$J_previous_id" >>"$LOG" 2>&1; then copied=yes; fi
  why="Copying the data aside failed, or the copy did not match the data (see $LOG)."
else
  why="The server could not be stopped (see $LOG), so its data was not copied."
fi
if [ "$copied" != yes ]; then
  discard_unfinished_copy
  [ "$J_running" = yes ] && compose up -d --no-build >>"$LOG" 2>&1
  rm -f "$JOURNAL"
  refuse "$why Nothing was changed, and the server was started again."
fi
keep_env
docker tag "$J_previous_id" "$KEEP_TAG" >/dev/null 2>&1

if ! phase swap; then
  space_report storage=journal
  [ "$J_running" = yes ] && compose up -d --no-build >>"$LOG" 2>&1
  refuse "Cannot save the update journal. The previous recovery point is still available."
fi
drop_older_copies
rm -f "$LAST"
say "Starting $(new_name)…"
if old_installer_layout; then
  if move_installer_layout; then say "Caddy moves to its own container, so HTTPS stays up whenever the server restarts on its own."
  else roll_back "The installer's compose.yaml and Caddyfile could not be rewritten (see $LOG)." 1; fi
fi
pin_image "$J_target"
# Where Caddy waits for a healthy server (a Compose file from before Caddy had its own container), `up` itself waits,
# and fails when the new version never gets there; the wait below then says why. The current files start Caddy with
# the server, so `up` returns at once and the wait below is the only one.
if ! compose up -d --no-build >>"$LOG" 2>&1 && [ "$(inspect '{{.Image}}' "$(container)")" != "$J_target_id" ]; then
  roll_back "$STORE could not start $(new_name) (see $LOG)." 1
fi

phase wait
say "Waiting for it to answer and to be able to start bots…"
if ! wait_healthy "$J_target_id" "$J_version" || ! wait_whole; then
  first_why=$WHY
  if doctor_repaired; then
    if ! wait_healthy "$J_target_id" "$J_version" || ! wait_whole; then roll_back "The update to $(new_name) did not work: $WHY." 1; fi
  else
    roll_back "The update to $(new_name) did not work: $first_why." 1
  fi
fi
if finish; then refresh_scripts "$J_version"; fi
