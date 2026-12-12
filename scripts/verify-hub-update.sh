#!/usr/bin/env bash
# Verify a detached HUB signature using the same public key as the app.
set -euo pipefail
file=${1:?Requires a Windows installer or Android APK}
name=${file##*/}
[[ $name =~ ^Hub-([0-9]+\.[0-9]+\.[0-9]+)-(windows-x64-setup\.exe|android-arm64\.apk)$ ]] || exit 1
version=${BASH_REMATCH[1]}
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
printf '%s' "${HUB_UPDATE_PUBLIC_KEY:?Expected a base64 public key}" | base64 -d > "$dir/key"
[[ $(wc -c < "$dir/key") == 32 && $(wc -c < "$file.sig") == 64 ]] || exit 1
printf '\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00' > "$dir/key.der"
cat "$dir/key" >> "$dir/key.der"
digest=$(sha256sum -- "$file")
printf 'HUB-update-v1\n%s\n%s\n%s\n%s\n' "$version" "$name" "$(wc -c < "$file")" "${digest%% *}" > "$dir/message"
openssl pkeyutl -verify -pubin -keyform DER -inkey "$dir/key.der" -rawin -in "$dir/message" -sigfile "$file.sig"
