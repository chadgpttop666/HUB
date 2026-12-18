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
test -n "$(resource_id mipmap/hub_launcher_orbit_foreground)"
for alias in MainActivity:hub_launcher OrbitLauncher:hub_launcher_orbit; do
  id=$(resource_id "mipmap/${alias#*:}")
  if [[ -z $id ]] || ! awk -v name="local.hub.mobile2.${alias%:*}" -v icon="$id" '
    /E: / { in_alias = /E: activity-alias/; named = 0; pictured = 0; routed = 0 }
    in_alias && /android:name\(/ && index($0, "\"" name "\"") { named = 1 }
    in_alias && /android:icon\(/ && index($0, "=@" icon) { pictured = 1 }
    in_alias && /android:targetActivity\(/ && /local\.hub\.mobile2\.HubActivity/ { routed = 1 }
    named && pictured && routed { found = 1 }
    END { exit !found }
  ' <<< "$manifest"; then
    echo "AndroidManifest.xml не связывает ${alias%:*} с нужным значком и окном" >&2
    exit 1
  fi
done
echo "В APK оба переключаемых значка Хаба открывают главное окно"
test -n "$(resource_id xml/hub_inbox_widget_info)"
test -n "$(resource_id layout/hub_inbox_widget)"
grep -Fq 'local.hub.mobile2.InboxWidget' <<< "$manifest"
echo "В APK зарегистрирован виджет Корзины"

# Проверяем также неподписанную сборку, пока нет доступа к ключу выпуска.
details=$("$(dirname "$aapt")/aapt" dump badging "$apk")
grep -Fq "package: name='local.hub.mobile2' " <<< "$details"
grep -Fxq "application-label:'Хаб 2'" <<< "$details"
grep -Fq "native-code: 'arm64-v8a'" <<< "$details"
grep -Fq 'local.hub.mobile2.update-files' <<< "$manifest"
if grep -Fq 'local.hub.mobile.' <<< "$manifest"; then
  echo 'В манифесте остались ссылки на прежнее приложение' >&2
  exit 1
fi
echo 'Хаб 2 · отдельный пакет local.hub.mobile2 для ARM64'
