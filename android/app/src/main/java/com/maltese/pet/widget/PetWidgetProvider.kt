package com.maltese.pet.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.widget.RemoteViews
import com.maltese.pet.MainActivity
import com.maltese.pet.R
import java.util.concurrent.ConcurrentHashMap

class PetWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val cache = TodoWidgetProvider.readCache(context)
        val online = isOnline(context)
        for (id in ids) {
            try {
                render(context, manager, id, cache, online)
            } catch (_: RuntimeException) {
                // A host can remove an instance between enumeration and update.
                continue
            }
        }
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        manager: AppWidgetManager,
        id: Int,
        options: Bundle,
    ) {
        onUpdate(context, manager, intArrayOf(id))
    }

    override fun onDeleted(context: Context, ids: IntArray) {
        val editor = prefs(context).edit()
        for (id in ids) {
            PetWidgetState.keysForDeletion(id).forEach(editor::remove)
            gates.remove(id)
        }
        editor.apply()
    }

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        if (action != ACTION_INTERACT && action != ACTION_CHARACTER && action != ACTION_PET_REFRESH) {
            super.onReceive(context, intent)
            return
        }

        val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        val manager = AppWidgetManager.getInstance(context) ?: return
        if (id !in boundIds(context, manager)) return

        val store = prefs(context)
        when (action) {
            ACTION_INTERACT -> {
                val key = PetWidgetState.moodKey(id)
                store.edit().putInt(key, PetWidgetState.nextMood(store.getInt(key, 0))).apply()
            }
            ACTION_CHARACTER -> {
                val key = PetWidgetState.characterKey(id)
                val current = PetWidgetState.character(store.getString(key, null))
                store.edit().putString(key, PetWidgetState.nextCharacter(current).name).apply()
            }
            ACTION_PET_REFRESH -> {
                val gate = gates.computeIfAbsent(id) { RefreshGate() }
                if (!gate.accept(SystemClock.elapsedRealtime())) return
            }
        }
        onUpdate(context, manager, intArrayOf(id))
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences("pet_widget_state", Context.MODE_PRIVATE)

    private fun isOnline(context: Context): Boolean = runCatching {
        val network = context.getSystemService(ConnectivityManager::class.java) ?: return false
        network.getNetworkCapabilities(network.activeNetwork)
            ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
    }.getOrDefault(false)

    private fun render(
        context: Context,
        manager: AppWidgetManager,
        id: Int,
        cache: WidgetCache?,
        online: Boolean,
    ) {
        val store = prefs(context)
        val character = PetWidgetState.character(store.getString(PetWidgetState.characterKey(id), null))
        val mood = PetWidgetState.mood(store.getInt(PetWidgetState.moodKey(id), 0))
        val width = manager.getAppWidgetOptions(id).getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
        val wide = PetWidgetState.expanded(width)
        val views = RemoteViews(context.packageName, R.layout.widget_pet)
        views.setImageViewResource(R.id.pet_widget_image, imageFor(character, mood))
        views.setContentDescription(
            R.id.pet_widget_image,
            context.getString(R.string.pet_touch, character.label, mood.title),
        )
        views.setTextViewText(R.id.pet_widget_character, character.label)
        views.setTextViewText(R.id.pet_widget_mood, if (wide) "${mood.title} · ${mood.line}" else mood.title)
        views.setTextViewText(R.id.pet_widget_todo, PetWidgetState.summary(cache))
        val status = when {
            cache == null -> context.getString(R.string.pet_no_cache)
            cache.needsLogin -> context.getString(R.string.pet_login)
            else -> PetWidgetState.compactStatus(online, cache.lastSuccessAtMs)
        }
        views.setTextViewText(R.id.pet_widget_status, status)
        views.setTextViewText(R.id.pet_widget_dot, if (online) "●" else "○")
        views.setViewVisibility(R.id.pet_widget_actions, if (wide) View.VISIBLE else View.GONE)

        fun bind(view: Int, purpose: PetAction, action: String) {
            val intent = Intent(context, PetWidgetProvider::class.java)
                .setAction(action)
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
            val code = PetWidgetState.requestCodeFor(id, purpose)
            views.setOnClickPendingIntent(view, PendingIntent.getBroadcast(context, code, intent, FLAGS))
        }

        fun open(purpose: PetAction, tab: String): PendingIntent {
            val intent = Intent(context, MainActivity::class.java)
                .putExtra(WidgetSlotModel.EXTRA_OPEN_TAB, tab)
                .putExtra(WidgetSlotModel.EXTRA_WIDGET_ID, id)
                .putExtra(WidgetSlotModel.EXTRA_FOCUS_ADD, purpose == PetAction.ADD)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            if (purpose == PetAction.TODO) {
                val first = cache?.items?.firstOrNull { !it.completed }
                intent.putExtra(WidgetSlotModel.EXTRA_TODO_ID, first?.id)
            }
            return PendingIntent.getActivity(context, PetWidgetState.requestCodeFor(id, purpose), intent, FLAGS)
        }

        bind(R.id.pet_widget_image, PetAction.INTERACT, ACTION_INTERACT)
        bind(R.id.pet_widget_character, PetAction.CHARACTER, ACTION_CHARACTER)
        bind(R.id.pet_widget_refresh, PetAction.REFRESH, ACTION_PET_REFRESH)
        val todo = open(PetAction.TODO, WidgetSlotModel.TAB_TODO)
        views.setOnClickPendingIntent(R.id.pet_widget_root, todo)
        views.setOnClickPendingIntent(R.id.pet_widget_todo, todo)
        views.setOnClickPendingIntent(R.id.pet_widget_chat, open(PetAction.CHAT, WidgetSlotModel.TAB_CHAT))
        views.setOnClickPendingIntent(R.id.pet_widget_add, open(PetAction.ADD, WidgetSlotModel.TAB_TODO))
        manager.updateAppWidget(id, views)
    }

    private fun imageFor(character: PetCharacter, mood: PetMood): Int {
        val bai = character == PetCharacter.XIAOBAI
        return when (mood) {
            PetMood.HAPPY -> if (bai) R.drawable.pet_bai_happy else R.drawable.pet_mao_happy
            PetMood.CURIOUS -> if (bai) R.drawable.pet_bai_curious else R.drawable.pet_mao_curious
            PetMood.SLEEPY -> if (bai) R.drawable.pet_bai_sleepy else R.drawable.pet_mao_sleepy
        }
    }

    companion object {
        private const val ACTION_INTERACT = "com.maltese.pet.action.PET_INTERACT"
        private const val ACTION_CHARACTER = "com.maltese.pet.action.PET_CHARACTER"
        private const val ACTION_PET_REFRESH = "com.maltese.pet.action.PET_REFRESH"
        private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        private val gates = ConcurrentHashMap<Int, RefreshGate>()

        private fun boundIds(context: Context, manager: AppWidgetManager) = runCatching {
            manager.getAppWidgetIds(ComponentName(context, PetWidgetProvider::class.java))
        }.getOrDefault(intArrayOf())

        fun updateAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context) ?: return
            val ids = boundIds(context, manager)
            if (ids.isNotEmpty()) PetWidgetProvider().onUpdate(context, manager, ids)
        }
    }
}
