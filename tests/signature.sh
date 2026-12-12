#!/usr/bin/env bash
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
openssl genpkey -algorithm Ed25519 -out "$dir/test.pem"
HUB_UPDATE_PUBLIC_KEY=$(openssl pkey -in "$dir/test.pem" -pubout -outform DER | tail -c 32 | base64)
export HUB_UPDATE_PUBLIC_KEY
for suffix in android-arm64.apk windows-x64-setup.exe; do
  file="$dir/Hub-0.9.9-$suffix"
  printf sample > "$file"
  bash scripts/sign-hub-update.sh "$dir/test.pem" "$file"
  bash scripts/verify-hub-update.sh "$file"
  printf broken > "$file"
  if bash scripts/verify-hub-update.sh "$file" >/dev/null; then exit 1; fi
done
