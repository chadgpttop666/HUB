#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
checkout="$(cd "${1:?Передай путь к клону Aquilum 0.2.4}" && pwd)"
expected=e9be9c48d748d9ced76e25003b2846bb3da69b69
if [[ "$(git -C "$checkout" rev-parse HEAD)" != "$expected" ]]; then
  printf 'Для сборки нужен Aquilum 0.2.4 (%s).\n' "$expected" >&2
  exit 1
fi

app="$checkout/aquilum-app"
git -C "$checkout" submodule update --init --depth 1 aquilum-app/vendor/foliate-js
stage="$(mktemp -d "$app/.hub-knowledge.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
cp "$root/tools/aquilum/"{index.html,main.js,app.css,visual-bridge.js,visual-model.js,visual-editor.js,visual-scene.js,visual.css,graph-gateway.js,note-history.js,aquilum-events.js,vite.config.mjs,attachments.js,note-import.js,metadata.js,portable.js,properties.js,folders.js,vaults.js,context-menu.js,reader.js,dataview-gateway.js,image-controls.js,pdf-reader.js,xlsx.js,excel-view.js,markdown-tools.js,books-reader.js,document-reader.css} "$stage/"
cp "$root/apps/knowledge/"{navigation.js,navigation.css} "$stage/"
mkdir "$stage/node_modules"
for package in pdfjs-dist fflate yaml; do
  if [[ ! -d "$root/node_modules/$package" ]]; then
    printf 'Установите зависимости в корне HUB командой npm ci.\n' >&2
    exit 1
  fi
  ln -s "$root/node_modules/$package" "$stage/node_modules/$package"
done
cp -R "$root/tools/aquilum/dataview" "$stage/"
node "$stage/dataview/prepare.mjs" "$app/core/src/search" "$stage/dataview"
cargo build --locked --manifest-path "$stage/dataview/Cargo.toml" --release --target wasm32-unknown-unknown
node --input-type=module - "$stage" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const stage = process.argv[2];
const binary = readFileSync(stage + "/dataview/target/wasm32-unknown-unknown/release/hub_aquilum_dataview.wasm");
writeFileSync(stage + "/dataview-binary.js", `export default ${JSON.stringify(binary.toString("base64"))};\n`);
JS
"$app/node_modules/.bin/vite" build --config "$stage/vite.config.mjs"
"$app/node_modules/.bin/vite" build --config "$stage/vite.config.mjs" --mode books-reader
target="$root/apps/knowledge"
rm -rf "$target/assets"
cp -R "$stage/dist/." "$target/"
cp "$checkout/LICENSE" "$target/LICENSE.md"
cp "$root/node_modules/yaml/LICENSE" "$target/YAML-LICENSE.txt"
cp "$app/vendor/foliate-js/LICENSE" "$target/FOLIATE-LICENSE.txt"
book_reader="$root/apps/books/reader"
rm -rf "$book_reader"
mkdir -p "$book_reader"
cp -R "$stage/reader-dist/." "$book_reader/"
cp "$app/vendor/foliate-js/LICENSE" "$book_reader/FOLIATE-LICENSE.txt"
