// Проверка сборки на временном каталоге без доступа к сети и к настоящему rclone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RCLONE_VERSION } from "../scripts/fetch-rclone.mjs";

const root = mkdtempSync(join(tmpdir(), "hub-rclone-check-"));
try {
  const script = join(root, "scripts", "fetch-rclone.mjs");
  const bin = join(root, "src-tauri", "binaries"), target = "x86_64-unknown-linux-gnu";
  mkdirSync(join(root, "scripts"));
  mkdirSync(bin, {recursive:true});
  copyFileSync(new URL("../scripts/fetch-rclone.mjs", import.meta.url), script);
  const old = "неполная загрузка";
  const digest = createHash("sha256").update(old).digest("hex");
  writeFileSync(join(bin, "rclone-"+target), old);
  writeFileSync(join(bin, ".verified-"+target), RCLONE_VERSION+" "+digest);
  writeFileSync(join(root, "rclone-"+RCLONE_VERSION+"-linux-amd64.zip"), "неполный архив");
  assert.throws(() => execFileSync(process.execPath, [script, target], {
    env: {...process.env, HUB_RCLONE_ARCHIVES:root}, stdio:"pipe",
  }), /контрольная сумма не сходится/);
  assert.equal(readFileSync(join(bin, "rclone-"+target), "utf8"), old);
  console.log("Проверены отказ от повреждённого кэша rclone и контрольная сумма архива");
} finally {
  rmSync(root, {recursive:true, force:true});
}
