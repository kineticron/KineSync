package dev.kineticron.kinesync.systemmedia

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.MediaMetadata as Metadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.MediaSession
import android.media.session.PlaybackState as State
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.service.notification.NotificationListenerService
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// Notification bodies are deliberately never requested or handled.
class MediaListenerService : NotificationListenerService() {
  companion object { @Volatile var connected = false }
  override fun onListenerConnected() { connected = true }
  override fun onListenerDisconnected() { connected = false }
  override fun onDestroy() { connected = false; super.onDestroy() }
}

class KineSyncSystemMediaModule : Module() {
  private val handler = Handler(Looper.getMainLooper())
  private val sessions = mutableMapOf<MediaSession.Token, Pair<String, MediaController>>()
  // Preserve session identity across foreground and picker resubscriptions.
  // Keep tokens only, never controllers or callbacks, while stopped.
  private val keys = linkedMapOf<MediaSession.Token, String>()
  private var inventoryLogged = false
  private var serial = 0L
  private var manager: MediaSessionManager? = null
  private val listener = MediaSessionManager.OnActiveSessionsChangedListener { changed() }
  private val callback = object : MediaController.Callback() {
    override fun onMetadataChanged(metadata: Metadata?) = changed()
    override fun onPlaybackStateChanged(state: State?) = changed()
    override fun onSessionDestroyed() = changed()
  }

  private fun changed() {
    if (manager != null) sendEvent("onChange", emptyMap<String, Any>())
  }

  override fun definition() = ModuleDefinition {
    Name("KineSyncSystemMedia")
    Events("onChange")
    AsyncFunction("requestAccess") {
      val ctx = requireNotNull(appContext.reactContext)
      ctx.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("snapshot") { snapshot() }.runOnQueue(Queues.MAIN)
    AsyncFunction("stop") { stop() }.runOnQueue(Queues.MAIN)
    AsyncFunction("command") { key: String, expected: String, action: String, position: Double ->
      try {
        val current = snapshot()["players"] as? List<*> ?: return@AsyncFunction false
        val row = current.filterIsInstance<Map<*, *>>().firstOrNull { it["session"] == key }
          ?: return@AsyncFunction false
        if (row["revision"] != expected || action !in (row["actions"] as List<*>)) return@AsyncFunction false
        val controls = sessions.values.first { it.first == key }.second.transportControls
        when (action) {
          "play" -> controls.play()
          "pause" -> controls.pause()
          "next" -> controls.skipToNext()
          "previous" -> controls.skipToPrevious()
          "seek" -> controls.seekTo(position.toLong().coerceIn(0L, (row["durationMs"] as Double).toLong()))
          else -> return@AsyncFunction false
        }
        true
      } catch (_: SecurityException) { stop(); false }
    }.runOnQueue(Queues.MAIN)
    OnDestroy { handler.post { stop() } }
  }

  private fun stop() {
    runCatching { manager?.removeOnActiveSessionsChangedListener(listener) }
    manager = null
    sessions.values.forEach { runCatching { it.second.unregisterCallback(callback) } }
    sessions.clear()
  }

  private fun unavailable(status: String): Map<String, Any> {
    stop()
    keys.clear()
    return mapOf("status" to status, "players" to emptyList<Any>())
  }

  private fun snapshot(): Map<String, Any> {
    val ctx = appContext.reactContext ?: return unavailable("unavailable")
    val component = ComponentName(ctx, MediaListenerService::class.java)
    try {
      val enabled = Settings.Secure.getString(ctx.contentResolver, "enabled_notification_listeners").orEmpty()
      if (enabled.split(':').none { ComponentName.unflattenFromString(it) == component }) return unavailable("denied")
      if (!MediaListenerService.connected) return unavailable("connecting")
      val service = ctx.getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
      if (manager == null) {
        service.addOnActiveSessionsChangedListener(listener, component, handler)
        manager = service
      }
      val active = service.getActiveSessions(component)
      val tokens = active.map { it.sessionToken }.toSet()
      for (token in sessions.keys.toList() - tokens) sessions.remove(token)?.second?.unregisterCallback(callback)
      keys.keys.retainAll(tokens)
      val players = active.map { controller ->
        val (key, player) = sessions.getOrPut(controller.sessionToken) {
          controller.registerCallback(callback, handler)
          keys.getOrPut(controller.sessionToken) { "${controller.packageName}:${++serial}" } to controller
        }
        describe(key, player)
      }
      return mapOf("status" to "ready", "players" to players)
    } catch (_: SecurityException) { return unavailable("denied") }
  }

  private fun describe(key: String, player: MediaController): Map<String, Any> {
    val meta = player.metadata
    val state = player.playbackState
    fun text(key: String) = meta?.getText(key)?.toString().orEmpty()
    if (!inventoryLogged && player.packageName == "com.spotify.music" && meta != null &&
        (appContext.reactContext?.applicationInfo?.flags ?: 0) and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
      val standard = meta.keySet().filter { it.matches(Regex("android[.]media[.]metadata[.][A-Z_]+")) }
      android.util.Log.d("KineSyncMedia", "Spotify metadata keys: $standard, other count: ${meta.keySet().size - standard.size}")
      inventoryLogged = true
    }
    val title = text(Metadata.METADATA_KEY_TITLE).ifBlank { text(Metadata.METADATA_KEY_DISPLAY_TITLE) }
    val artist = text(Metadata.METADATA_KEY_ARTIST).ifBlank { text(Metadata.METADATA_KEY_ALBUM_ARTIST) }
    val album = text(Metadata.METADATA_KEY_ALBUM)
    val duration = (meta?.getLong(Metadata.METADATA_KEY_DURATION) ?: 0L).coerceAtLeast(0L)
    val id = text(Metadata.METADATA_KEY_MEDIA_ID)
    val uri = text(Metadata.METADATA_KEY_MEDIA_URI)
    val playing = state?.state == State.STATE_PLAYING
    val updated = state?.lastPositionUpdateTime ?: 0L
    val actions = state?.actions ?: 0L
    fun supports(flag: Long) = (actions and flag) != 0L
    val allowed = buildList {
      if (supports(State.ACTION_PLAY or State.ACTION_PLAY_PAUSE)) add("play")
      if (supports(State.ACTION_PAUSE or State.ACTION_PLAY_PAUSE)) add("pause")
      if (supports(State.ACTION_SKIP_TO_NEXT)) add("next")
      if (supports(State.ACTION_SKIP_TO_PREVIOUS)) add("previous")
      if (duration > 0 && supports(State.ACTION_SEEK_TO)) add("seek")
    }
    val art = listOf(Metadata.METADATA_KEY_ALBUM_ART_URI, Metadata.METADATA_KEY_ART_URI,
      Metadata.METADATA_KEY_DISPLAY_ICON_URI).map { text(it) }.firstOrNull { it.startsWith("https://") }.orEmpty()
    return mapOf(
      "session" to key, "player" to player.packageName, "name" to player.packageName,
      "revision" to listOf(id, uri, title, artist, album, duration).joinToString("\u0000"),
      "id" to id, "uri" to uri, "title" to title, "artist" to artist, "album" to album,
      "durationMs" to duration.toDouble(), "artworkUrl" to art, "playing" to playing,
      "speed" to (state?.playbackSpeed?.toDouble() ?: 0.0),
      "positionMs" to (state?.position ?: -1L).toDouble(),
      "ageMs" to if (updated > 0) (SystemClock.elapsedRealtime() - updated).toDouble() else -1.0,
      "actions" to allowed
    )
  }
}
