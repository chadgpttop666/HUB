#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
checkout="$(cd "${1:?Передай путь к клону Aquilum 0.2.4}" && pwd)"
expected=e9be9c48d748d9ced76e25003b2846bb3da69b69
if [[ "$(git -C "$checkout" rev-parse HEAD)" != "$expected" ]]; then
  printf 'Для прототипа нужен Aquilum 0.2.4 (%s).\n' "$expected" >&2
  exit 1
fi

app="$checkout/aquilum-app"
stage="$(mktemp -d "$app/.hub-prototype.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
cp "$root/tools/aquilum/"{index.html,main.js,app.css,graph-gateway.js,note-history.js,aquilum-events.js,vite.config.mjs} "$stage/"
"$app/node_modules/.bin/vite" build --config "$stage/vite.config.mjs"
target="$root/apps/knowledge"
rm -rf "$target/assets"
cp -R "$stage/dist/." "$target/"
cp "$checkout/LICENSE" "$target/LICENSE.md"
