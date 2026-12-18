#!/usr/bin/env bash
# До 1.1.0 включительно пакет другой. С 1.2.1 нужны те же пакет и ключ.
set -euo pipefail
bt="$ANDROID_HOME/build-tools/34.0.0"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
legacy_cert=3a11e27832b41b74f597ec6957ca1ff984e672faf80542620eda7c2c9b697470
cert() {
  "$bt/apksigner" verify --print-certs "$1" | sed -nE 's/.*certificate SHA-256 digest: ([[:xdigit:]]{64})$/\1/p' | sort -u
}
version() {
  local data
  data=$("$bt/aapt" dump badging "$1")
  grep -Fq "package: name='$2' " <<< "$data" || return 1
  grep -Fq " versionName='$3'" <<< "$data" || return 1
  sed -nE "s/^package: .*versionCode='([0-9]+)'.*/\\1/p" <<< "$data"
}
current=$(node -p "require('./package.json').version")
new=$(version "$1" local.hub.mobile2 "$current")
[[ "$new" =~ ^[0-9]+$ && $(cert "$1") == "$ANDROID_SIGNING_CERT_SHA256" && "$ANDROID_SIGNING_CERT_SHA256" != "$legacy_cert" ]]
authorities() {
  "$bt/aapt" dump xmltree "$1" AndroidManifest.xml | sed -nE 's/.*android:authorities[^=]*="([^"]+)".*/\1/p' | tr ';' '\n' | sort -u
}
authorities "$1" > "$tmp/providers"
grep -Fxq local.hub.mobile2.update-files "$tmp/providers"
for old in 0.9.{1,2,3,4,9,10,11} 1.0.0 1.1.0 1.2.1; do
  if [[ "$old" == "$current" ]]; then continue; fi
  name="Hub-$old-android-arm64.apk"
  file="$tmp/$name"
  hash=$(jq -er --arg name "$name" '.[$name]' scripts/upgrade-checksums.json)
  curl -fsSL --retry 3 "https://github.com/chadgpttop666/HUB/releases/download/v$old/$name" -o "$file"
  echo "$hash  $file" | sha256sum --check
  if [[ "$old" == 1.2.1 ]]; then
    code=$(version "$file" local.hub.mobile2 "$old")
    [[ "$code" =~ ^[0-9]+$ && "$code" -lt "$new" && $(cert "$file") == "$ANDROID_SIGNING_CERT_SHA256" ]]
    echo "$old → $current · совпали пакет и сертификат"
  else
    code=$(version "$file" local.hub.mobile "$old")
    [[ "$code" =~ ^[0-9]+$ && "$code" -lt "$new" && $(cert "$file") == "$legacy_cert" ]]
    authorities "$file" > "$tmp/old-providers"
    [[ -z $(comm -12 "$tmp/providers" "$tmp/old-providers") ]]
    echo "$old и $current · разные пакеты и сертификаты, адреса провайдеров не пересекаются"
  fi
done
