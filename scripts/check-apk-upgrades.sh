#!/usr/bin/env bash
# Compare published APKs with the signed candidate without installing them.
set -euo pipefail
bt="$ANDROID_HOME/build-tools/34.0.0"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cert() {
  "$bt/apksigner" verify --print-certs "$1" | sed -nE 's/.*certificate SHA-256 digest: ([[:xdigit:]]{64})$/\1/p' | sort -u
}
version() {
  "$bt/aapt" dump badging "$1" | sed -nE "s/^package: name='local.hub.mobile' versionCode='([0-9]+)' versionName='$2' .*/\1/p"
}
current=$(node -p "require('./package.json').version")
new=$(version "$1" "${current//./[.]}")
[[ "$new" =~ ^[0-9]+$ && $(cert "$1") == "$ANDROID_SIGNING_CERT_SHA256" ]]
for old in 0.9.{1,2,3,4,9,10,11} 1.0.0; do
  name="Hub-$old-android-arm64.apk"
  file="$tmp/$name"
  curl -fsSL --retry 3 "https://github.com/chadgpttop666/HUB/releases/download/v$old/$name" -o "$file"
  hash=$(jq -er --arg name "$name" '.[$name]' scripts/upgrade-checksums.json)
  echo "$hash  $file" | sha256sum --check
  code=$(version "$file" "${old//./[.]}")
  [[ "$code" =~ ^[0-9]+$ && "$code" -lt "$new" && $(cert "$file") == "$ANDROID_SIGNING_CERT_SHA256" ]]
  echo "$old ($code) → $current ($new) · совпали пакет и сертификат"
done
