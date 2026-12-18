package local.hub.mobile2

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.drawable.Icon
import android.os.Build
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class LauncherIconArgs {
    var variant: String = ""
    var image: String? = null
    var pin: Boolean = false
}

@TauriPlugin
class LauncherIcon(private val activity: Activity) : Plugin(activity) {
    private val shortcutId = "hub-home"
    private val modular get() = ComponentName(activity.packageName, "local.hub.mobile2.MainActivity")
    private val orbit get() = ComponentName(activity.packageName, "local.hub.mobile2.OrbitLauncher")

    private fun changeAlias(variant: String) {
        val pm = activity.packageManager
        val selected = if (variant == "orbit") orbit else modular
        val other = if (variant == "orbit") modular else orbit
        val enable = PackageManager.COMPONENT_ENABLED_STATE_ENABLED
        val disable = PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        val keep = PackageManager.DONT_KILL_APP
        fun isEnabled(component: ComponentName): Boolean = when (pm.getComponentEnabledSetting(component)) {
            PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> component == modular
            enable -> true
            else -> false
        }
        if (isEnabled(selected) && !isEnabled(other)) return

        if (Build.VERSION.SDK_INT >= 33) {
            pm.setComponentEnabledSettings(listOf(
                PackageManager.ComponentEnabledSetting(selected, enable, keep),
                PackageManager.ComponentEnabledSetting(other, disable, keep)
            ))
        } else {
            // На старых версиях Android сначала включаем новый вход.
            pm.setComponentEnabledSetting(selected, enable, keep)
            pm.setComponentEnabledSetting(other, disable, keep)
        }
    }

    private fun shortcutIcon(args: LauncherIconArgs): Icon {
        if (args.variant == "modular") return Icon.createWithResource(activity, R.mipmap.hub_launcher)
        if (args.variant == "orbit") return Icon.createWithResource(activity, R.mipmap.hub_launcher_orbit)
        val bytes = Base64.decode(args.image ?: error("Изображение не передано"), Base64.NO_WRAP)
        require(bytes.size <= 150_000) { "Логотип слишком большой" }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        require(bounds.outWidth in 1..192 && bounds.outHeight in 1..192) { "Размер логотипа должен быть до 192 × 192" }
        val source = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: error("Логотип не читается")
        val image = Bitmap.createBitmap(192, 192, Bitmap.Config.ARGB_8888)
        val scale = 108f / maxOf(source.width, source.height)
        val width = (source.width * scale).toInt().coerceAtLeast(1)
        val height = (source.height * scale).toInt().coerceAtLeast(1)
        val x = (192 - width) / 2
        val y = (192 - height) / 2
        Canvas(image).drawBitmap(source, null, Rect(x, y, x + width, y + height), Paint(Paint.FILTER_BITMAP_FLAG))
        return Icon.createWithAdaptiveBitmap(image)
    }

    @Command
    fun setIcon(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(LauncherIconArgs::class.java)
            require(args.variant in listOf("modular", "orbit", "custom")) { "Неизвестный логотип" }
            if (Build.VERSION.SDK_INT < 26) {
                if (args.pin) error("Этот лаунчер не поддерживает ярлыки со своим изображением")
                if (args.variant != "custom") changeAlias(args.variant)
                invoke.resolve(JSObject())
                return
            }
            val manager = activity.getSystemService(ShortcutManager::class.java)
            if (args.pin && (manager == null || !manager.isRequestPinShortcutSupported)) {
                error("Этот лаунчер не поддерживает добавление ярлыков из приложения")
            }
            val pinned = manager?.pinnedShortcuts?.any { it.id == shortcutId } == true
            if (args.pin || pinned) {
                val shortcuts = checkNotNull(manager)
                val intent = Intent(Intent.ACTION_MAIN).setClass(activity, HubActivity::class.java)
                val shortcut = ShortcutInfo.Builder(activity, shortcutId)
                    .setShortLabel("Хаб")
                    .setIntent(intent)
                    .setIcon(shortcutIcon(args))
                    .build()
                if (pinned) {
                    check(shortcuts.updateShortcuts(listOf(shortcut))) { "Не удалось обновить ярлык. Попробуйте позже." }
                } else {
                    check(shortcuts.requestPinShortcut(shortcut, null)) { "Лаунчер не принял запрос на создание ярлыка" }
                }
            }
            if (args.variant != "custom") changeAlias(args.variant)
            invoke.resolve(JSObject().apply { put("requested", args.pin && !pinned) })
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Не удалось изменить значок Хаба")
        }
    }
}
