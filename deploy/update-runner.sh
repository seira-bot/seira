#!/bin/sh
# The Update server button's host side, for a Docker Compose install (the installer's /opt/seira, or the deploy/
# folder of a git checkout). A server in a container cannot replace its own image, so it only leaves a file in a folder
# it was given; systemd sees the file (seira-update.path) and runs this, as root, outside every container. This
# runs root's own copy of update.sh on the install, and writes how that ended where the server reads it.
#
#   sudo ./update-runner.sh --install     adds the button to this install, or refreshes it (run it again after git pull)
#   sudo ./update-runner.sh --remove      takes it away again (your data and update.sh stay)
#
# SECURITY: anything that runs as the server's user can leave the request, a bot included where the bots' sandbox is
# off, so the requester is treated as hostile. It can repeat the host's short-lived offer to rotate one older
# automatic copy early. Only the host selects and checks that copy. The token binds the selection, not the user's identity.
# What any request can cause, at most once per stable image:
#   - root's copy of update.sh, run with SEIRA_UPDATE_BY_RUNNER=1: the stable version, only when it is not older than the
#     running image's own label (never what the server says it runs), a copy of the data first, and the old version
#     back when the new one is not healthy;
#   - after a rollback, never that same stable image again on this server until a person runs update.sh or another
#     stable image is out (STATE/blocked), so a server that fails a version cannot be stopped and copied over and over;
#   - the runner's own copies of the data are capped at the two newest; a person's own copy is never removed.
# Runs that stop the server are GAP_S apart; runs with nothing to do are answered from STATE/idle for IDLE_S without
# asking GitHub or the registry, and any two runs are QUIET_S apart. It cannot choose a version, an image, a URL, a flag
# or a path, and cannot roll back. Every file this writes is in STATE, root's folder, of which the server's container
# sees only `request` (its own) and `status` (read-only). In a checkout, the folder's owner decides what root's
# `docker compose up` starts (the Compose files and .env are theirs), so --install and every run want that owner to be
# root, able to run Docker already, or trusted at --install, and the folder and those above it closed to anyone else.
set -u
# Every file and folder this makes has its mode set by the write; nothing is left to the caller's umask.
umask 022

SBIN_DIR=${SEIRA_SBIN_DIR:-/usr/local/sbin}
SYSTEMD_DIR=${SEIRA_SYSTEMD_DIR:-/etc/systemd/system}
STATE=${SEIRA_UPDATE_STATE_DIR:-/var/lib/seira-update}
POLICY=${SEIRA_UPDATE_POLICY:-/etc/seira/policy.json}
GAP_S=${SEIRA_RUNNER_GAP_S:-240}
QUIET_S=${SEIRA_RUNNER_QUIET_S:-30}
IDLE_S=${SEIRA_RUNNER_IDLE_S:-300}
UNIT=seira-update
RUNNER=seira-update-runner
INSTALLER_MARK="# Written by Seira's installer (deploy/install.sh)"
OVERRIDE_MARK="# Written by update-runner.sh --install"
# Where the server's container finds the two folders (SERVER_UPDATE_DIR in server/server-update.ts).
IN_CONTAINER=/run/seira-update
REQUESTS="$STATE/request"
STATUS="$STATE/status"
UPDATER="$STATE/update.sh"
BLOCKED="$STATE/blocked"
IDLE="$STATE/idle"
TRUST="$STATE/trust"
VERSION_LABEL=org.opencontainers.image.version

say() { printf '%s\n' "$*"; }
fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

DIR=${SEIRA_INSTALL_DIR:-}
MODE=run
USER_IDS=""
RESTART=yes
TRUST_OWNER=no
KEEP_SETTINGS=no
while [ $# -gt 0 ]; do
  case "$1" in
    --install) MODE=install ;;
    --remove) MODE=remove ;;
    --dir) [ $# -ge 2 ] || fail "--dir needs a folder."; DIR=$2; shift ;;
    --user) [ $# -ge 2 ] || fail "--user needs UID:GID."; USER_IDS=$2; shift ;;
    --no-restart) RESTART=no ;;
    --trust-folder-owner) TRUST_OWNER=yes ;;
    --keep-settings) KEEP_SETTINGS=yes ;;
    -h | --help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift
done
if [ -z "$DIR" ]; then
  DIR=$(cd "$(dirname "$0")" && pwd)
  if [ ! -f "$DIR/compose.yaml" ] && [ ! -f "$DIR/docker-compose.yml" ] && [ -f /opt/seira/compose.yaml ]; then DIR=/opt/seira; fi
