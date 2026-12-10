#!/usr/bin/env bash
# The move of a server installed by Seira v0.1.181 (deploy/install.sh of that tag: its folder, Compose project,
# settings and update runner under the earlier names) to the current layout, by this checkout's installer, on a stock
# Ubuntu 24.04 host with Docker and systemd that nothing else uses. The earlier install's own update.sh brings the
# server to the newest release first; the move then keeps that version. Afterwards the server must answer as Seira
# over HTTPS, from /opt/seira, with the same admin and data, and nothing under the earlier names may run or stay on.
# The name ends in .internal, for which Caddy issues a certificate of its own CA at once. This host trusts that CA, so
# the installer's own HTTPS check passes. Both installers run without the bots' sandbox: it loads AppArmor profiles
# into the host's kernel.
#   OUT=<evidence folder> bash deploy/e2e/migrate.sh
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${OUT:-$(mktemp -d)}
mkdir -p "$OUT"
DOMAIN=migrate-e2e.internal
ADMIN=admin@example.com
OLD_TAG=v0.1.181
# The earlier name, and the prefix of the earlier settings.
OLD=openmausbot
OLD_PREFIX=OMB_
OLD_DIR=/opt/$OLD
DIR=/opt/seira
MARKER=migrate-e2e-marker

as_root() { sudo "$@"; }
step() { printf '\n== %s\n' "$*"; }
fail() {
  printf 'FAILED: %s\n' "$*" >&2
  for folder in "$DIR" "$OLD_DIR"; do
    if [ -f "$folder/compose.yaml" ]; then (cd "$folder" && sudo docker compose logs --tail 80) >"$OUT/compose-$(basename "$folder").log" 2>&1 || true; fi
  done
  as_root docker ps -a >"$OUT/containers.txt" 2>&1 || true
  exit 1
}
contains() { # file words what
  grep -qF -- "$2" "$1" || fail "$3: $(tail -n 20 "$1")"
}
health() { # the health answer over HTTPS, checked against the CA this host trusts
  curl -fsS --max-time 10 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/api/health" 2>/dev/null || true
}

step "the installer of $OLD_TAG, from that tag"
OLD_SOURCE=$(mktemp -d)
git -C "$ROOT" rev-parse -q --verify "refs/tags/$OLD_TAG" >/dev/null || fail "this checkout has no tag $OLD_TAG; run: git fetch --tags"
git -C "$ROOT" archive "$OLD_TAG" deploy connector | tar -x -C "$OLD_SOURCE"
[ ! -e "$DIR" ] || fail "$DIR is there already; this script needs a host that nothing else uses"
[ ! -e "$OLD_DIR" ] || fail "$OLD_DIR is there already; this script needs a host that nothing else uses"

step "install $OLD_TAG as that tag's installer does it; it stops at the certificate of a made-up name"
status=0
as_root env "${OLD_PREFIX}INSTALL_SKIP_DNS=1" "${OLD_PREFIX}INSTALL_HTTPS_WAIT_S=20" "${OLD_PREFIX}INSTALL_IMAGE=ghcr.io/seira-bot/seira:$OLD_TAG" \
  "${OLD_PREFIX}INSTALL_SOURCE=file://$OLD_SOURCE" sh "$OLD_SOURCE/deploy/install.sh" --domain "$DOMAIN" --email "$ADMIN" --no-sandbox \
  >"$OUT/old-install.txt" 2>&1 || status=$?
cat "$OUT/old-install.txt"
[ "$status" = 0 ] || [ "$status" = 1 ] || fail "the $OLD_TAG install exited $status"
if [ "$status" = 1 ]; then
  contains "$OUT/old-install.txt" "Seira is running, but https://$DOMAIN did not answer within 20 seconds" "the $OLD_TAG install stopped before its server ran"
fi
sudo grep -qx "name: $OLD" "$OLD_DIR/compose.yaml" || fail "the $OLD_TAG install did not write its Compose project"
sudo grep -qx "${OLD_PREFIX}IMAGE=ghcr.io/seira-bot/seira:$OLD_TAG" "$OLD_DIR/.env" || fail "the $OLD_TAG install did not pin $OLD_TAG"
sudo sh -c "echo '$OLD_TAG' > '$OLD_DIR/data/$MARKER'"

step "this host trusts the CA of the earlier Caddy, which moves with the folder"
root_crt="$OLD_DIR/caddy/data/caddy/pki/authorities/local/root.crt"
for _ in $(seq 1 30); do sudo test -s "$root_crt" && break; sleep 2; done
sudo test -s "$root_crt" || fail "Caddy made no CA of its own"
sudo cp "$root_crt" /usr/local/share/ca-certificates/migrate-e2e-caddy.crt
sudo update-ca-certificates >/dev/null
for _ in $(seq 1 30); do health | grep -q "$OLD" && break; sleep 2; done
health | grep -q "$OLD" || fail "the $OLD_TAG server does not answer over HTTPS"
sudo systemctl is-enabled --quiet "$OLD-update.path" || fail "the $OLD_TAG install did not add its update runner"

