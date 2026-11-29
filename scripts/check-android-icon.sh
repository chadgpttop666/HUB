#!/usr/bin/env bash
set -euo pipefail

aapt=$1
apk=$2
resources=$("$aapt" dump resources "$apk")
manifest=$("$aapt" dump xmltree --file AndroidManifest.xml "$apk")

resource_id() {
  awk -v name="$1" '$1 == "resource" && ($3 == name || $3 ~ (":" name "$")) { print $2; exit }' <<< "$resources"
}

for pair in icon:hub_launcher roundIcon:hub_launcher_round; do
  attr=${pair%:*}
  res=${pair#*:}
  id=$(resource_id "mipmap/$res")
  if [[ -z $id ]] || ! grep -Eq "android:$attr\([^)]*\)=@$id([[:space:]]|$)" <<< "$manifest"; then
    echo "AndroidManifest.xml не ссылается на mipmap/$res" >&2
    exit 1
  fi
done
test -n "$(resource_id mipmap/hub_launcher_foreground)"
echo "В APK обе иконки запуска используют ресурсы Хаба"
