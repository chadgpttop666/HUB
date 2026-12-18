package local.hub.mobile2

import android.app.Activity
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import org.json.JSONObject

private const val FIRE_ALARM = "local.hub.mobile2.CALENDAR_RING"
private const val FIRE_REGULAR = "local.hub.mobile2.CALENDAR_NOTIFY"
private const val STOP = "local.hub.mobile2.CALENDAR_STOP"
private const val SNOOZE = "local.hub.mobile2.CALENDAR_SNOOZE"
private const val ALARM_NOTIFICATION = 3287
private const val LATE_MS = 120_000L
private const val SNOOZE_MS = 5 * 60_000L
private const val MAX_RING_MS = 10 * 60_000L

@TauriPlugin
class CalendarReminders(private val activity: Activity) : Plugin(activity) {
    @Command
    fun replace(invoke: Invoke) {
        val entries = invoke.getArgs().optJSONArray("entries") ?: JSONArray()
        activity.runOnUiThread {
            try {
                CalendarSchedule.replace(activity, entries)
                invoke.resolve()
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Не удалось сохранить напоминания")
            }
        }
    }

    @Command
    fun permissions(invoke: Invoke) {
        val request = invoke.getArgs().optString("request")
        activity.runOnUiThread {
            try {
                if (request == "fullscreen" && Build.VERSION.SDK_INT >= 34) {
                    activity.startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:${activity.packageName}")))
                } else if (request == "notifications" && !CalendarSchedule.notificationsEnabled(activity)) {
                    val settings = if (Build.VERSION.SDK_INT >= 26) {
                        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
                    } else {
                        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${activity.packageName}"))
                    }
                    activity.startActivity(settings)
                } else if (request == "exact" && Build.VERSION.SDK_INT >= 31 && !CalendarSchedule.exactEnabled(activity)) {
                    activity.startActivity(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${activity.packageName}")))
                }
                CalendarSchedule.reschedule(activity)
                invoke.resolve(JSObject().apply {
                    put("supported", true)
                    put("platform", "phone")
                    put("notifications", CalendarSchedule.notificationsEnabled(activity))
                    put("exact", CalendarSchedule.exactEnabled(activity))
                })
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Не удалось открыть разрешения")
            }
        }
    }
}

private data class Entry(val id: String, val at: Long, val kind: String, val due: Long = at, val fired: Boolean = false) {
    fun json() = JSONObject().put("id", id).put("at", at).put("kind", kind).put("due", due).put("fired", fired)

    companion object {
        fun parse(data: JSONObject): Entry {
            val at = data.getLong("at")
            return Entry(data.getString("id"), at, data.getString("kind"), data.optLong("due", at), data.optBoolean("fired"))
        }
    }
}

object CalendarSchedule {
    private fun prefs(context: Context) = context.getSharedPreferences("hub-calendar-reminders", Context.MODE_PRIVATE)
    private fun alarms(context: Context) = context.getSystemService(AlarmManager::class.java)
    private fun notifications(context: Context) = context.getSystemService(NotificationManager::class.java)

    fun notificationsEnabled(context: Context) = notifications(context).areNotificationsEnabled()
    fun exactEnabled(context: Context) = Build.VERSION.SDK_INT < 31 || alarms(context).canScheduleExactAlarms()

    private fun load(context: Context): List<Entry> {
        val data = JSONArray(prefs(context).getString("entries", "[]") ?: "[]")
        return List(data.length()) { Entry.parse(data.getJSONObject(it)) }
    }

    private fun save(context: Context, entries: List<Entry>) {
        check(prefs(context).edit().putString("entries", JSONArray(entries.map { it.json() }).toString()).commit()) {
            "Не удалось сохранить расписание Android"
        }
    }

    fun replace(context: Context, input: JSONArray) {
        val old = load(context).associateBy { it.id }
        val entries = List(input.length()) { Entry.parse(input.getJSONObject(it)) }.map { incoming ->
            val previous = old[incoming.id]
            if (previous != null && previous.at == incoming.at && previous.kind == incoming.kind) previous else incoming
        }
        val byId = entries.associateBy { it.id }
        for ((id, previous) in old) {
            val current = byId[id]
            if (current == null || current.at != previous.at || current.kind != previous.kind) {
                notifications(context).cancel("calendar:$id", 1)
                if (CalendarAlarmService.activeId == id) context.stopService(Intent(context, CalendarAlarmService::class.java))
            }
        }
        save(context, entries)
        reschedule(context)
    }

