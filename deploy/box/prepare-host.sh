#!/bin/sh
set -eu

# Installs the two files the bots' sandbox needs on the Docker host itself (apparmor_parser loads policy into the
# host kernel; a container cannot do that for its own host). deploy/install.sh's fetch_sandbox() downloads both into
# $SEIRA_PROFILES_DIR before calling this script, then layers compose.box.yaml onto compose.yaml so the `seira`
# service starts with a security_opt naming the AppArmor profile and the seccomp profile installed here. By the time
# this script runs, install.sh's own --check has already confirmed AppArmor and apparmor_parser are present.

PROFILES_DIR=${SEIRA_PROFILES_DIR:?set SEIRA_PROFILES_DIR to the folder holding the fetched profiles}
SECCOMP_SRC="$PROFILES_DIR/seccomp-seira-home.json"
APPARMOR_SRC="$PROFILES_DIR/seira-home-narrow.apparmor"
SECCOMP_DST=/etc/seira/seccomp-seira-home.json
APPARMOR_DST=/etc/apparmor.d/seira-home-narrow

[ -f "$SECCOMP_SRC" ] || { echo "Missing $SECCOMP_SRC" >&2; exit 1; }
[ -f "$APPARMOR_SRC" ] || { echo "Missing $APPARMOR_SRC" >&2; exit 1; }

mkdir -p /etc/seira
install -o root -g root -m 0644 -- "$SECCOMP_SRC" "$SECCOMP_DST"

# An earlier version installed this profile under another name; unload and remove it before loading the current one.
if [ -f /etc/apparmor.d/openmausbot-home-narrow ]; then
  apparmor_parser -R /etc/apparmor.d/openmausbot-home-narrow 2>/dev/null || true
  rm -f -- /etc/apparmor.d/openmausbot-home-narrow
fi
install -o root -g root -m 0644 -- "$APPARMOR_SRC" "$APPARMOR_DST"
# Replace only our profile: reloading every profile, or weakening the global restriction, would change the
# security settings of unrelated applications on this host.
apparmor_parser -r "$APPARMOR_DST"
