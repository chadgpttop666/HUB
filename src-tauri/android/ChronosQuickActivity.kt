package local.hub.mobile2

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.InputFilter
import android.util.Base64
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.Chronometer
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal object QuickChronos {
    private const val KEY = "hub-chronos-quick"
    private const val RESUME_MS = 6 * 60 * 60 * 1000L

    private fun preferences(context: Context) = context.getSharedPreferences(KEY, Context.MODE_PRIVATE)

    private fun key(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY, null) as? SecretKey)?.let { return it }
        check(create) { "Ключ виджета недоступен" }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
        }.generateKey()
    }

    private fun load(context: Context): JSONObject {
        val stored = preferences(context).getString("sealed", null) ?: return JSONObject()
        val sealed = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, sealed.copyOfRange(0, 12)))
        return JSONObject(cipher.doFinal(sealed, 12, sealed.size - 12).toString(Charsets.UTF_8))
    }

    private fun save(context: Context, state: JSONObject) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(true))
        val sealed = cipher.iv + cipher.doFinal(state.toString().toByteArray(Charsets.UTF_8))
        check(preferences(context).edit().putString("sealed", Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()) {
            "Не удалось сохранить занятие"
        }
    }

    private fun actions(state: JSONObject) = state.optJSONArray("actions") ?: JSONArray()
    private fun id(timer: JSONObject?) = timer?.optString("id")

    fun canResume(timer: JSONObject?, at: Long): Boolean {
        val end = timer?.optLong("endedAt", 0) ?: 0
        return end > 0 && at - end in 0 until RESUME_MS
    }

    private fun project(view: JSONObject, edits: JSONArray): JSONObject {
        for (i in 0 until edits.length()) {
            val edit = edits.getJSONObject(i)
            val at = edit.getLong("at")
            val active = view.optJSONObject("active")
            val matches = id(active) == idOrNull(edit, "expected")
            if (matches && active != null) {
                val end = maxOf(at, active.getLong("startedAt") + 1)
                view.put("latest", active.put("endedAt", end)).remove("active")
            }
            if (edit.getString("kind") == "stop") continue
            val latest = view.optJSONObject("latest")
            val resume = if (id(latest) == idOrNull(edit, "resumeId") && canResume(latest, at)) latest else null
            val preceding = if (resume == null) 0 else
                resume.optLong("precedingMs", 0) + resume.getLong("endedAt") - resume.getLong("startedAt")
            val next = JSONObject().put("id", edit.getString("id")).put("name", edit.getString("name"))
                .put("startedAt", at).put("precedingMs", preceding)
            if (active == null || matches || active.optLong("openedAt", active.optLong("startedAt")) <= at) {
                view.put("active", next)
            }
        }
        return view
    }

    private fun idOrNull(value: JSONObject, key: String) = if (value.isNull(key)) null else value.getString(key)
    private fun projected(state: JSONObject) = project(state.optJSONObject("view") ?: JSONObject(), actions(state))

    private fun updateWidget(context: Context, view: JSONObject) {
        val timer = view.optJSONObject("active")?.let {
            WidgetTimer().apply {
                startedAt = it.getLong("startedAt")
                precedingMs = it.optLong("precedingMs", 0)
            }
        }
        ChronosWidget.store(context, timer)
    }

    @Synchronized
    fun current(context: Context): JSONObject = projected(load(context))

    @Synchronized
    fun queue(context: Context): JSONArray = actions(load(context))

    fun enabled(context: Context) = AppWidgetManager.getInstance(context)
        .getAppWidgetIds(ComponentName(context, ChronosWidget::class.java)).isNotEmpty()

    @Synchronized
    fun publish(context: Context, view: JSONObject, ack: JSONArray) {
        val state = load(context)
        val done = (0 until ack.length()).map { ack.getString(it) }.toSet()
        val remaining = JSONArray()
        val queue = actions(state)
        for (i in 0 until queue.length()) {
            val action = queue.getJSONObject(i)
            if (action.getString("id") !in done) remaining.put(action)
        }
        val next = JSONObject().put("view", view).put("actions", remaining)
        save(context, next)
        updateWidget(context, projected(next))
    }

    @Synchronized
    fun legacyTicker(context: Context, timer: WidgetTimer?) {
        if (!enabled(context)) return
        val state = load(context)
        if (!state.has("view") && actions(state).length() == 0) ChronosWidget.store(context, timer)
    }

    @Synchronized
    fun edit(context: Context, kind: String, text: String = "") {
        val state = load(context)
        val view = projected(load(context))
        val active = view.optJSONObject("active")
        val latest = view.optJSONObject("latest")
        val name = text.trim()
        val at = System.currentTimeMillis()
        if (kind == "stop" && active == null) return
        if (kind == "start") {
            require(name.isNotEmpty() && name.length <= 180) { "Введите название до 180 символов" }
            if (active?.optString("name") == name) return
        }
        val queue = actions(state)
        require(queue.length() < 512) { "Откройте Хаб, чтобы сохранить действия в журнал" }
        val resume = if (active == null && canResume(latest, at) && latest?.optString("name")?.equals(name, true) == true) id(latest) else null
        queue.put(JSONObject().put("id", UUID.randomUUID().toString()).put("kind", kind)
            .put("expected", id(active) ?: JSONObject.NULL).put("resumeId", resume ?: JSONObject.NULL)
            .put("name", name).put("at", at))
        state.put("actions", queue)
        save(context, state)
        updateWidget(context, projected(state))
    }
}