fi
case "$DIR" in
  /*) ;;
  *) fail "--dir needs a full path, like /opt/seira." ;;
esac
case "$DIR" in
  *[!A-Za-z0-9/._-]*) fail "The install's folder may hold only letters, digits, / . _ and -." ;;
esac

# Writes stdin to `target` through a temporary file in STATE, root's folder, never through a path in the install's
# folder; a target that is a link is refused, never written through.
place() { # target mode
  [ ! -L "$1" ] || fail "$1 is a link, so it was left alone."
  tmp=$(mktemp "$STATE/.place.XXXXXX") || fail "Could not write in $STATE."
  if ! cat >"$tmp" || ! chmod "$2" "$tmp" || ! sync "$tmp" || ! mv -T -f -- "$tmp" "$1" || ! sync "$(dirname "$1")"; then
    rm -f "$tmp"
    fail "Could not write $1."
  fi
}
write_status() { # file, then key=value lines
  file=$1
  shift
  printf '%s\n' "$@" | place "$STATUS/$file" 644
}
status_value() { sed -n "s/^$2=//p" "$STATUS/$1" 2>/dev/null | head -n 1; }
state_value() { sed -n "s/^$2=//p" "$STATE/$1" 2>/dev/null | head -n 1; }
number() { case "$1" in '' | *[!0-9]*) echo 0 ;; *) echo "$1" ;; esac; }

CLAIMED="$STATE/claimed"
# One rename decides who owns a request: this runner moves it into CLAIMED, or the server moves it into its own
# withdrawn/ folder. Exactly one rename finds the file; the other gets "no such file" and treats the first as the owner.
# Returns 0 when claimed as CLAIMED/current, 1 when not claimed (the server took it back, or this runner could not:
# nothing was started), 2 when the request is not a plain file (left as it is). The same folder is checked first, so that
# the move is a rename and never a copy.
claim_request() {
  [ -f "$REQUESTS/request" ] && [ ! -L "$REQUESTS/request" ] || return 2
  mkdir -p "$CLAIMED" && chmod 700 "$CLAIMED" || return 1
  [ "$(stat -c %d "$REQUESTS" 2>/dev/null)" = "$(stat -c %d "$CLAIMED" 2>/dev/null)" ] || return 1
  rm -f -- "$CLAIMED/current"
  mv -T -- "$REQUESTS/request" "$CLAIMED/current" 2>/dev/null || return 1
  if [ -L "$CLAIMED/current" ] || [ ! -f "$CLAIMED/current" ]; then
    mv -T -- "$CLAIMED/current" "$REQUESTS/not-a-request" 2>/dev/null
    return 2
  fi
  return 0
}
# The runner keeps what it claimed, by operation id, and refuses an id it still has: that is all its record of ids.
prune_claimed() {
  ls -1t "$CLAIMED" 2>/dev/null | tail -n +101 | while IFS= read -r name; do
    case "$name" in '' | *[!A-Za-z0-9-]*) ;; *) rm -f -- "$CLAIMED/$name" ;; esac
  done
}
# A receipt for the operation id: written as a temporary file, synced, renamed, and the folder synced. Returns 1, with no
# receipt, when any step fails: the caller then does not run the operation, and the server keeps its hold.
write_receipt() { # op, state, then more key=value lines
  receipt_op=$1
  receipt_state=$2
  shift 2
  [ ! -L "$STATUS/receipt" ] || return 1
  receipt_tmp=$(mktemp "$STATE/.place.XXXXXX") || return 1
  if printf '%s\n' "op=$receipt_op" "state=$receipt_state" "$@" "at=$(date +%s)" >"$receipt_tmp" && chmod 644 "$receipt_tmp" && sync "$receipt_tmp" && mv -T -f -- "$receipt_tmp" "$STATUS/receipt" && sync "$STATUS"; then
    return 0
  fi
  rm -f -- "$receipt_tmp"
  return 1
}
# The request is the server's file, so it is read as hostile. It is never created and
# never followed: a link, a pipe or anything but a plain file is refused, and so is a file that is not owned by the
# folder's owner, that is over 80 bytes, or that is not the same file (device, inode, owner, type) before and after the
# read. The read opens without following a link or waiting, and stops after 81 bytes.
read_operation() {
  (
    LC_ALL=C
    file=${1:-$REQUESTS/request}
    if [ -L "$file" ] || [ ! -f "$file" ]; then exit 0; fi
    before=$(stat -c '%d:%i:%u:%F' "$file" 2>/dev/null) || exit 0
    folder=$(stat -c %u "$REQUESTS" 2>/dev/null) || exit 0
    case "$before" in *:regular\ file) ;; *) exit 0 ;; esac
    owner=${before#*:*:}
    owner=${owner%%:*}
    [ "$owner" = "$folder" ] || exit 0
    raw=$(dd if="$file" iflag=nofollow,nonblock bs=81 count=1 status=none 2>/dev/null </dev/null; printf x) || exit 0
    raw=${raw%x}
    [ "${#raw}" -le 80 ] || exit 0
    after=$(stat -c '%d:%i:%u:%F' "$file" 2>/dev/null) || exit 0
    [ "$before" = "$after" ] || exit 0
    line=$(printf '%s\n' "$raw" | head -n 1 | tr -d '\r')
    action=$(printf '%s\n' "$raw" | sed -n 2p | tr -d '\r')
    case "$line" in *[!A-Za-z0-9-]*) line="" ;; esac
    if [ "${#line}" -lt 8 ] || [ "${#line}" -gt 64 ]; then line=""; fi
    case "$action" in
      probe) ;;
      cleanup=*)
        token=${action#cleanup=}
        case "$token" in *[!0-9a-f]*) token="" ;; esac
        expected=$(printf '%s\n%s\nx' "$line" "$action")
        if [ -z "$line" ] || [ "${#token}" != 32 ] || [ "${raw}x" != "$expected" ]; then action=invalid; fi
        ;;
      *) action="" ;;
    esac
    printf '%s' "$line${action:+:$action}"
  )
}
held() { grep -Eq '"updates"[[:space:]]*:[[:space:]]*"hold"' "$POLICY" 2>/dev/null; }
held_word() { if held; then echo yes; else echo no; fi; }
server_container() { (cd "$DIR" && docker compose ps -aq seira) 2>/dev/null | head -n 1; }
# The server's container, and when it started: unchanged across a run, the run stopped nothing. A server that restarts by
# itself during a run makes that run count as one that did.
server_mark() {
  cid=$(server_container)
  [ -z "$cid" ] || docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$cid" 2>/dev/null
}
server_image() {
  cid=$(server_container)
  [ -z "$cid" ] || docker inspect -f '{{.Image}}' "$cid" 2>/dev/null
}
# yes when the running image is labelled with a released version (a build of main is labelled with its branch); unknown
# when no container exists yet, as before the installer's first start.
released() {
  image=$(server_image)
  if [ -z "$image" ]; then echo unknown; return; fi
  label=$(docker image inspect -f "{{index .Config.Labels \"$VERSION_LABEL\"}}" "$image" 2>/dev/null)
  if printf '%s' "$label" | grep -Eqx 'v?[0-9]+\.[0-9]+\.[0-9]+'; then echo yes; else echo no; fi
}
# True while an update.sh holds its lock here: an operation runs, so no probe is answered "idle".
update_in_progress() {
  [ -d "$DIR/.update/lock" ] || return 1
  probe_pid=$(cat "$DIR/.update/lock/pid" 2>/dev/null)
  [ -z "$probe_pid" ] || kill -0 "$probe_pid" 2>/dev/null
}
# The answer to the server's probe, which asks whether anything runs now: "idle" only when no update holds its lock,
# with the id and result of the last operation. A run that is still reported as running while no lock is held has died.
# Otherwise no answer.
answer_probe() {
  [ -n "${1:-}" ] || return 0
  ! update_in_progress || return 0
  write_receipt "$1" idle kind=probe "last=$(status_value last op)" "outcome=$(status_value last result)" || true
}
# Whether root's update.sh leaves the record of a clone as it is when it puts the data back.
clone_word() { if grep -q '^clone_record_kept()' "$UPDATER" 2>/dev/null; then echo yes; else echo no; fi; }
write_runner() { write_status runner "layout=$1" "dir=$DIR" "held=$(held_word)" "release=$(released)" ops=yes probe=yes cleanup=yes "clone=$(clone_word)"; }
# The install's update.sh, when it is a file and root's copy is the same; a checkout's after a git pull is newer.
# A file swapped for a pipe after the check would hold cmp for ever, and with it this oneshot: it gets ten seconds.
same_updater() {
  [ -f "$DIR/update.sh" ] && [ ! -L "$DIR/update.sh" ] || return 1
  if command -v timeout >/dev/null 2>&1; then timeout 10 cmp -s "$DIR/update.sh" "$UPDATER"; else cmp -s "$DIR/update.sh" "$UPDATER"; fi
}
owner_of() { stat -L -c %u "$1" 2>/dev/null || stat -L -f %u "$1" 2>/dev/null; }
mode_of() { # the permission bits, sticky included, as a number
  m=$(stat -L -c %a "$1" 2>/dev/null) || m=$(stat -L -f %p "$1" 2>/dev/null | sed 's/.*\(....\)$/\1/')
  printf '%d' "0$m"
}
stat_of() { stat -L -c "$1" "$3" 2>/dev/null || stat -L -f "$2" "$3" 2>/dev/null; }
# "user:group mode" of a folder, as the refusal names it.
folder_line() { printf '%s %o' "$(stat_of '%U:%G' '%Su:%Sg' "$1")" "$(mode_of "$1")"; }
# A group whose only member is the folder's owner, of the owner's own name: the private group Ubuntu and Fedora give each
# user, which their umask 002 makes every new folder writable by.
private_group() {
  user=$(stat_of %U %Su "$1")
  # GNU stat says UNKNOWN for an id with no name: two of those are not one user's group.
  [ -n "$user" ] && [ "$user" != UNKNOWN ] && [ "$user" = "$(stat_of %G %Sg "$1")" ] || return 1
  entry=$(getent group "$user" 2>/dev/null) && [ -n "$entry" ] || return 1
  members=$(printf '%s' "$entry" | cut -d: -f4)
  [ -z "$members" ] || [ "$members" = "$user" ] || return 1
  # Nor when anyone else has it as their own group, or the users cannot be listed to tell.
  users=$(getent passwd 2>/dev/null) && [ -n "$users" ] || return 1
  [ -z "$(printf '%s\n' "$users" | awk -F: -v gid="$(printf '%s' "$entry" | cut -d: -f3)" -v user="$user" '$4 == gid && $1 != user')" ]
}
# True when someone besides root and the folder's owner may change it: writable by all without the sticky bit, or by a
# group other than root's or the owner's private one.
open_to_others() {
  mode=$(mode_of "$1")
  [ $((mode & 512)) = 0 ] || return 1
  [ $((mode & 2)) = 0 ] || return 0
  [ $((mode & 16)) != 0 ] || return 1
  [ "$(stat_of %g %g "$1")" != 0 ] || return 1
  ! private_group "$1"
}
# SECURITY: in a checkout the folder's owner can change what root runs here (its Compose files and .env decide what
# `docker compose up` starts), and so can whoever may change the folder or rename one above it. Prints the problem and the
# folder it is in, as "owner|writable PATH user:group mode": `owner` when the owner is neither root, nor in the docker
# group, nor trusted at --install; `writable` when the folder, or one above it, is open to others (open_to_others), or a
# folder above it belongs to anyone but root and that owner.
folder_problem() {
  owner=$(owner_of "$DIR")
  if [ "$owner" != 0 ]; then
    name=$(stat_of %U %Su "$DIR")
    case " $(id -nG "$name" 2>/dev/null) " in
      *" docker "*) ;;
      *) [ "$TRUST_OWNER" = yes ] || { [ "$MODE" = run ] && [ "$(state_value trust dir)" = "$DIR" ]; } || { echo "owner $DIR $(folder_line "$DIR")"; return 0; } ;;
    esac
  fi
  if open_to_others "$DIR"; then echo "writable $DIR $(folder_line "$DIR")"; return 0; fi
  parent=$(dirname "$DIR")
  while :; do
    up=$(owner_of "$parent")
    if { [ "$up" != 0 ] && [ "$up" != "$owner" ]; } || open_to_others "$parent"; then echo "writable $parent $(folder_line "$parent")"; return 0; fi
    [ "$parent" = / ] && return 0
    parent=$(dirname "$parent")
  done
}

# update.sh's exit code, as the server reads it (deploy/update.sh lists them).
result_of() {
  case "$1" in
    0) echo updated ;;
    1) echo rolled-back ;;
    2) echo rollback-failed ;;
    3) echo busy ;;
    4) echo refused ;;
    5) echo older ;;
    6) echo no-room ;;
    *) echo failed ;;
  esac
}

# systemd starts this when the request appears, the owner's policy changes or .env does (an update pins its image there):
# what the status says of the hold and of the running image is said again each time.
run_requested() {
  [ -d "$STATUS" ] || exit 0
  # One runner at a time, so a probe is answered only while no run is in flight. A host without flock relies on systemd,
  # which starts one instance of this oneshot at a time.
  if command -v flock >/dev/null 2>&1 && [ -d "$STATE" ] && [ ! -L "$STATE/runner.lock" ]; then
    exec 9>"$STATE/runner.lock" && flock 9
  fi
  layout=$(status_value runner layout)
  if [ -n "$layout" ]; then write_runner "$layout"; fi
  [ -e "$REQUESTS/request" ] || [ -L "$REQUESTS/request" ] || exit 0
  fresh=no
  if [ -e "$REQUESTS/fresh" ] || [ -L "$REQUESTS/fresh" ]; then fresh=yes; fi
  op=""
  kind=""
  claim_request
  claimed=$?
  case "$claimed" in
    0)
      request=$(read_operation "$CLAIMED/current")
      op=${request%%:*}
      case "$request" in *:*) kind=${request#*:} ;; esac
      ;;
    1) return ;;
    *) rm -rf -- "$REQUESTS/request" ;;
  esac
  rm -rf -- "$REQUESTS/fresh"
  if [ "$claimed" = 0 ]; then
    if [ -z "$op" ]; then
      rm -f -- "$CLAIMED/current"
    elif [ -e "$CLAIMED/$op" ] || [ "$op" = "$(status_value last op)" ]; then
      rm -f -- "$CLAIMED/current"
      write_receipt "$op" rejected reason=reused || true
      return
    else
      mv -T -- "$CLAIMED/current" "$CLAIMED/$op" || return
      prune_claimed
    fi
  fi
  if [ "$kind" = probe ]; then
    [ -n "$op" ] && answer_probe "$op"
    return
  fi
  # The receipt comes before any work, and is not optional: without it nothing runs, and the server keeps its hold.
  # An accepted receipt never ends that hold; a rejected one, an idle answer to a probe, or a final report does.
  if [ -n "$op" ]; then
    write_receipt "$op" accepted || return
  fi
  run=$(($(number "$(status_value last run)") + 1))
  ran=$(number "$(status_value last ran)")
  since=$(($(date +%s) - $(number "$(status_value last at)")))
  if [ "$since" -lt "$QUIET_S" ]; then sleep $((QUIET_S - since)); fi
  now=$(date +%s)
  version=""
  detail=""
  report=""
  done_with() {
    set -- "run=$run" state=done "result=$1" "at=$(date +%s)" "ran=$ran" ${version:+"version=$version"} ${detail:+"detail=$detail"} ${op:+"op=$op"}
    if [ -n "$report" ]; then
      while IFS= read -r field; do
        case "$field" in
          needed=* | free=* | created=* | size=* | offer=* | storage=* | removed=yes) set -- "$@" "$field" ;;
        esac
      done <"$report"
      rm -f "$report"
    fi
    write_status last "$@"
  }
  if held; then done_with held; return; fi
  problem=$(folder_problem)
  if [ -n "$problem" ]; then detail=${problem#* }; done_with unsafe; return; fi
  image=$(server_image)
  if [ "$(released)" != yes ]; then done_with unreleased; return; fi
  if [ ! -f "$UPDATER" ] || [ ! -f "$DIR/update.sh" ] || [ -L "$DIR/update.sh" ]; then done_with no-updater; return; fi
  if ! same_updater; then done_with stale; return; fi
  ask_target() { SEIRA_UPDATE_BY_RUNNER=1 bash "$UPDATER" --dir "$DIR" --print-target </dev/null 2>/dev/null 9>&-; }
  target=""
  # Nothing to do a moment ago, on the same image: the same answer, without asking GitHub or the registry again; when the
  # server knows of a newer version, only GitHub is asked whether the stable image is still the same.
  if [ "$(state_value idle image)" = "$image" ] && [ $((now - $(number "$(state_value idle at)"))) -lt "$IDLE_S" ]; then
    if [ "$fresh" = yes ]; then target=$(ask_target) || { done_with refused; return; }; fi
    if [ "$fresh" = no ] || [ "${target% *}" = "$(state_value idle target)" ]; then
      version=$(state_value idle version)
      done_with updated
      return
    fi
  fi
  if [ $((now - ran)) -lt "$GAP_S" ]; then done_with too-soon; return; fi
  [ -n "$target" ] || target=$(ask_target) || { done_with refused; return; }
  version=${target##* }
  if [ "$(state_value blocked image)" = "$image" ] && [ "$(state_value blocked target)" = "${target% *}" ]; then done_with not-retried; return; fi
  cleanup=""
  previous_op=""
  expires=0
  report=$(mktemp "$STATE/.space.XXXXXX") || { done_with refused; return; }
  if [ -n "$kind" ]; then
    previous_op=$(status_value last op)
    expires=$(($(number "$(status_value last at)") + 900))
    if [ "$kind" = invalid ] || [ -z "$previous_op" ] || [ "$(status_value last state)" != done ] ||
       [ "$(status_value last result)" != no-room ] || [ "$(status_value last version)" != "$version" ] ||
       [ "$kind" != "cleanup=$(status_value last offer)" ] || [ "$since" -lt 0 ] || [ "$now" -ge "$expires" ]; then
      echo storage=changed >"$report"
      done_with refused
      return
    fi
    cleanup=${kind#cleanup=}
  fi
  write_status last "run=$run" state=running "at=$now" "ran=$ran" "version=$version" ${op:+"op=$op"} || return
  before=$(server_mark)
  code=0
  SEIRA_UPDATE_BY_RUNNER=1 SEIRA_UPDATE_OP="$op" SEIRA_UPDATE_PREVIOUS_OP="$previous_op" SEIRA_UPDATE_CLEANUP="$cleanup" \
    SEIRA_UPDATE_REPORT="$report" SEIRA_UPDATE_EXPIRES="$expires" bash "$UPDATER" --dir "$DIR" </dev/null 9>&- || code=$?
  if [ -z "$before" ] || [ "$before" != "$(server_mark)" ]; then ran=$now; fi
  rm -f "$IDLE"
  if [ "$code" = 0 ] && [ "$ran" != "$now" ]; then printf '%s\n' "image=$image" "at=$now" "target=${target% *}" "version=$version" | place "$IDLE" 600; fi
  if [ "$code" = 1 ]; then printf '%s\n' "image=$image" "target=${target% *}" | place "$BLOCKED" 600; fi
  if [ "$code" = 0 ] && [ "$ran" = "$now" ]; then rm -f "$BLOCKED"; fi
  done_with "$(result_of "$code")"
}

need_root() {
  [ "$(id -u)" = 0 ] || fail "Run this as root: sudo $0 $*"
}

layout_of() {
  if [ -f "$DIR/compose.yaml" ] && grep -qF "$INSTALLER_MARK" "$DIR/compose.yaml"; then echo installer
  elif [ -f "$DIR/compose.yaml" ] || [ -f "$DIR/docker-compose.yml" ]; then echo compose
  fi
}

# The checkout's own Compose file stays as git has it: the two folders go in Compose's override file beside it.
override_file() {
  if [ -f "$DIR/compose.yaml" ]; then echo "$DIR/compose.override.yaml"; else echo "$DIR/docker-compose.override.yml"; fi
}

check_override() {
  file=$(override_file)
  [ ! -L "$file" ] || fail "$file is a link, so it was left alone."
  if [ -f "$file" ] && ! grep -qF "$OVERRIDE_MARK" "$file"; then
    fail "$file is yours, so it was left alone. Add this to its seira service, then run this again:
    volumes:
      - $REQUESTS:$IN_CONTAINER/request
      - $STATUS:$IN_CONTAINER/status:ro"
  fi
  if grep -q '^COMPOSE_FILE=' "$DIR/.env" 2>/dev/null; then
    fail "$DIR/.env names its Compose files (COMPOSE_FILE), so Compose would not read $file. Add $(basename "$file") to COMPOSE_FILE, then run this again."
  fi
}

write_override() {
  place "$(override_file)" 644 <<OVERRIDE
$OVERRIDE_MARK: the Update server button's two folders, the request one the server writes to and the status one
# it reads. update-runner.sh --remove takes this file away.
services:
  seira:
    volumes:
      - $REQUESTS:$IN_CONTAINER/request
      - $STATUS:$IN_CONTAINER/status:ro
OVERRIDE
}

# The user and group that own the server's /data on the host, as numbers: the container runs as them.
data_owner() {
  cid=$( (cd "$DIR" && docker compose ps -aq seira) 2>/dev/null | head -n 1)
  [ -n "$cid" ] || return 0
  source=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$cid" 2>/dev/null)
  [ -n "$source" ] || return 0
  stat -c '%u:%g' "$source" 2>/dev/null || stat -f '%u:%g' "$source" 2>/dev/null
}

# SECURITY: in a checkout the folder's owner can change what root runs here (its Compose files and .env decide what
# `docker compose up` starts). Fine when that owner is root or may run Docker already; anyone else, only when asked.
check_owner() {
  problem=$(folder_problem)
  where=${problem#* }
  case "$problem" in
    owner*) fail "${where% * *} (${where#* }) belongs to someone who cannot run Docker. Whoever owns it can change what root runs when the app asks for an update (its Compose files and .env decide what docker compose up starts). Move it to a folder root owns, or run this again with --trust-folder-owner if that is what you want." ;;
    writable*) fail "${where% * *} (${where#* }) can be changed by someone other than root and the owner of $DIR, who could then change what root runs when the app asks for an update. Make it writable by its owner only (chmod go-w ${where% * *}), then run this again." ;;
  esac
}

setting() { # name, then the unit that keeps it, or nothing for root's environment now
  if [ -n "$2" ]; then
    sed -n 's/^Environment=//p' "$2" | tr ' "' '\n\n' | sed -n "s/^$1=//p" | head -n 1
  else
    printenv "$1" || true
  fi
}

# SECURITY: update.sh's own lock and journal. While this sets the button up and restarts the server, no update stops the
# server to copy its data, and the button is never set up over an unfinished update. update.sh holds the lock itself
# when it runs --install. A lock with no process id yet is being taken, unless it is more than a minute old. The flock on
# .update, which update.sh takes too, lets one process at a time take the lock or take over one left behind.
hold_update_lock() {
  lock="$DIR/.update/lock"
  [ "$(cat "$lock/pid" 2>/dev/null)" != "$PPID" ] || return 0
  [ ! -L "$DIR/.update" ] || fail "$DIR/.update is a link, so it was left alone."
  if [ ! -d "$DIR/.update" ]; then
    mkdir -m 700 "$DIR/.update" && chown "$(stat -c '%u:%g' "$DIR" 2>/dev/null || stat -f '%u:%g' "$DIR")" "$DIR/.update" ||
      fail "Could not make $DIR/.update."
  fi
  can_recover=no
  if command -v flock >/dev/null 2>&1; then
    exec 8<"$DIR/.update" && flock -w 10 8 || fail "An update is starting in $DIR. Wait for it to finish, then run this again."
    can_recover=yes
  fi
  if ! mkdir "$lock" 2>/dev/null; then
    other=$(cat "$lock/pid" 2>/dev/null)
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
      fail "An update is running in $DIR (process $other). Wait for it to finish, then run this again."
    fi
    if [ -z "$other" ] && [ -z "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
      fail "An update is starting in $DIR. Wait for it to finish, then run this again."
    fi
    [ "$can_recover" = yes ] || fail "Cannot recover the update lock without flock. Install flock and try again."
    rm -rf "$lock"
    mkdir "$lock" 2>/dev/null || fail "An update took the lock in $lock just now. Wait for it to finish, then run this again."
  fi
  trap 'rm -rf "$lock"' EXIT
  echo $$ >"$lock/pid"
  exec 8<&-
  [ ! -e "$DIR/.update/journal" ] || fail "An earlier update did not finish, so the button was not set up. Run ./update.sh first: it finishes or undoes that update. Then run this again."
}

install_button() {
  need_root --install
  saved=""
  if [ "$KEEP_SETTINGS" = yes ]; then
    if [ "$(state_value trust dir)" = "$DIR" ]; then TRUST_OWNER=yes; fi
    if [ -f "$SYSTEMD_DIR/$UNIT.service" ]; then saved="$SYSTEMD_DIR/$UNIT.service"; fi
  fi
  if ! command -v systemctl >/dev/null 2>&1 || [ ! -d "$SYSTEMD_DIR" ]; then
    fail "This server has no systemd, so the app cannot update it. Update it here instead: cd $DIR && sudo ./update.sh"
  fi
  [ -f "$DIR/update.sh" ] || fail "There is no update.sh in $DIR. Get it first (git pull, or run the installer again)."
  layout=$(layout_of)
  [ -n "$layout" ] || fail "There is no compose.yaml or docker-compose.yml in $DIR. Name the install's folder: --dir PATH"
  [ "$layout" = installer ] || check_override
  check_owner
  other=$(status_value runner dir)
  if [ -n "$other" ] && [ "$other" != "$DIR" ]; then
    fail "This server's button already updates $other: one install per server. To move it: sudo $0 --remove --dir $other, then run this again."
  fi
  [ -n "$USER_IDS" ] || USER_IDS=$(data_owner)
  case "$USER_IDS" in
    *[!0-9:]* | : | :* | *: | *:*:* | "") fail "Could not tell who owns the server's data. Start it first (docker compose up -d), or name the owner: --user UID:GID" ;;
  esac
  hold_update_lock
  [ ! -L "$STATE" ] || fail "$STATE is a link, so it was left alone."
  install -d -m 0755 -o 0 -g 0 "$STATE" "$STATUS"
  install -d -m 0700 -o "${USER_IDS%%:*}" -g "${USER_IDS##*:}" "$REQUESTS"
  install -d -m 0755 "$SBIN_DIR"
  # Root's own copies: a checkout's folder is its owner's, so what root runs never comes from it at the time of a run.
  place "$UPDATER" 755 <"$DIR/update.sh"
  place "$SBIN_DIR/$RUNNER" 755 <"$0"
  # Root's own settings, never anything the server writes.
  extra=""
  for name in SEIRA_STABLE_URL SEIRA_NEWEST_URL SEIRA_UPDATE_SOURCE SEIRA_UPDATE_WAIT_S SEIRA_RUNNER_GAP_S SEIRA_RUNNER_QUIET_S SEIRA_RUNNER_IDLE_S; do
    value=$(setting "$name" "$saved")
    case "$value" in '' | *[!A-Za-z0-9:/._-]*) ;; *) extra="$extra $name=$value" ;; esac
  done
  place "$SYSTEMD_DIR/$UNIT.path" 644 <<UNIT
[Unit]
Description=Runs Seira's update.sh when the server asks (Settings, Update server)

[Path]
PathExists=$REQUESTS/request
PathChanged=$POLICY
PathChanged=$DIR/.env

[Install]
WantedBy=multi-user.target
UNIT
  place "$SYSTEMD_DIR/$UNIT.service" 644 <<UNIT
[Unit]
Description=Seira's update.sh for $DIR, asked for from the app

[Service]
Type=oneshot
Environment=HOME=/root SEIRA_INSTALL_DIR=$DIR$extra
ExecStart=$SBIN_DIR/$RUNNER
TimeoutStartSec=4h
UNIT
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now "$UNIT.path" >/dev/null 2>&1 || fail "systemd did not switch on $UNIT.path. See: systemctl status $UNIT.path"
  [ "$layout" = installer ] || write_override
  [ -f "$STATUS/last" ] || write_status last run=0 state=done result=updated at=0 ran=0 || exit 1
  rm -f "$BLOCKED" "$IDLE"
  if [ "$TRUST_OWNER" = yes ]; then
    place "$TRUST" 600 <<TRUST
dir=$DIR
TRUST
  else
    rm -f "$TRUST"
  fi
  write_runner "$layout" || fail "The app cannot see the button until $STATUS/runner is written. Run this again."
  if [ "$RESTART" = yes ]; then
    say "Restarting the server so it sees the button's folders..."
    (cd "$DIR" && docker compose up -d --no-build) >/dev/null || fail "docker compose up -d did not finish. Run it in $DIR."
  fi
  say "The app can update this server now: Settings, Updates, Update server. After a git pull, run this again so it uses the new update.sh. To take the button away: sudo $0 --remove"
}

remove_button() {
  need_root --remove
  other=$(status_value runner dir)
  if [ -n "$other" ] && [ "$other" != "$DIR" ]; then
    fail "This server's button updates $other, not $DIR, so nothing was removed. To remove it: sudo $0 --remove --dir $other"
  fi
  if command -v systemctl >/dev/null 2>&1; then systemctl disable --now "$UNIT.path" >/dev/null 2>&1 || true; fi
  rm -f "$SYSTEMD_DIR/$UNIT.path" "$SYSTEMD_DIR/$UNIT.service" "$SBIN_DIR/$RUNNER"
  if command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload >/dev/null 2>&1 || true; fi
  for file in "$DIR/compose.override.yaml" "$DIR/docker-compose.override.yml"; do
    if [ -f "$file" ] && [ ! -L "$file" ] && grep -qF "$OVERRIDE_MARK" "$file"; then rm -f "$file"; fi
  done
  if [ ! -L "$STATE" ]; then rm -rf -- "$STATE"; fi
  say "The app no longer updates this server. Update it here: cd $DIR && sudo ./update.sh"
}

case "$MODE" in
  install) install_button ;;
  remove) remove_button ;;
  *) run_requested ;;
esac
