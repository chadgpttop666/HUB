package local.hub.mobile2

import android.graphics.Color
import android.content.Intent
import android.os.Bundle
import android.view.View
import androidx.core.graphics.ColorUtils
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class HubActivity : TauriActivity() {
    var incoming: Intent? = null
    fun shield(enabled: Boolean) {
        getSharedPreferences("privacy", MODE_PRIVATE).edit().putBoolean("shield", enabled).apply()
        val flag = android.view.WindowManager.LayoutParams.FLAG_SECURE
        if (enabled) window.addFlags(flag) else window.clearFlags(flag)
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        shield(getSharedPreferences("privacy", MODE_PRIVATE).getBoolean("shield", true))
        if (intent.action == Intent.ACTION_SEND && savedInstanceState == null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0) incoming = intent
        if (openLegacyChronos(intent)) {
            finish()
            return
        }
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            window.isStatusBarContrastEnforced = false
        }
        setBarColor(Color.rgb(13, 21, 17))
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val system = insets.getInsetsIgnoringVisibility(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(system.left, system.top, system.right, maxOf(system.bottom, keyboard.bottom))
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(content)
    }

    override fun onResume() {
        super.onResume()
        CalendarSchedule.reschedule(this)
    }

    override fun onNewIntent(intent: Intent) {
        if (intent.action == OPEN_INBOX_WIDGET) setIntent(intent)
        if (intent.action == Intent.ACTION_SEND) incoming = intent
        super.onNewIntent(intent)
        openLegacyChronos(intent)
    }

    private fun openLegacyChronos(intent: Intent): Boolean {
        if (intent.action != OPEN_CHRONOS_WIDGET) return false
        intent.action = null
        ChronosWidget.refresh(this)
        startActivity(ChronosWidget.quickIntent(this))
        return true
    }

    fun setBarColor(color: Int) {
        // Android 15+ рисует прозрачную статусную строку поверх фона корневого View.
        val content = findViewById<View>(android.R.id.content)
        content.setBackgroundColor(color)
        WindowCompat.getInsetsController(window, content).isAppearanceLightStatusBars =
            ColorUtils.calculateLuminance(color) > 0.179
    }
}
