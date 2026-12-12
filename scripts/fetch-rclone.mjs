// Скачать официальный rclone для сборки хаба и проверить контрольную сумму.
//   node scripts/fetch-rclone.mjs [target-triple]
// Кладёт src-tauri/binaries/rclone-<triple>[.exe] — так Tauri встраивает «sidecar» рядом с hub.exe.
// Версия зафиксирована: обновлять осознанно, после tools/rclone-check/check.sh.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RCLONE_VERSION = "v1.76.1";
const hashes = {
  "rclone-v1.76.1-linux-amd64.zip": "76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31",
  "rclone-v1.76.1-linux-arm64.zip": "3eef4b7ed3f71f9d8c37ab63939caafb35f61441819bb91c53b4ce5c1181c698",
  "rclone-v1.76.1-osx-amd64.zip": "e87e6578a46f1f4fc6c47f06cc998b738c6ef4499ead8409f1a85fef63386213",
  "rclone-v1.76.1-osx-arm64.zip": "f8a11796fca19cf93e8f2ea9975c63ce976b48975af3f3ccf734441479eac292",
  "rclone-v1.76.1-windows-amd64.zip": "dd427474e0cdb8bf1461c742340c893f153ec7bede92e5c1c80659248ec1dfa8",
  "rclone-v1.76.1-windows-arm64.zip": "66b5f01604aa913284689a6b0c1111523c4d8317d47650232cf995a9fe50f805"
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLATFORMS = {
  "x86_64-pc-windows-msvc": "windows-amd64",
  "aarch64-pc-windows-msvc": "windows-arm64",
  "x86_64-unknown-linux-gnu": "linux-amd64",
  "aarch64-unknown-linux-gnu": "linux-arm64",
  "x86_64-apple-darwin": "osx-amd64",
  "aarch64-apple-darwin": "osx-arm64",
};

function hostTriple() {
  try { return execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/host: (\S+)/)[1]; }
  catch { throw new Error("не знаю платформу: передайте target-triple аргументом"); }
}

export async function fetchRclone(triple = hostTriple()) {
  const plat = PLATFORMS[triple];
  if (!plat) throw new Error(`для ${triple} готового rclone нет`);
  const exe = triple.includes("windows") ? ".exe" : "";
  const out = join(root, "src-tauri", "binaries", `rclone-${triple}${exe}`);
  const stamp = join(dirname(out), ".verified-"+triple);
  const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
  if (existsSync(out) && existsSync(stamp) && readFileSync(stamp,"utf8") === RCLONE_VERSION+" "+digest(out)) return out;
  const base = `https://github.com/rclone/rclone/releases/download/${RCLONE_VERSION}`;
  const zipName = `rclone-${RCLONE_VERSION}-${plat}.zip`;
  const want = hashes[zipName];
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error(`не закреплена сумма для ${zipName}`);
  let buf;
  if (process.env.HUB_RCLONE_ARCHIVES) {
    buf = readFileSync(join(process.env.HUB_RCLONE_ARCHIVES,zipName));
  } else {
    const res = await fetch(`${base}/${zipName}`);
    if (!res.ok) throw new Error(`${zipName}: ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
  }
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== want) throw new Error(`контрольная сумма не сходится: ${got} ≠ ${want}`);
  const tmp = mkdtempSync(join(tmpdir(), "rclone-"));
  const zip = join(tmp, zipName);
  writeFileSync(zip, buf);
  if (process.platform === "win32") execFileSync("tar", ["-xf", zip, "-C", tmp]);
  else execFileSync("unzip", ["-q", "-o", zip, "-d", tmp]);
  const dir = readdirSync(tmp).find(d => d.startsWith("rclone-") && !d.endsWith(".zip"));
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(join(tmp, dir, `rclone${exe}`), out);
  if (!exe) chmodSync(out, 0o755);
  writeFileSync(stamp,RCLONE_VERSION+" "+digest(out));
  rmSync(tmp, { recursive: true, force: true });
  console.log(`rclone ${RCLONE_VERSION} (${plat}), sha256 сошёлся → ${out}`);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fetchRclone(process.argv[2]).catch(e => { console.error(e.message); process.exit(1); });
}
