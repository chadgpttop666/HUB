#!/usr/bin/env bash
# Disposable emulator only. The WebView hosts the browser build on loopback.
set -euo pipefail
test "$(adb shell getprop ro.kernel.qemu | tr -d '\r')" = 1
work=$(mktemp -d)
android="$ANDROID_HOME/platforms/android-35/android.jar"
export PATH="$ANDROID_HOME/build-tools/35.0.0:$PATH"
(
  cd "$work"
  cat > AndroidManifest.xml <<'EOF'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="local.hub.lab">
  <uses-sdk android:minSdkVersion="29" android:targetSdkVersion="35"/>
  <uses-permission android:name="android.permission.INTERNET"/>
  <application android:usesCleartextTraffic="true" android:theme="@android:style/Theme.Material.Light.NoActionBar">
    <activity android:name=".Lab" android:exported="true"/>
  </application>
</manifest>
EOF
  cat > Lab.java <<'EOF'
package local.hub.lab;
public class Lab extends android.app.Activity {
    public void onCreate(android.os.Bundle args) {
        super.onCreate(args);
        android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        android.webkit.WebView view = new android.webkit.WebView(this);
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setDomStorageEnabled(true);
        view.setWebViewClient(new android.webkit.WebViewClient());
        setContentView(view);
        view.loadUrl("about:blank");
    }
}
EOF
  javac -source 8 -target 8 -classpath "$android" Lab.java
  d8 --lib "$android" --min-api 29 Lab.class
  aapt package -f -M AndroidManifest.xml -I "$android" -F lab.apk
  zip -q lab.apk classes.dex
  keytool -genkeypair -dname CN=Lab -keystore lab.jks -alias lab -keyalg RSA -storepass testonly -keypass testonly -validity 2
  apksigner sign --ks lab.jks --ks-pass pass:testonly lab.apk
  adb install lab.apk
)
adb shell wm size 780x1688
adb shell wm density 320
adb reverse tcp:5412 tcp:5412
for version in baseline candidate; do
  adb shell pm clear local.hub.lab
  adb shell am start -W -n local.hub.lab/.Lab
  if [[ "$version" = baseline ]]; then export HUB_BENCH_ROOT=baseline; else unset HUB_BENCH_ROOT; fi
  HUB_REPORT="$version.json" node tests/release-profile.mjs --android
  adb shell dumpsys meminfo local.hub.lab | grep TOTAL || true
done
