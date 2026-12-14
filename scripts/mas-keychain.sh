#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?}"
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == macOS ]]
case "${1:-}" in
  clean)
    for phase in dev store; do
      file="$RUNNER_TEMP/seira-$phase.keychain-db"
      if [[ -f "$file" ]]; then security delete-keychain "$file"; fi
      rm -f "$RUNNER_TEMP/$phase.provisionprofile"
    done
    exit 0
    ;;
  dev) profile=${MAS_DEV_PROFILE:?} ;;
  store) profile=${MAS_STORE_PROFILE:?} ;;
  *) exit 2 ;;
esac
keychain="$RUNNER_TEMP/seira-$1.keychain-db"
password="$(uuidgen)"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
identity="$(mktemp "$RUNNER_TEMP/mas.XXXXXX")"
trap 'rm -f "$identity"' EXIT
import_identity() {
  printf '%s' "$1" | base64 --decode > "$identity"
  security import "$identity" -P "${MAS_P12_PASSWORD:?}" -T /usr/bin/codesign -T /usr/bin/productbuild -f pkcs12 -k "$keychain"
}
if [[ "$1" == dev ]]; then
  import_identity "${MAS_DEV_P12:?}"
else
  import_identity "${MAS_STORE_P12:?}"
  import_identity "${MAS_INSTALLER_P12:?}"
fi
security set-key-partition-list -S apple-tool:,apple: -k "$password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" login.keychain
printf '%s' "$profile" | base64 --decode > "$RUNNER_TEMP/$1.provisionprofile"
security cms -D -i "$RUNNER_TEMP/$1.provisionprofile" >/dev/null
