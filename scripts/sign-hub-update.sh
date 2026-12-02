#!/usr/bin/env bash
# Run on the independent signer. Arguments: private Ed25519 PEM, installer.
set -euo pipefail
key=${1:?Requires an Ed25519 private key path}
file=${2:?Requires a Windows installer or Android APK}
name=${file##*/}
if [[ ! $name =~ ^Hub-([0-9]+\.[0-9]+\.[0-9]+)-(windows-x64-setup\.exe|android-arm64\.apk)$ ]]; then
  echo "Unexpected release filename" >&2
  exit 1
fi
version=${BASH_REMATCH[1]}
digest=$(sha256sum -- "$file")
digest=${digest%% *}
size=$(wc -c < "$file")
description=$(mktemp)
trap 'rm -f -- "$description"' EXIT
printf 'HUB-update-v1\n%s\n%s\n%s\n%s\n' "$version" "$name" "$size" "$digest" > "$description"
openssl pkeyutl -sign -inkey "$key" -rawin -in "$description" -out "$file.sig"