class ChronosQuickActivity : Activity() {
    private lateinit var container: LinearLayout
    private var ticker: Chronometer? = null
    private var error: TextView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN)
        val padding = (18 * resources.displayMetrics.density).toInt()
        container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, padding)
            isFocusableInTouchMode = true
        }
        setContentView(ScrollView(this).apply { addView(container) })
        window.setLayout((resources.displayMetrics.widthPixels * 0.9).toInt(), ViewGroup.LayoutParams.WRAP_CONTENT)
        redraw()
    }

    override fun onStop() {
        ticker?.stop()
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        redraw()
    }

    override fun onRestart() {
        super.onRestart()
        redraw()
    }

    private fun label(text: String, size: Float) = TextView(this).apply {
        this.text = text
        textSize = size
        container.addView(this)
    }

    private fun button(text: String, action: () -> Unit) {
        container.addView(Button(this).apply {
            this.text = text
            isAllCaps = false
            setOnClickListener {
                try { action() }
                catch (e: Exception) { showError(e) }
            }
        })
    }

    private fun showError(e: Exception) {
        val message = e.message ?: "Не удалось открыть данные виджета"
        error?.text = message
    }

    private fun redraw() {
        ticker?.stop()
        container.removeAllViews()
        label("Хронос", 24f)
        error = label("", 14f)
        try {
            val view = QuickChronos.current(this)
            val active = view.optJSONObject("active")
            val latest = view.optJSONObject("latest")
            if (active != null) {
                label(active.getString("name"), 18f)
                val elapsed = active.optLong("precedingMs", 0) +
                    (System.currentTimeMillis() - active.getLong("startedAt")).coerceAtLeast(0)
                ticker = Chronometer(this).apply {
                    textSize = 24f
                    base = SystemClock.elapsedRealtime() - elapsed
                    container.addView(this)
                    start()
                }
                button("Завершить занятие") { edit("stop") }
            } else {
                label("Нет активного занятия", 18f)
                if (latest != null && QuickChronos.canResume(latest, System.currentTimeMillis())) {
                    val name = latest.getString("name")
                    button("Продолжить «$name»") { edit("start", name) }
                }
            }
            val field = EditText(this).apply {
                hint = "Название занятия"
                isSingleLine = true
                filters = arrayOf(InputFilter.LengthFilter(180))
                imeOptions = EditorInfo.IME_ACTION_GO
            }
            container.addView(field)
            field.setOnEditorActionListener { _, action, _ ->
                if (action != EditorInfo.IME_ACTION_GO) false else {
                    try { edit("start", field.text.toString()) }
                    catch (e: Exception) { showError(e) }
                    true
                }
            }
            button("Начать занятие") { edit("start", field.text.toString()) }
            val pins = view.optJSONArray("pins") ?: JSONArray()
            for (i in 0 until minOf(pins.length(), 20)) {
                val name = pins.getString(i)
                if (name != active?.optString("name")) button(name) { edit("start", name) }
            }
        } catch (e: Exception) {
            showError(e)
        }
        button("Открыть Хаб") {
            ChronosWidget.refresh(this)
            startActivity(Intent(this, HubActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            finish()
        }
        container.requestFocus()
    }

    private fun edit(kind: String, name: String = "") {
        QuickChronos.edit(this, kind, name)
        redraw()
    }
}
