// Доработка сгенерированного проекта Android (src-tauri/gen/android) после `tauri android init`:
// - «Доступ ко всем файлам» (MANAGE_EXTERNAL_STORAGE) — чтобы синхронизировать папку Obsidian по обычному пути;
//   разрешение пользователь включает сам: Настройки Android → Приложения → Хаб;
// - библиотеки распаковываются на диск (useLegacyPackaging) — иначе librclone.so нельзя запустить;
// - системные полосы, вырезы экрана и клавиатура учитываются в HubActivity.
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const app = join("src-tauri", "gen", "android", "app");
const sources = join(app, "src", "main");
const manifestPath = join(sources, "AndroidManifest.xml");
let m = readFileSync(manifestPath, "utf8");
for (const [directory, prefix] of [["brand-icons", "hub_launcher"], ["orbit-icons", "hub_launcher_orbit"]]) {
  const icons = join("src-tauri", "gen", directory, "android");
  for (const folder of readdirSync(icons)) {
    const target = join(sources, "res", folder);
    mkdirSync(target, { recursive: true });
    for (const file of readdirSync(join(icons, folder))) {
      const name = file.replace(/^ic_launcher/, prefix);
      const source = join(icons, folder, file);
      if (file.endsWith(".xml")) {
        const xml = readFileSync(source, "utf8").replaceAll("ic_launcher", prefix);
        writeFileSync(join(target, name), xml);
        if (file === "ic_launcher.xml") writeFileSync(join(target, `${prefix}_round.xml`), xml);
      } else copyFileSync(source, join(target, name));
    }
  }
}
m = m.replace(/<application\b[^>]*>/, tag => tag
  .replace(/\s+android:(?:icon|roundIcon)="[^"]*"/g, "")
  .replace(/>$/, ' android:icon="@mipmap/hub_launcher" android:roundIcon="@mipmap/hub_launcher_round">'));
