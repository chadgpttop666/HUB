#!/usr/bin/env bash
# Постоянный ключ пакета local.hub.mobile2. В кэш GitHub он не попадает.
set -euo pipefail
umask 077
: "${ANDROID_KEYSTORE_BASE64:?Нужен секрет HUB_ANDROID_V2_KEYSTORE_BASE64}"
: "${ANDROID_KEYSTORE_PASSWORD:?Нужен секрет HUB_ANDROID_V2_PASSWORD}"
: "${ANDROID_SIGNING_CERT_SHA256:?Нужен отпечаток сертификата Хаба 2}"
[[ "$ANDROID_SIGNING_CERT_SHA256" =~ ^[0-9a-f]{64}$ ]]
bt="$ANDROID_HOME/build-tools/34.0.0"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 -d > "$tmp/signing.p12"
unset ANDROID_KEYSTORE_BASE64
fingerprint=$(keytool -exportcert -alias hub -storetype PKCS12 -keystore "$tmp/signing.p12" \
  -storepass:env ANDROID_KEYSTORE_PASSWORD | sha256sum | cut -d' ' -f1)
if [[ "$fingerprint" != "$ANDROID_SIGNING_CERT_SHA256" ]]; then
  echo 'Сертификат не соответствует ключу Хаба 2. Подпись остановлена.' >&2
  exit 1
fi
package=$("$bt/aapt" dump badging "$1" | sed -nE "s/^package: name='([^']+)'.*/\\1/p")
[[ "$package" == local.hub.mobile2 ]] || { echo 'Неверный пакет Android' >&2; exit 1; }
"$bt/zipalign" -f -p 4 "$1" "$tmp/aligned.apk"
"$bt/apksigner" sign --ks "$tmp/signing.p12" --ks-type PKCS12 --ks-pass env:ANDROID_KEYSTORE_PASSWORD \
  --ks-key-alias hub --out "$tmp/signed.apk" "$tmp/aligned.apk"
unset ANDROID_KEYSTORE_PASSWORD
actual=$("$bt/apksigner" verify --print-certs "$tmp/signed.apk" |
  sed -nE 's/.*certificate SHA-256 digest: ([[:xdigit:]]{64})$/\1/p' | sort -u)
[[ "$actual" == "$ANDROID_SIGNING_CERT_SHA256" ]]
echo "Сертификат APK · SHA-256 $actual"
mv "$tmp/signed.apk" "$2"
