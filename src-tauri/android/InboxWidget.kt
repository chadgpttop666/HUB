package local.hub.mobile2

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

internal const val OPEN_INBOX_WIDGET = "local.hub.mobile2.OPEN_INBOX_WIDGET"

class InboxWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val intent = Intent(context, HubActivity::class.java).setAction(OPEN_INBOX_WIDGET)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val open = PendingIntent.getActivity(context, 529, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val view = RemoteViews(context.packageName, R.layout.hub_inbox_widget)
        view.setOnClickPendingIntent(R.id.hub_inbox_widget_body, open)
        manager.updateAppWidget(ids, view)
    }
}