    private fun pending(context: Context, action: String, id: String = ""): PendingIntent {
        val intent = Intent(context, CalendarAlarmReceiver::class.java).setAction(action)
        if (id.isNotEmpty()) {
            intent.data = Uri.Builder().scheme("hub-calendar").authority("reminder").appendPath(id).build()
            intent.putExtra("id", id)
        }
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun openHub(context: Context): PendingIntent {
        val intent = Intent(context, HubActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(context, 327, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun reschedule(context: Context) {
        val manager = alarms(context)
        val exact = exactEnabled(context)
        val enabled = notificationsEnabled(context)
        val now = System.currentTimeMillis()
        val entries = load(context).filter { !it.fired && it.due >= now - (if (it.kind == "alarm") LATE_MS else 3_600_000L) }
        for (isAlarm in listOf(true, false)) {
            val operation = pending(context, if (isAlarm) FIRE_ALARM else FIRE_REGULAR)
            val next = entries.filter { (it.kind == "alarm") == isAlarm }.minOfOrNull { it.due }
            if (next == null || !enabled || (isAlarm && !exact)) {
                manager.cancel(operation)
                continue
            }
            val time = maxOf(next, now + 250L)
            try {
                if (isAlarm) manager.setAlarmClock(AlarmManager.AlarmClockInfo(time, openHub(context)), operation)
                else if (exact) manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, operation)
                else manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, operation)
            } catch (error: SecurityException) {
                if (!isAlarm) manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, operation)
            }
        }
    }

    private fun channels(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        notifications(context).createNotificationChannels(listOf(
            NotificationChannel("hub-calendar-quiet", "Календарь · тихие", NotificationManager.IMPORTANCE_LOW),
            NotificationChannel("hub-calendar-normal", "Календарь · обычные", NotificationManager.IMPORTANCE_DEFAULT),
            NotificationChannel("hub-calendar-alarm", "Календарь · будильник", NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(null, null) // Звонком и его остановкой управляет служба.
            }
        ))
    }

    private fun regular(context: Context, entry: Entry) {
        val quiet = entry.kind == "silent"
        val notification = NotificationCompat.Builder(context, if (quiet) "hub-calendar-quiet" else "hub-calendar-normal")
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(if (entry.id.startsWith("app:")) "Напоминание Хаба" else "Календарь Хаба")
            .setContentText(if (entry.id.startsWith("app:")) "Сработало напоминание приложения" else "Время события")
            .setContentIntent(openHub(context))
            .setAutoCancel(true)
            .apply { if (quiet) setSilent(true) else setDefaults(Notification.DEFAULT_ALL) }
            .build()
        notifications(context).notify("calendar:${entry.id}", 1, notification)
    }

    fun alarmNotification(context: Context, id: String): Notification {
        channels(context)
        val screen = PendingIntent.getActivity(context, 328,
            Intent(context, CalendarAlarmActivity::class.java).putExtra("id", id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return NotificationCompat.Builder(context, "hub-calendar-alarm")
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle("Будильник Хаба")
            .setContentText(if (id.startsWith("app:")) "Сработало напоминание приложения" else "Время события в календаре")
            .setContentIntent(screen)
            .apply {
                if (Build.VERSION.SDK_INT < 34 || notifications(context).canUseFullScreenIntent()) {
                    setFullScreenIntent(screen, true)
                }
            }
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setOngoing(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, "Выключить", pending(context, STOP, id))
            .addAction(0, "Отложить на 5 минут", pending(context, SNOOZE, id))
            .build()
    }

    fun deliver(context: Context, isAlarm: Boolean) {
        if (!notificationsEnabled(context) || (isAlarm && !exactEnabled(context))) return
        val now = System.currentTimeMillis()
        val entries = load(context)
        // Неточный сигнал Android может прийти поздно. Для будильника ограничиваем задержку.
        val due = entries.filter {
            !it.fired && (it.kind == "alarm") == isAlarm && it.due <= now &&
                now - it.due <= (if (isAlarm) LATE_MS else 3_600_000L)
        }
        if (due.isEmpty()) {
            reschedule(context)
            return
        }
        val ids = due.map { it.id }.toSet()
        save(context, entries.map { if (it.id in ids) it.copy(fired = true) else it })
        channels(context)
        if (isAlarm) {
            val intent = Intent(context, CalendarAlarmService::class.java).putExtra("id", due.first().id)
            try { ContextCompat.startForegroundService(context, intent) }
            catch (_: IllegalStateException) { regular(context, due.first().copy(kind = "normal")) }
            catch (_: SecurityException) { regular(context, due.first().copy(kind = "normal")) }
        } else {
            due.forEach { regular(context, it) }
        }
        reschedule(context)
    }

    fun stop(context: Context, id: String, snooze: Boolean) {
        if (CalendarAlarmService.activeId != id) return
        context.stopService(Intent(context, CalendarAlarmService::class.java))
        if (snooze) {
            val entries = load(context).map { entry ->
                if (entry.id == id) entry.copy(due = System.currentTimeMillis() + SNOOZE_MS, fired = false) else entry
            }
            save(context, entries)
            reschedule(context)
        }
    }
}

class CalendarAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try {
            when (intent.action) {
                FIRE_ALARM -> CalendarSchedule.deliver(context, true)
                FIRE_REGULAR -> CalendarSchedule.deliver(context, false)
                STOP, SNOOZE -> intent.getStringExtra("id")?.let { CalendarSchedule.stop(context, it, intent.action == SNOOZE) }
                Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIME_CHANGED, Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_DATE_CHANGED,
                AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED -> CalendarSchedule.reschedule(context)
            }
        } catch (error: Exception) {
            android.util.Log.w("HubCalendar", "Не удалось обработать напоминание", error)
        }
    }
}

class CalendarAlarmService : Service() {
    companion object {
        var activeId: String? = null
            private set
    }

