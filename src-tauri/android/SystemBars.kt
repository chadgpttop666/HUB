package local.hub.mobile2

import android.Manifest
import app.tauri.plugin.JSObject
import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import androidx.core.content.FileProvider
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class BarColorArgs {
    lateinit var color: String
}

@InvokeArg
class BookShareArgs {
    lateinit var name: String
}

@InvokeArg
class PdfOpenArgs {
    lateinit var uri: String
}

@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.CAMERA], alias = "camera"), Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone")])
class SystemBars(private val activity: Activity) : Plugin(activity) {
    @Command
    fun accessKey(invoke: Invoke) = PrivateAccess.invoke(activity, invoke)

    @Command
    fun phoneAction(invoke: Invoke) {
        val args = invoke.parseArgs(AccessArgs::class.java)
        activity.runOnUiThread {
            val hub = activity as HubActivity
            if (args.op == "preview") {
                hub.shield(args.value != "off")
                invoke.resolve(JSObject())
                return@runOnUiThread
            }
            val item = hub.incoming
            hub.incoming = null
            if (item == null) {
                invoke.resolve(JSObject())
                return@runOnUiThread
            }
            Thread {
                try {
                    val result = JSObject()
                    val text = item.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
                    require(text.length <= 64000)
                    result.put("text",text)
                    @Suppress("DEPRECATION")
                    val uri = item.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
                    if (uri != null) {
                        require(uri.scheme == "content" && uri.authority?.startsWith(activity.packageName) == false)
                        require((item.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0)
                        val bytes = java.io.ByteArrayOutputStream()
                        activity.contentResolver.openInputStream(uri)!!.use { input ->
                            val buffer = ByteArray(16384)
                            while (true) {
                                val n = input.read(buffer)
                                if (n < 0) break
                                require(bytes.size()+n <= 8*1024*1024)
                                bytes.write(buffer,0,n)
                            }
                        }
                        result.put("data",android.util.Base64.encodeToString(bytes.toByteArray(),android.util.Base64.NO_WRAP))
                        result.put("mime",activity.contentResolver.getType(uri) ?: "application/octet-stream")
                        activity.contentResolver.query(uri,arrayOf(android.provider.OpenableColumns.DISPLAY_NAME),null,null,null)?.use {
                            if (it.moveToFirst()) result.put("name",it.getString(0))
                        }
                    }
                    invoke.resolve(result)
                } catch (_:Exception) {invoke.reject("Не удалось принять файл. Проверьте доступ и размер до 8 МиБ.")}
            }.start()
        }
    }

    @Command
    fun camera(invoke: Invoke) {
        if (getPermissionState("camera") == PermissionState.GRANTED) invoke.resolve()
        else requestPermissionForAlias("camera", invoke, "cameraResult")
    }

    @PermissionCallback
    fun cameraResult(invoke: Invoke) {
        if (getPermissionState("camera") == PermissionState.GRANTED) invoke.resolve()
        else invoke.reject("Доступ к камере запрещён")
    }

    @Command
    fun microphone(invoke: Invoke) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) invoke.resolve()
        else requestPermissionForAlias("microphone", invoke, "microphoneResult")
    }

    @PermissionCallback
    fun microphoneResult(invoke: Invoke) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) invoke.resolve()
        else invoke.reject("Доступ к микрофону запрещён")
    }

    @Command
    fun setColor(invoke: Invoke) {
        val color = invoke.parseArgs(BarColorArgs::class.java).color
        if (!Regex("^#[0-9a-fA-F]{6}$").matches(color)) {
            invoke.reject("Нужен цвет темы в формате RGB")
            return
        }
        activity.runOnUiThread {
            (activity as HubActivity).setBarColor(Color.parseColor(color))
            invoke.resolve()
        }
    }

    @Command
    fun openPdf(invoke: Invoke) {
        val uri = Uri.parse(invoke.parseArgs(PdfOpenArgs::class.java).uri)
        if (uri.scheme != "content") {
            invoke.reject("Файл PDF недоступен")
            return
        }
        activity.runOnUiThread {
            try {
                val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/pdf")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                view.clipData = ClipData.newUri(activity.contentResolver, "PDF", uri)
                activity.startActivity(view)
                invoke.resolve()
            } catch (_: Exception) { invoke.reject("Не найдено приложение для PDF") }
        }
    }

    @Command
    fun shareBookImage(invoke: Invoke) {
        val name = invoke.parseArgs(BookShareArgs::class.java).name
        if (!Regex("^hub-review-[a-f0-9]{16}\\.png$").matches(name)) {
            invoke.reject("Недопустимое имя файла")
            return
        }
        val file = File(File(activity.cacheDir, "hub-book-share"), name)
        activity.runOnUiThread {
            try {
                val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.update-files", file)
                val share = Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                share.clipData = ClipData.newUri(activity.contentResolver, "Книжная рецензия", uri)
                activity.startActivity(Intent.createChooser(share, "Поделиться рецензией"))
                invoke.resolve()
            } catch (_: Exception) { invoke.reject("Не удалось открыть меню отправки PNG") }
        }
    }
}
