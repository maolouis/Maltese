package com.maltese.pet.widget
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import com.maltese.pet.MainActivity
import com.maltese.pet.R

class PetWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) = ids.forEach { update(context, manager, it) }
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == ACTION_INTERACT) {
            val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
            if (id != AppWidgetManager.INVALID_APPWIDGET_ID) { val p = prefs(context); p.edit().putInt("mood_$id", PetWidgetState.nextMood(p.getInt("mood_$id", 0))).apply(); update(context, AppWidgetManager.getInstance(context), id) }
        } else if (intent.action == ACTION_CHARACTER) {
            val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
            if (id != AppWidgetManager.INVALID_APPWIDGET_ID) { val p = prefs(context); val c = PetWidgetState.character(p.getString("character_$id", null)); p.edit().putString("character_$id", PetWidgetState.nextCharacter(c).name).apply(); update(context, AppWidgetManager.getInstance(context), id) }
        } else super.onReceive(context, intent)
    }
    private fun update(context: Context, manager: AppWidgetManager, id: Int) {
        val p = prefs(context); val character = PetWidgetState.character(p.getString("character_$id", null)); val mood = PetWidgetState.mood(p.getInt("mood_$id", 0)); val v = RemoteViews(context.packageName, R.layout.widget_pet)
        v.setTextViewText(R.id.pet_widget_character, character.label); v.setTextViewText(R.id.pet_widget_mood, "${mood.title} · ${mood.line}"); v.setTextViewText(R.id.pet_widget_todo, "待办 ${TodoWidgetProvider.boundInstanceCount(context).coerceAtLeast(0)} 项 · 点击查看详情"); v.setTextViewText(R.id.pet_widget_status, "离线 · 使用本地缓存")
        v.setOnClickPendingIntent(R.id.pet_widget_image, broadcast(context, id, ACTION_INTERACT, 1)); v.setOnClickPendingIntent(R.id.pet_widget_character, broadcast(context, id, ACTION_CHARACTER, 2)); v.setOnClickPendingIntent(R.id.pet_widget_refresh, open(context, id)); v.setOnClickPendingIntent(R.id.pet_widget_root, open(context, id)); manager.updateAppWidget(id, v)
    }
    private fun open(c: Context, id: Int) = PendingIntent.getActivity(c, id * 16 + 10, Intent(c, MainActivity::class.java).putExtra(WidgetSlotModel.EXTRA_OPEN_TAB, WidgetSlotModel.TAB_TODO).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    private fun broadcast(c: Context, id: Int, action: String, purpose: Int) = PendingIntent.getBroadcast(c, id * 16 + purpose, Intent(c, PetWidgetProvider::class.java).setAction(action).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    private fun prefs(c: Context) = c.applicationContext.getSharedPreferences("pet_widget_state", Context.MODE_PRIVATE)
    companion object { const val ACTION_INTERACT = "com.maltese.pet.action.PET_INTERACT"; const val ACTION_CHARACTER = "com.maltese.pet.action.PET_CHARACTER" }
}