    private var player: MediaPlayer? = null
    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { stopSelf() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val id = intent?.getStringExtra("id") ?: run { stopSelf(); return START_NOT_STICKY }
        activeId = id
        val serviceType = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
        ServiceCompat.startForeground(this, ALARM_NOTIFICATION, CalendarSchedule.alarmNotification(this, id), serviceType)
        if (player == null) playTone(java.io.File(applicationInfo.dataDir, "alarm-tone.wav").takeIf { it.isFile })
        handler.removeCallbacks(timeout)
        handler.postDelayed(timeout, MAX_RING_MS)
        return START_NOT_STICKY
    }

    private fun playTone(custom: java.io.File?) {
        fun failed() {
            player?.release()
            player = null
            // Keep the visual alert and its actions even when both audio sources fail.
            if (custom != null) playTone(null)
        }
        try {
            val current = MediaPlayer()
            player = current
            current.apply {
                setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                if (custom != null) {
                    java.io.FileInputStream(custom).use { setDataSource(it.fd) }
                } else {
                    val uri = RingtoneManager.getActualDefaultRingtoneUri(this@CalendarAlarmService, RingtoneManager.TYPE_ALARM)
                        ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                    setDataSource(this@CalendarAlarmService, uri)
                }
                setWakeMode(this@CalendarAlarmService, android.os.PowerManager.PARTIAL_WAKE_LOCK)
                isLooping = true
                setOnPreparedListener { if (player === it) it.start() }
                setOnErrorListener { source, _, _ -> if (player === source) failed(); true }
                prepareAsync()
            }
        } catch (error: Exception) {
            android.util.Log.w("HubCalendar", "Аудио будильника недоступно", error)
            failed()
        }
    }

    override fun onDestroy() {
        handler.removeCallbacks(timeout)
        player?.release()
        player = null
        activeId = null
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}

// No event title, attachments or navigation to an unlocked profile on the lock screen.
class CalendarAlarmActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private var alarmId = ""
    private val check = object : Runnable {
        override fun run() {
            if (CalendarAlarmService.activeId != alarmId) finish()
            else handler.postDelayed(this, 500)
        }
    }

    override fun onCreate(state: android.os.Bundle?) {
        super.onCreate(state)
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(android.view.WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                android.view.WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        alarmId = intent.getStringExtra("id") ?: run { finish(); return }
        fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()
        val layout = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setPadding(dp(24),dp(24),dp(24),dp(24))
            setBackgroundColor(0xff191f1b.toInt())
        }
        fun line(label: String, size: Float) {
            layout.addView(android.widget.TextView(this).apply {
                text = label
                textSize = size
                gravity = android.view.Gravity.CENTER
                setTextColor(0xffffefdc.toInt())
                setPadding(0,dp(8),0,dp(8))
            })
        }
        line("Хаб · Будильник", 18f)
        line(android.text.format.DateFormat.getTimeFormat(this).format(java.util.Date()), 54f)
        line(if (alarmId.startsWith("app:")) "Напоминание приложения" else "Время события в календаре", 20f)
        fun action(label: String, snooze: Boolean) {
            val b = android.widget.Button(this).apply {
                text = label
                isAllCaps = false
                textSize = 17f
                setTextColor(if (snooze) 0xffffefdc.toInt() else 0xff191f1b.toInt())
                background = android.graphics.drawable.GradientDrawable().apply {
                    cornerRadius = dp(18).toFloat()
                    setColor(if (snooze) 0xff344139.toInt() else 0xffecc28b.toInt())
                }
                setOnClickListener {
                    CalendarSchedule.stop(this@CalendarAlarmActivity, alarmId, snooze)
                    finish()
                }
            }
            layout.addView(b,android.widget.LinearLayout.LayoutParams(-1, dp(58)).apply { topMargin=dp(12) })
        }
        action("Отложить на 5 минут",true)
        action("Выключить",false)
        setContentView(android.widget.ScrollView(this).apply { isFillViewport=true; addView(layout) })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        recreate()
    }

    override fun onResume() {
        super.onResume()
        handler.post(check)
    }

    override fun onPause() {
        handler.removeCallbacks(check)
        super.onPause()
    }
}
