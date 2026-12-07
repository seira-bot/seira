#!/bin/sh
# Prepares this host for the bots' sandbox: puts the seccomp profile in /etc/seira and the AppArmor profile in
# /etc/apparmor.d, and loads the second. deploy/install.sh runs it as root, with SEIRA_PROFILES_DIR naming the folder that
# holds the two files from connector/profiles/. It is safe to run again: it replaces both files and loads the profile
# again. It changes only those two paths (and /etc/seira, if missing), and it never removes anything.
set -eu

SECCOMP=seccomp-seira-home.json
PROFILE=seira-home-narrow
ETC_DIR="${SEIRA_ETC_DIR:-/etc/seira}"
APPARMOR_DIR="${SEIRA_APPARMOR_DIR:-/etc/apparmor.d}"
FROM="${SEIRA_PROFILES_DIR:?SEIRA_PROFILES_DIR must name the folder with the two profiles}"

die() {
  echo "prepare-host: $*" >&2
  exit 1
}

[ -s "$FROM/$SECCOMP" ] || die "$FROM/$SECCOMP is missing or empty."
[ -s "$FROM/$PROFILE.apparmor" ] || die "$FROM/$PROFILE.apparmor is missing or empty."
command -v apparmor_parser >/dev/null 2>&1 || die "AppArmor's tools are missing. Run: sudo apt-get install -y apparmor"

# Put a file in place in one step, so a reader never sees half of it.
place() { # from, to
  tmp=$(mktemp "$2.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  cat "$1" >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$2"
  trap - EXIT
}

install -d -m 0755 "$ETC_DIR"
place "$FROM/$SECCOMP" "$ETC_DIR/$SECCOMP"
place "$FROM/$PROFILE.apparmor" "$APPARMOR_DIR/$PROFILE"

apparmor_parser -r -W "$APPARMOR_DIR/$PROFILE" || die "AppArmor refused the sandbox's profile (its message is above)."
if [ -r /sys/kernel/security/apparmor/profiles ] && ! grep -q "^$PROFILE " /sys/kernel/security/apparmor/profiles; then
  die "AppArmor did not load the sandbox's profile. Restart this server and run this again."
fi
echo "prepare-host: the sandbox's profiles are in place ($ETC_DIR/$SECCOMP, $APPARMOR_DIR/$PROFILE)."
