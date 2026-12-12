#!/usr/bin/env bash
# Подписать APK постоянным ключом. Ключ один и тот же от сборки к сборке — иначе Android
# не даст поставить обновление поверх и придётся удалять приложение вместе с его данными.
# Никакой генерации или сохранения релизного ключа в кэш.
set -euo pipefail
umask 077
IN=$1; OUT=$2
: "${ANDROID_SIGNING_CERT_SHA256:?Укажите отпечаток прежнего сертификата}"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
if [[ -n "${ANDROID_KEYSTORE_BASE64:-}" ]]; then
  : "${ANDROID_KEYSTORE_PASSWORD:?Не задан пароль хранилища ключей}"
  KEYSTORE="$tmp/signing.jks"
  printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 -d > "$KEYSTORE"
  unset ANDROID_KEYSTORE_BASE64
elif [[ "${HUB_LEGACY_SIGNING:-}" == true && -f "$HOME/.hub-keystore/hub.jks" ]]; then
  echo "::warning::Временный режим миграции. Сохраните исходный ключ и проверьте сборку из секретов."
  KEYSTORE="$HOME/.hub-keystore/hub.jks"
  export ANDROID_KEYSTORE_PASSWORD=${ANDROID_KEYSTORE_PASSWORD:-hub-local-key}
else
  echo 'Не найден прежний ключ Android. Выпуск остановлен.' >&2
  exit 1
fi
BT=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
"$BT/zipalign" -f -p 4 "$IN" "$tmp/aligned.apk"
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass env:ANDROID_KEYSTORE_PASSWORD --ks-key-alias hub --out "$tmp/signed.apk" "$tmp/aligned.apk"

certs=$("$BT/apksigner" verify --print-certs "$tmp/signed.apk")
fingerprint=$(sed -nE 's/^.*certificate SHA-256 digest: ([[:xdigit:]]{64})$/\1/p' <<< "$certs" | tr 'A-F' 'a-f' | sort -u)
if [ -n "${ANDROID_SIGNING_CERT_SHA256:-}" ] && [ "$fingerprint" != "$ANDROID_SIGNING_CERT_SHA256" ]; then
  echo "Подпись APK отличается от опубликованного Хаба. Обновление поверх не установится." >&2
  exit 1
fi
printf '%s\n' "$certs" | sed -n '1,3p'
mv "$tmp/signed.apk" "$OUT"