if (!m.includes("local.hub.mobile2.OrbitLauncher")) {
  // Сохраняем имя исходной кнопки при обновлении. Обе кнопки открывают один экран.
  m = m.replace(/<activity\b[^>]*>[\s\S]*?<\/activity>/g, activity => {
    if (!/android:name="(?:local\.hub\.mobile2\.)?\.?MainActivity"/.test(activity)) return activity;
    const target = activity.replace(/android:name="(?:local\.hub\.mobile2\.)?\.?MainActivity"/, 'android:name="local.hub.mobile2.HubActivity"')
      .replace(/<intent-filter\b[^>]*>[\s\S]*?<\/intent-filter>/g, filter => filter.includes("android.intent.category.LAUNCHER") ? "" : filter);
    const aliases = [["MainActivity", "hub_launcher", true], ["OrbitLauncher", "hub_launcher_orbit", false]];
    return target + aliases.map(([name, icon, enabled]) => `
    <activity-alias android:name="local.hub.mobile2.${name}" android:targetActivity="local.hub.mobile2.HubActivity"
      android:exported="true" android:enabled="${enabled}" android:icon="@mipmap/${icon}">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
    </activity-alias>`).join("");
  });
  if (!m.includes("local.hub.mobile2.OrbitLauncher")) throw new Error("В манифесте Android не найдено главное окно");
}
if (!m.includes("android.intent.action.SEND")) {
  m=m.replace(/(<activity\b[^>]*android:name="local.hub.mobile2.HubActivity"[^>]*>)/, `$1
    <intent-filter>
      <action android:name="android.intent.action.SEND" />
      <category android:name="android.intent.category.DEFAULT" />
      <data android:mimeType="*/*" />
    </intent-filter>`);
}
const optional = [
  ["android.permission.MANAGE_EXTERNAL_STORAGE", process.env.HUB_ANDROID_SHARED_FOLDERS === "true"],
  ["android.permission.REQUEST_INSTALL_PACKAGES", Boolean(process.env.HUB_UPDATE_PUBLIC_KEY?.trim())],
];
if (!m.includes("android.permission.CAMERA")) {
  m = m.replace(/<application/, '<uses-permission android:name="android.permission.CAMERA" />\n    <uses-feature android:name="android.hardware.camera" android:required="false" />\n    <application');
}
if (!m.includes("android.permission.RECORD_AUDIO")) {
  m = m.replace(/<application/, '<uses-permission android:name="android.permission.RECORD_AUDIO" />\n    <application');
}
for (const [permission, enabled] of optional) {
  if (!enabled) m = m.replace(new RegExp(`<uses-permission\\b[^>]*android:name="${permission.replaceAll(".", "\\.")}"[^>]*/>\\s*`, "g"), "");
}
for (const perm of [...optional.filter(([, enabled]) => enabled).map(([name]) => name), "android.permission.USE_BIOMETRIC", "android.permission.POST_NOTIFICATIONS", "android.permission.INTERNET", "android.permission.SCHEDULE_EXACT_ALARM", "android.permission.USE_FULL_SCREEN_INTENT", "android.permission.RECEIVE_BOOT_COMPLETED", "android.permission.FOREGROUND_SERVICE", "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK", "android.permission.WAKE_LOCK"]) {
  if (!m.includes(perm)) m = m.replace(/<application/, `<uses-permission android:name="${perm}" />\n    <application`);
}
if (!m.includes("UpdateFileProvider")) {
  m = m.replace("</application>", `    <provider android:name="local.hub.mobile2.UpdateFileProvider"
      android:authorities="\${applicationId}.update-files"
      android:exported="false" android:grantUriPermissions="true">
      <meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/hub_update_paths" />
    </provider>
  </application>`);
}
if (!m.includes("CalendarAlarmActivity")) {
  m=m.replace("</application>",`    <activity android:name="local.hub.mobile2.CalendarAlarmActivity" android:exported="false"
      android:excludeFromRecents="true" android:showWhenLocked="true" android:turnScreenOn="true"
      android:launchMode="singleTop" android:taskAffinity="local.hub.mobile2.alarm"
      android:theme="@android:style/Theme.Material.NoActionBar" />
  </application>`);
}
if (!m.includes("CalendarAlarmReceiver")) {
  m = m.replace("</application>", `    <receiver android:name="local.hub.mobile2.CalendarAlarmReceiver" android:exported="false">
      <intent-filter>
        <action android:name="android.intent.action.BOOT_COMPLETED" />
        <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
        <action android:name="android.intent.action.TIME_SET" />
        <action android:name="android.intent.action.TIMEZONE_CHANGED" />
        <action android:name="android.intent.action.DATE_CHANGED" />
        <action android:name="android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED" />
      </intent-filter>
    </receiver>
    <service android:name="local.hub.mobile2.CalendarAlarmService" android:exported="false" android:foregroundServiceType="mediaPlayback" />
  </application>`);
}
if (!m.includes('android:name="local.hub.mobile2.ChronosQuickActivity"')) {
  m = m.replace("</application>", `    <activity android:name="local.hub.mobile2.ChronosQuickActivity"
      android:exported="false" android:excludeFromRecents="true"
      android:taskAffinity="local.hub.mobile2.chronos" android:theme="@android:style/Theme.DeviceDefault.Dialog.NoActionBar" />
  </application>`);
}
if (!m.includes('android:name="local.hub.mobile2.ChronosWidget"')) {
  m = m.replace("</application>", `    <receiver android:name="local.hub.mobile2.ChronosWidget"
      android:label="@string/hub_chronos_widget_name" android:exported="false">
      <intent-filter>
        <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
        <action android:name="android.intent.action.BOOT_COMPLETED" />
        <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
      </intent-filter>
      <meta-data android:name="android.appwidget.provider" android:resource="@xml/hub_chronos_widget_info" />
    </receiver>
  </application>`);
}
if (!m.includes('android:name="local.hub.mobile2.InboxWidget"')) {
  m = m.replace("</application>", `    <receiver android:name="local.hub.mobile2.InboxWidget"
      android:label="@string/hub_inbox_widget_name" android:exported="false">
      <intent-filter>
        <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
      </intent-filter>
      <meta-data android:name="android.appwidget.provider" android:resource="@xml/hub_inbox_widget_info" />
    </receiver>
  </application>`);
}
writeFileSync(manifestPath, m);
const kotlin = join(sources, "java", "local", "hub", "mobile2");
const xml = join(sources, "res", "xml");
mkdirSync(kotlin, { recursive: true });
mkdirSync(xml, { recursive: true });
rmSync(join(kotlin, "MainActivity.kt"), { force: true });
for (const name of ["PrivateAccess.kt", "CalendarReminders.kt", "ChronosWidget.kt", "ChronosQuickActivity.kt", "HubActivity.kt", "InboxWidget.kt", "LauncherIcon.kt", "SystemBars.kt", "UpdateInstaller.kt"]) {
  copyFileSync(join("src-tauri", "android", name), join(kotlin, name));
}
cpSync(join("src-tauri", "android", "res"), join(sources, "res"), { recursive: true });
writeFileSync(join(xml, "hub_update_paths.xml"), '<paths><cache-path name="hub_updates" path="hub-updates/" /><cache-path name="hub_book_share" path="hub-book-share/" /></paths>\n');

const gradlePath = join(app, "build.gradle.kts");
let g = readFileSync(gradlePath, "utf8");
if (!g.includes("useLegacyPackaging")) {
  g = g.replace(/android\s*\{/, `android {\n    packaging {\n        jniLibs {\n            useLegacyPackaging = true\n        }\n    }`);
  writeFileSync(gradlePath, g);
}
const so = join(app, "src", "main", "jniLibs", "arm64-v8a", "librclone.so");
console.log(`манифест и gradle доработаны; librclone.so ${existsSync(so) ? "на месте" : "ОТСУТСТВУЕТ"}`);
if (!existsSync(so)) process.exit(1);
