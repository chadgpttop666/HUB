package local.hub.mobile2

import android.app.Activity
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.widget.RemoteViews
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray

internal const val OPEN_CHRONOS_WIDGET = "local.hub.mobile2.OPEN_CHRONOS_WIDGET"

@InvokeArg
class WidgetTimer {
    var startedAt: Long = 0
    var precedingMs: Long = 0
}

@InvokeArg
class WidgetTimerArgs {
    var timer: WidgetTimer? = null
}

@TauriPlugin
class ChronosWidgetPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun setTimer(invoke: Invoke) {
        val timer = invoke.parseArgs(WidgetTimerArgs::class.java).timer
        try {
            QuickChronos.legacyTicker(activity, timer)
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: "Не удалось обновить виджет")
        }
    }

    @Command
    fun readQuick(invoke: Invoke) {
        try {
            invoke.resolve(JSObject().put("enabled", QuickChronos.enabled(activity))
                .put("actions", QuickChronos.queue(activity)))
        } catch (e: Exception) {
            invoke.reject(e.message ?: "Не удалось прочитать действия виджета")
        }
    }

    @Command
    fun publishQuick(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            QuickChronos.publish(activity, args.getJSONObject("view"), args.optJSONArray("ack") ?: JSONArray())
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: "Не удалось сохранить данные виджета")
        }
    }

    @Command
    fun takeOpenRequest(invoke: Invoke) = takeRequest(invoke, OPEN_CHRONOS_WIDGET)

    @Command
    fun takeCaptureOpenRequest(invoke: Invoke) = takeRequest(invoke, OPEN_INBOX_WIDGET)

    @Command
    fun showCaptureKeyboard(invoke: Invoke) {
        activity.runOnUiThread {
            WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                .show(WindowInsetsCompat.Type.ime())
            invoke.resolve()
        }
    }

    private fun takeRequest(invoke: Invoke, action: String) {
        activity.runOnUiThread {
            val intent = activity.intent
            val open = intent?.action == action
            if (open) intent?.action = null
            val result = JSObject()
            result.put("open", open)
            invoke.resolve(result)
        }
    }
}

class ChronosWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        update(context, manager, ids)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            refresh(context)
        }
    }

    companion object {
        private fun preferences(context: Context) = context.getSharedPreferences("hub-chronos-widget", Context.MODE_PRIVATE)

        internal fun store(context: Context, timer: WidgetTimer?) {
            // На домашний экран попадает только время. Названия и журнал остаются в Хабе.
            val edit = preferences(context).edit()
            if (timer == null) edit.remove("started").remove("preceding")
            else edit.putLong("started", timer.startedAt).putLong("preceding", timer.precedingMs)
            edit.apply()
            refresh(context)
        }

        internal fun quickIntent(context: Context) = Intent(context, ChronosQuickActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

        internal fun refresh(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            update(context, manager, manager.getAppWidgetIds(ComponentName(context, ChronosWidget::class.java)))
        }

        private fun update(context: Context, manager: AppWidgetManager, ids: IntArray) {
            if (ids.isEmpty()) return
            val prefs = preferences(context)
            val started = prefs.getLong("started", 0)
            val running = started > 0
            val elapsed = if (running) prefs.getLong("preceding", 0) +
                (System.currentTimeMillis() - started).coerceAtLeast(0) else 0
            val open = PendingIntent.getActivity(context, 528, quickIntent(context), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val view = RemoteViews(context.packageName, R.layout.hub_chronos_widget)
            view.setTextViewText(R.id.hub_widget_status,
                context.getText(if (running) R.string.hub_widget_running else R.string.hub_widget_idle))
            view.setChronometer(R.id.hub_widget_timer, SystemClock.elapsedRealtime() - elapsed, null, running)
            view.setOnClickPendingIntent(R.id.hub_widget_body, open)
            manager.updateAppWidget(ids, view)
        }
    }
}
