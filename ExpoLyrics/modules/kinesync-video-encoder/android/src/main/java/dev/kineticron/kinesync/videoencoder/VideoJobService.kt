package dev.kineticron.kinesync.videoencoder

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper

/**
 * Keeps KineSync running while a lyrics video is made and the app is in the
 * background: a foreground service with a progress notification (and Cancel).
 * The frames are still drawn by the app's JavaScript; this only keeps the
 * process alive and in the foreground's priority until the video is done.
 * When it ends, a "ready" notification opens KineSync to share or save it.
 */
class VideoJobService : Service() {
  companion object {
    private const val CHANNEL_ID = "kinesync_lyrics_videos"
    private const val WORKING_ID = 7301
    private const val DONE_ID = 7302
    private const val ACTION_START = "start"
    private const val ACTION_CANCEL = "cancel"

    /** Called when Cancel is tapped in the notification (set by the module, which tells JavaScript). */
    @Volatile var onCancelRequested: (() -> Unit)? = null
    /** The running service, once Android has started it. */
    @Volatile private var instance: VideoJobService? = null
    /** What to do when it starts, if the work ended before Android started it. */
    @Volatile private var pendingEnd: Pair<String?, String?>? = null
    @Volatile private var lastFraction = 0.0
    private val main = Handler(Looper.getMainLooper())

    /** Called while KineSync is in front (Android only lets a foreground service start then). */
    fun start(context: Context, title: String) {
      pendingEnd = null
      lastFraction = 0.0
      val intent = Intent(context, VideoJobService::class.java).setAction(ACTION_START).putExtra("title", title)
      if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
    }

    fun progress(fraction: Double) {
      lastFraction = fraction
      main.post { instance?.notifyProgress(fraction) }
    }

    /** `message` null: the work was cancelled or failed and nothing is shown afterwards. */
    fun done(title: String?, message: String?) {
      main.post {
        val service = instance
        if (service != null) service.finish(title, message) else pendingEnd = title to message
      }
    }
  }

  private var title = "Making the lyrics video"

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_START -> {
        title = intent.getStringExtra("title") ?: title
        instance = this
        // startForegroundService must always be answered with startForeground, even if the work already ended.
        goForeground(lastFraction)
        pendingEnd?.let { (endTitle, message) -> pendingEnd = null; finish(endTitle, message) }
      }
      ACTION_CANCEL -> onCancelRequested?.invoke()
      // Restarted by the system after the process died: the video is gone with it.
      else -> stopSelf()
    }
    return START_NOT_STICKY
  }

  private fun manager() = getSystemService(NOTIFICATION_SERVICE) as NotificationManager

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT >= 26 && manager().getNotificationChannel(CHANNEL_ID) == null) {
      manager().createNotificationChannel(
        NotificationChannel(CHANNEL_ID, "Lyrics videos", NotificationManager.IMPORTANCE_LOW).apply {
          description = "Progress of a lyrics video being made, and when it is ready"
          setShowBadge(false)
        },
      )
    }
  }

  private fun openApp(): PendingIntent? = packageManager.getLaunchIntentForPackage(packageName)?.let {
    PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  private fun builder(): Notification.Builder {
    ensureChannel()
    return if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL_ID) else @Suppress("DEPRECATION") Notification.Builder(this)
  }

  private fun working(fraction: Double): Notification {
    val cancel = PendingIntent.getService(this, 1, Intent(this, VideoJobService::class.java).setAction(ACTION_CANCEL),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val percent = (fraction.coerceIn(0.0, 1.0) * 100).toInt()
    return builder()
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle(title)
      .setContentText("$percent%")
      .setProgress(100, percent, false)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(openApp())
      .addAction(Notification.Action.Builder(null, "Cancel", cancel).build())
      .build()
  }

  private fun goForeground(fraction: Double) {
    val notification = working(fraction)
    when {
      Build.VERSION.SDK_INT >= 35 -> startForeground(WORKING_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING)
      Build.VERSION.SDK_INT >= 29 -> startForeground(WORKING_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      else -> startForeground(WORKING_ID, notification)
    }
  }

  internal fun notifyProgress(fraction: Double) {
    // Allowed without the notification permission: a foreground service's own notification.
    runCatching { manager().notify(WORKING_ID, working(fraction)) }
  }

  internal fun finish(doneTitle: String?, message: String?) {
    if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true)
    if (message != null) {
      // Needs the notification permission on Android 13 and later; without it, the pill in the app still shows.
      runCatching {
        manager().notify(DONE_ID, builder()
          .setSmallIcon(applicationInfo.icon)
          .setContentTitle(doneTitle ?: "Lyrics video ready")
          .setContentText(message)
          .setAutoCancel(true)
          .setContentIntent(openApp())
          .build())
      }
    }
    instance = null
    stopSelf()
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    // Android 15's limit on media processing: stop rather than be stopped.
    onCancelRequested?.invoke()
    finish(null, null)
  }

  override fun onDestroy() {
    if (instance === this) instance = null
    super.onDestroy()
  }
}