step "the checks of this checkout's installer find the earlier install, and change nothing"
status=0
as_root env SEIRA_INSTALL_SKIP_DNS=1 SEIRA_INSTALL_SOURCE="file://$ROOT" sh "$ROOT/deploy/install.sh" --check --no-sandbox \
  >"$OUT/check.txt" 2>&1 || status=$?
cat "$OUT/check.txt"
[ "$status" = 0 ] || fail "--check exited $status"
contains "$OUT/check.txt" "  ok    ports 80 and 443: held by this install" "--check did not count the earlier server's ports as its own"
contains "$OUT/check.txt" "An earlier Seira is installed in $OLD_DIR. The install command moves it to $DIR" "--check did not name the earlier install"
[ ! -e "$DIR" ] || fail "--check made $DIR"

step "the newest release, read once here with this job's token"
# The earlier update.sh asks api.github.com for the newest release without a token. A shared CI address often has no
# anonymous requests left (HTTP 403), and then update.sh stops with exit code 4. This reads the same answer once, with
# GH_TOKEN when the job has one, and hands it to update.sh as a file through its own NEWEST_URL setting (earlier prefix).
NEWEST_JSON="$OUT/newest-release.json"
auth=()
[ -z "${GH_TOKEN:-}" ] || auth=(-H "Authorization: Bearer $GH_TOKEN")
curl -fsSL --max-time 20 --retry 4 --retry-delay 5 --retry-all-errors "${auth[@]}" -H "Accept: application/vnd.github+json" \
  -o "$NEWEST_JSON" https://api.github.com/repos/seira-bot/seira/releases/latest || fail "could not read the newest release from api.github.com"
grep -Eq '"tag_name": *"v[0-9]' "$NEWEST_JSON" || fail "the newest release names no version: $(head -c 300 "$NEWEST_JSON")"
echo "newest release: $(sed -n 's/.*"tag_name": *"\(v[0-9][0-9.]*\)".*/\1/p' "$NEWEST_JSON" | head -n 1)"

step "the install command updates the earlier server with its own update.sh, then moves it"
status=0
as_root env "${OLD_PREFIX}NEWEST_URL=file://$NEWEST_JSON" SEIRA_INSTALL_SKIP_DNS=1 SEIRA_INSTALL_HTTPS_WAIT_S=120 SEIRA_INSTALL_SOURCE="file://$ROOT" sh "$ROOT/deploy/install.sh" --no-sandbox \
  >"$OUT/move.txt" 2>&1 || status=$?
cat "$OUT/move.txt"
[ "$status" = 0 ] || fail "the move exited $status"
contains "$OUT/move.txt" "its own update.sh updates it first" "the move did not update the earlier server first"
contains "$OUT/move.txt" "The earlier Seira now runs from $DIR, with its data, settings and HTTPS certificates." "the move did not finish"
contains "$OUT/move.txt" "Seira is running at https://$DOMAIN" "the move did not end with the address"

step "the server answers as Seira over HTTPS, from $DIR, with the same admin and data"
answer=$(health)
echo "health: $answer"
printf '%s' "$answer" | grep -q '"app":"seira"' || fail "the server does not answer as Seira over HTTPS"
[ ! -e "$OLD_DIR" ] || fail "$OLD_DIR is still there"
[ "$(sudo cat "$DIR/data/$MARKER")" = "$OLD_TAG" ] || fail "the data did not move with the server"
sudo test -d "$DIR/data/.seira" || fail "the server did not take its data folder under the current name"
sudo grep -qx "SEIRA_SIGNIN_EMAILS=$ADMIN" "$DIR/.env" || fail "the admin's sign-in email did not move"
sudo grep -q "^$OLD_PREFIX" "$DIR/.env" && fail "a setting kept its earlier name: $(sudo grep "^$OLD_PREFIX" "$DIR/.env")"
sudo grep -qx "name: seira" "$DIR/compose.yaml" || fail "the server does not run as the Compose project seira"
[ "$(sudo stat -c %a "$DIR/.before-seira")" = 700 ] || fail "the copy of the earlier files is open to others"
sudo test -f "$DIR/.before-seira/compose.yaml" || fail "the earlier Compose file was not kept"

step "nothing under the earlier names runs or stays on"
[ -z "$(sudo docker ps -aq --filter "label=com.docker.compose.project=$OLD")" ] || fail "a container of the earlier project is left: $(sudo docker ps -a --filter "label=com.docker.compose.project=$OLD")"
[ -z "$(sudo docker volume ls -q --filter "name=${OLD}_edge")" ] || fail "the earlier socket volume is left"
for path in "/etc/systemd/system/$OLD-update.path" "/etc/systemd/system/$OLD-update.service" "/usr/local/sbin/$OLD-update-runner" "/var/lib/$OLD-update"; do
  sudo test ! -e "$path" || fail "$path is left"
done
[ -z "$(systemctl list-units --all --plain --no-legend "$OLD*" 2>/dev/null)" ] || fail "an earlier unit is still loaded: $(systemctl list-units --all --plain --no-legend "$OLD*")"
sudo systemctl is-enabled --quiet seira-update.path || fail "the current update runner is not on"

echo
echo "PASSED: the $OLD_TAG install runs as Seira from $DIR. Evidence: $OUT"
