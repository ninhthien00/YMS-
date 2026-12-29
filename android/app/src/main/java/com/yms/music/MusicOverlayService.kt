package com.yms.music

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Logger

/**
 * Independent Android Foreground Service for YMS Floating Overlay Window.
 * Does NOT create or own any AudioPlayer instance; strictly displays and updates
 * the WindowManager overlay while keeping lifecycle decoupled from MainActivity.
 */
class MusicOverlayService : Service() {

    companion object {
        private const val TAG = "YMSMusicOverlayService"
        private const val CHANNEL_ID = "yms_floating_overlay_channel"
        private const val CHANNEL_NAME = "YMS Floating Overlay"
        private const val NOTIFICATION_ID = 9402

        const val ACTION_START_OVERLAY = "com.yms.music.action.START_OVERLAY"
        const val ACTION_UPDATE_OVERLAY = "com.yms.music.action.UPDATE_OVERLAY"
        const val ACTION_STOP_OVERLAY = "com.yms.music.action.STOP_OVERLAY"
        const val EXTRA_STATE_JSON = "extra_overlay_state_json"

        @Volatile
        var isRunning: Boolean = false
            private set

        fun startOrUpdate(context: Context, state: FloatingBubbleController.FloatingState, action: String = ACTION_START_OVERLAY): OverlayManager.OverlayOpResult {
            val appCtx = context.applicationContext
            if (!OverlayManager.hasOverlayPermission(appCtx)) {
                OverlayManager.removeWindow(appCtx)
                return OverlayManager.OverlayOpResult(
                    success = false,
                    code = "PERMISSION_DENIED",
                    message = "SYSTEM_ALERT_WINDOW / Settings.canDrawOverlays() is not granted.",
                    active = false
                )
            }
            val lc = PlaybackStateStore.getLifecycleSnapshot()
            val hasNativeLocal = NativeLocalAudioEngine.hasLoadedQueue()
            if (!lc.webViewAlive && !hasNativeLocal) {
                OverlayManager.removeWindow(appCtx)
                return OverlayManager.OverlayOpResult(
                    success = false,
                    code = "WEBVIEW_NOT_ALIVE",
                    message = "Playback host is not active; floating overlay was not started.",
                    active = false
                )
            }
            if (!lc.screenInteractive) {
                OverlayManager.removeWindow(appCtx)
                return OverlayManager.OverlayOpResult(
                    success = false,
                    code = "SCREEN_LOCKED",
                    message = "Screen is off/locked; floating overlay skipped while lockscreen MediaSession remains active.",
                    active = false
                )
            }

            OverlayManager.savePersistedState(appCtx, state)
            if (isRunning && action == ACTION_UPDATE_OVERLAY) {
                return OverlayManager.showOrUpdate(appCtx, state)
            }
            val intent = Intent(appCtx, MusicOverlayService::class.java).apply {
                this.action = action
                putExtra(EXTRA_STATE_JSON, state.toJSObject().toString())
            }

            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    ContextCompat.startForegroundService(appCtx, intent)
                } else {
                    appCtx.startService(intent)
                }
                // Also render immediately when permitted so UI stays responsive before onStartCommand
                OverlayManager.showOrUpdate(appCtx, state)
            } catch (t: Throwable) {
                Logger.error(TAG, "Failed to start MusicOverlayService", t)
                OverlayManager.removeWindow(appCtx)
                OverlayManager.OverlayOpResult(
                    success = false,
                    code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t is android.app.ForegroundServiceStartNotAllowedException) {
                        "FGS_NOT_ALLOWED"
                    } else {
                        "SERVICE_START_ERROR"
                    },
                    message = t.message ?: "Failed to start MusicOverlayService",
                    active = false
                )
            }
        }

        fun stop(context: Context) {
            val appCtx = context.applicationContext
            OverlayManager.removeWindow(appCtx)
            try {
                appCtx.stopService(Intent(appCtx, MusicOverlayService::class.java))
            } catch (t: Throwable) {
                Logger.warn(TAG, "stopService warning: ${t.message}")
            }
        }
    }

    private var foregroundStarted = false

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        createNotificationChannelIfNeeded()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START_OVERLAY

        if (action == ACTION_STOP_OVERLAY) {
            val prevState = OverlayManager.loadPersistedState(applicationContext)
            if (!foregroundStarted) {
                ensureForegroundSafely(prevState)
            }
            val closedState = prevState.copy(
                active = false,
                lastAction = "close",
                updatedAt = System.currentTimeMillis()
            )
            OverlayManager.savePersistedState(applicationContext, closedState)
            stopServiceAndRelease()
            return START_NOT_STICKY
        }

        val stateJson = intent?.getStringExtra(EXTRA_STATE_JSON)
        val previous = OverlayManager.loadPersistedState(applicationContext)
        val parsedState = try {
            if (!stateJson.isNullOrBlank()) {
                val merged = FloatingBubbleController.FloatingState.fromJSObject(JSObject(stateJson), previous)
                if (merged.savedX < 0 && previous.savedX >= 0) {
                    merged.copy(savedX = previous.savedX, savedY = previous.savedY)
                } else {
                    merged
                }
            } else {
                previous
            }
        } catch (_: Throwable) {
            previous
        }

        // Guarantee Android 8+ FGS startForeground() contract before checking window attachment
        ensureForegroundSafely(parsedState)

        if (!OverlayManager.hasOverlayPermission(applicationContext)) {
            Logger.warn(TAG, "Overlay permission revoked or missing; stopping MusicOverlayService")
            stopServiceAndRelease()
            return START_NOT_STICKY
        }

        val opResult = OverlayManager.showOrUpdate(applicationContext, parsedState.copy(active = true))
        if (!opResult.success) {
            Logger.warn(TAG, "Overlay showOrUpdate failed (${opResult.code}): ${opResult.message}")
            stopServiceAndRelease()
            return START_NOT_STICKY
        }

        return START_NOT_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (isRunning && OverlayManager.isOverlayShowing()) {
            OverlayManager.onScreenConfigurationChanged(applicationContext)
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        val prevState = OverlayManager.loadPersistedState(applicationContext)
        OverlayManager.savePersistedState(
            applicationContext,
            prevState.copy(active = false, lastAction = "task_removed", updatedAt = System.currentTimeMillis())
        )
        stopServiceAndRelease()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isRunning = false
        foregroundStarted = false
        OverlayManager.removeWindow(applicationContext)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun stopServiceAndRelease() {
        isRunning = false
        OverlayManager.removeWindow(applicationContext)
        try {
            if (foregroundStarted) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                } else {
                    @Suppress("DEPRECATION")
                    stopForeground(true)
                }
                foregroundStarted = false
            }
        } catch (_: Throwable) {
            // Ignore foreground teardown errors
        }
        stopSelf()
    }

    private fun ensureForegroundSafely(state: FloatingBubbleController.FloatingState) {
        try {
            val notification = buildNotification(state)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceCompat.startForeground(
                    this,
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundStarted = true
        } catch (t: Throwable) {
            foregroundStarted = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t is android.app.ForegroundServiceStartNotAllowedException) {
                Logger.error(TAG, "startForeground blocked by OS background policy", t)
            } else if (t is SecurityException) {
                Logger.error(TAG, "startForeground rejected due to missing FGS permission/type", t)
            } else {
                Logger.error(TAG, "startForeground failed", t)
            }
        }
    }

    private fun buildNotification(state: FloatingBubbleController.FloatingState): Notification {
        val launchIntent = Intent(applicationContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val contentPendingIntent = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val closeIntent = Intent(applicationContext, MusicOverlayService::class.java).apply {
            action = ACTION_STOP_OVERLAY
        }
        val closePendingIntent = PendingIntent.getService(
            this,
            1,
            closeIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val unified = PlaybackStateStore.getState(applicationContext)
        val trackTitle = unified.title.ifBlank { state.title.ifBlank { "YMS Music" } }
        val artistName = unified.artist.ifBlank { state.artist }
        val albumName = unified.album
        val statusText = when {
            artistName.isNotBlank() && albumName.isNotBlank() && albumName != "YMS Music" && albumName != artistName ->
                "$artistName · $albumName"
            artistName.isNotBlank() -> "$artistName · Floating Overlay"
            else -> "YMS Floating Overlay"
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(trackTitle)
            .setContentText(statusText)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(contentPendingIntent)
            .addAction(0, "Đóng nổi", closePendingIntent)
            .build()
    }

    private fun createNotificationChannelIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                    val channel = NotificationChannel(
                        CHANNEL_ID,
                        CHANNEL_NAME,
                        NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        setShowBadge(false)
                        setSound(null, null)
                        enableVibration(false)
                    }
                    nm.createNotificationChannel(channel)
                }
            } catch (t: Throwable) {
                Logger.warn(TAG, "NotificationChannel creation warning: ${t.message}")
            }
        }
    }
}
