// Доработка сгенерированного проекта Android (src-tauri/gen/android) после `tauri android init`:
// - «Доступ ко всем файлам» (MANAGE_EXTERNAL_STORAGE) — чтобы синхронизировать папку Obsidian по обычному пути;
//   разрешение пользователь включает сам: Настройки Android → Приложения → Хаб;
// - библиотеки распаковываются на диск (useLegacyPackaging) — иначе librclone.so нельзя запустить;
// - системные полосы, вырезы экрана и клавиатура учитываются в MainActivity.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const app = join("src-tauri", "gen", "android", "app");
const sources = join(app, "src", "main");
const manifestPath = join(sources, "AndroidManifest.xml");
let m = readFileSync(manifestPath, "utf8");
const icons = join("src-tauri", "gen", "brand-icons", "android");
for (const folder of readdirSync(icons)) {
  const target = join(sources, "res", folder);
  mkdirSync(target, { recursive: true });
  for (const file of readdirSync(join(icons, folder))) {
    const name = file.replace(/^ic_launcher/, "hub_launcher");
    const source = join(icons, folder, file);
    if (file.endsWith(".xml")) {
      const xml = readFileSync(source, "utf8").replaceAll("ic_launcher", "hub_launcher");
      writeFileSync(join(target, name), xml);
      if (file === "ic_launcher.xml") writeFileSync(join(target, "hub_launcher_round.xml"), xml);
    } else copyFileSync(source, join(target, name));
  }
}
m = m.replace(/<application\b[^>]*>/, tag => tag
  .replace(/\s+android:(?:icon|roundIcon)="[^"]*"/g, "")
  .replace(/>$/, ' android:icon="@mipmap/hub_launcher" android:roundIcon="@mipmap/hub_launcher_round">'));
for (const perm of ["android.permission.MANAGE_EXTERNAL_STORAGE", "android.permission.POST_NOTIFICATIONS", "android.permission.INTERNET", "android.permission.REQUEST_INSTALL_PACKAGES", "android.permission.SCHEDULE_EXACT_ALARM", "android.permission.RECEIVE_BOOT_COMPLETED", "android.permission.FOREGROUND_SERVICE", "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK", "android.permission.WAKE_LOCK"]) {
  if (!m.includes(perm)) m = m.replace(/<application/, `<uses-permission android:name="${perm}" />\n    <application`);
}
if (!m.includes("UpdateFileProvider")) {
  m = m.replace("</application>", `    <provider android:name="local.hub.mobile.UpdateFileProvider"
      android:authorities="\${applicationId}.update-files"
      android:exported="false" android:grantUriPermissions="true">
      <meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/hub_update_paths" />
    </provider>
  </application>`);
}
if (!m.includes("CalendarAlarmReceiver")) {
  m = m.replace("</application>", `    <receiver android:name="local.hub.mobile.CalendarAlarmReceiver" android:exported="false">
      <intent-filter>
        <action android:name="android.intent.action.BOOT_COMPLETED" />
        <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
        <action android:name="android.intent.action.TIME_SET" />
        <action android:name="android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED" />
      </intent-filter>
    </receiver>
    <service android:name="local.hub.mobile.CalendarAlarmService" android:exported="false" android:foregroundServiceType="mediaPlayback" />
  </application>`);
}
writeFileSync(manifestPath, m);
const kotlin = join(sources, "java", "local", "hub", "mobile");
const xml = join(sources, "res", "xml");
mkdirSync(kotlin, { recursive: true });
mkdirSync(xml, { recursive: true });
for (const name of ["CalendarReminders.kt", "MainActivity.kt", "SystemBars.kt", "UpdateInstaller.kt"]) {
  copyFileSync(join("src-tauri", "android", name), join(kotlin, name));
}
writeFileSync(join(xml, "hub_update_paths.xml"), '<paths><cache-path name="hub_updates" path="hub-updates/" /></paths>\n');

const gradlePath = join(app, "build.gradle.kts");
let g = readFileSync(gradlePath, "utf8");
if (!g.includes("useLegacyPackaging")) {
  g = g.replace(/android\s*\{/, `android {\n    packaging {\n        jniLibs {\n            useLegacyPackaging = true\n        }\n    }`);
  writeFileSync(gradlePath, g);
}
const so = join(app, "src", "main", "jniLibs", "arm64-v8a", "librclone.so");
console.log(`манифест и gradle доработаны; librclone.so ${existsSync(so) ? "на месте" : "ОТСУТСТВУЕТ"}`);
if (!existsSync(so)) process.exit(1);
