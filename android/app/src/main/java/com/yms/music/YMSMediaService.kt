package com.yms.music

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.annotation.OptIn
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.MediaStyleNotificationHelper
import com.getcapacitor.JSObject
import com.getcapacitor.Logger

/**
 * AndroidX Media3 MediaSessionService for YMS.
 * Declares Foreground Service type mediaPlayback, hosts the shared MediaSession,
 * and presents the system MediaStyle notification while delegating audio playback
 * strictly to the existing YMS WebView HTML/YouTube engine.
 */
@OptIn(UnstableApi::class)
class YMSMediaService : MediaSessionService() {

    data class MediaServiceOpResult(
        val success: Boolean,
        val code: String,
        val message: String,
        val running: Boolean = false
    )

    companion object {
        private const val TAG = "YMSMediaService"
        const val CHANNEL_ID = "yms_media_playback_channel"
        const val CHANNEL_NAME = "YMS Media Playback"
        const val NOTIFICATION_ID = 9405

        const val ACTION_START_SERVICE = "com.yms.music.action.START_MEDIA_SERVICE"
        const val ACTION_UPDATE_MEDIA = "com.yms.music.action.UPDATE_MEDIA_SERVICE"
        const val ACTION_STOP_SERVICE = "com.yms.music.action.STOP_MEDIA_SERVICE"
        const val EXTRA_MEDIA_STATE_JSON = "extra_media_state_json"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var lastServiceError: String = ""
            private set

        fun startOrUpdate(
            context: Context,
            state: PlaybackStateStore.UnifiedPlaybackState,
            action: String = ACTION_START_SERVICE
        ): MediaServiceOpResult {
            val appCtx = context.applicationContext
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                return MediaServiceOpResult(
                    success = false,
                    code = "UNSUPPORTED_ANDROID_VERSION",
                    message = "Foreground MediaSessionService requires Android 8.0 (API 26)+.",
                    running = false
                )
            }

            if (!PlaybackStateStore.isWebViewAlive() && !isRunning) {
                PlaybackStateStore.updateState(appCtx, state.copy(isPlaying = false), "media_service_webview_not_alive")
                return MediaServiceOpResult(
                    success = false,
                    code = "WEBVIEW_NOT_ALIVE",
                    message = "WebView audio engine is not active; YMSMediaService was not started.",
                    running = false
                )
            }

            PlaybackStateStore.updateState(appCtx, state, "media_service_start_or_update")

            val intent = Intent(appCtx, YMSMediaService::class.java).apply {
                this.action = action
                putExtra(EXTRA_MEDIA_STATE_JSON, state.toJSObject().toString())
            }

            return try {
                if (isRunning) {
                    appCtx.startService(intent)
                } else {
                    ContextCompat.startForegroundService(appCtx, intent)
                }
                lastServiceError = ""
                MediaServiceOpResult(
                    success = true,
                    code = if (action == ACTION_UPDATE_MEDIA) "UPDATED" else "STARTED",
                    message = "YMSMediaService synchronized with unified PlaybackStateStore.",
                    running = true
                )
            } catch (t: Throwable) {
                lastServiceError = t.message ?: "Failed to start YMSMediaService"
                Logger.warn(TAG, "YMSMediaService startOrUpdate warning: $lastServiceError")
                MediaServiceOpResult(
                    success = false,
                    code = "SERVICE_START_RESTRICTED",
                    message = lastServiceError,
                    running = isRunning
                )
            }
        }

        fun stop(context: Context) {
            val appCtx = context.applicationContext
            try {
                if (isRunning) {
                    val stopIntent = Intent(appCtx, YMSMediaService::class.java).apply {
                        action = ACTION_STOP_SERVICE
                    }
                    appCtx.startService(stopIntent)
                } else {
                    appCtx.stopService(Intent(appCtx, YMSMediaService::class.java))
                    MediaSessionManager.releaseSession()
                }
            } catch (t: Throwable) {
                Logger.warn(TAG, "YMSMediaService stop warning: ${t.message}")
                MediaSessionManager.releaseSession()
            }
        }
    }

    private var foregroundBootstrapped = false

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        createNotificationChannelIfNeeded()

        try {
            val notificationProvider = DefaultMediaNotificationProvider.Builder(this)
                .setNotificationId(NOTIFICATION_ID)
                .setChannelId(CHANNEL_ID)
                .setChannelName(R.string.yms_media_channel_name)
                .build()
                .apply {
                    setSmallIcon(R.drawable.ic_yms_media_notif)
                }
            setMediaNotificationProvider(notificationProvider)
        } catch (t: Throwable) {
            Logger.warn(TAG, "DefaultMediaNotificationProvider setup warning: ${t.message}")
        }

        try {
            val session = MediaSessionManager.getOrCreateSession(applicationContext)
            if (getSessions().none { it.id == session.id }) {
                addSession(session)
            }
        } catch (t: Throwable) {
            lastServiceError = t.message ?: "Failed to register MediaSession"
            Logger.error(TAG, lastServiceError, t)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START_SERVICE

        if (action == ACTION_STOP_SERVICE) {
            stopMediaServiceCleanly()
            return START_NOT_STICKY
        }

        if (!PlaybackStateStore.isWebViewAlive()) {
            val pausedFallback = PlaybackStateStore.getState(applicationContext).copy(isPlaying = false)
            val fallbackSession = try {
                MediaSessionManager.getOrCreateSession(applicationContext)
            } catch (_: Throwable) {
                null
            }
            if (!foregroundBootstrapped && fallbackSession != null) {
                ensureForegroundSafely(fallbackSession, pausedFallback)
            }
            stopMediaServiceCleanly()
            return START_NOT_STICKY
        }

        val stateJson = intent?.getStringExtra(EXTRA_MEDIA_STATE_JSON)
        val parsedState = try {
            if (!stateJson.isNullOrBlank()) {
                PlaybackStateStore.updateFromJSObject(applicationContext, JSObject(stateJson), "media_service_intent")
            } else {
                PlaybackStateStore.getState(applicationContext)
            }
        } catch (_: Throwable) {
            PlaybackStateStore.getState(applicationContext)
        }

        val session = try {
            MediaSessionManager.getOrCreateSession(applicationContext).also { s ->
                if (getSessions().none { it.id == s.id }) {
                    addSession(s)
                }
            }
        } catch (t: Throwable) {
            lastServiceError = t.message ?: "Session unavailable"
            null
        }

        // Satisfy Android 8+ startForegroundService() contract immediately even if track is paused.
        if (!foregroundBootstrapped && session != null) {
            ensureForegroundSafely(session, parsedState)
        }

        try {
            super.onStartCommand(intent, flags, startId)
        } catch (t: Throwable) {
            Logger.warn(TAG, "MediaSessionService.onStartCommand warning: ${t.message}")
        }

        if (session != null) {
            try {
                onUpdateNotification(session, parsedState.isPlaying)
            } catch (t: Throwable) {
                Logger.warn(TAG, "Notification refresh warning: ${t.message}")
            }
        }

        // Return START_NOT_STICKY so Android never resurrects YMSMediaService without a live WebView after process kill.
        return START_NOT_STICKY
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? {
        if (!PlaybackStateStore.isWebViewAlive() && !isRunning) {
            return null
        }
        return try {
            MediaSessionManager.getOrCreateSession(applicationContext)
        } catch (t: Throwable) {
            lastServiceError = t.message ?: "onGetSession failed"
            null
        }
    }

    override fun onUpdateNotification(session: MediaSession, startInForegroundRequired: Boolean) {
        try {
            super.onUpdateNotification(session, startInForegroundRequired)
            if (startInForegroundRequired) {
                foregroundBootstrapped = true
            }
        } catch (t: Throwable) {
            lastServiceError = t.message ?: "onUpdateNotification failed"
            Logger.warn(TAG, "onUpdateNotification warning: $lastServiceError")
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Task swiped away from Recents: WebView audio engine cannot survive task removal.
        // Persist paused track & position, clear pending commands, and stop services cleanly.
        PlaybackStateStore.handleWebViewDestroyed(applicationContext, "task_removed")
        MediaControllerManager.disconnect()
        MusicOverlayService.stop(applicationContext)
        stopMediaServiceCleanly()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isRunning = false
        foregroundBootstrapped = false
        MediaControllerManager.disconnect()
        MediaSessionManager.releaseSession()
        super.onDestroy()
    }

    private fun stopMediaServiceCleanly() {
        isRunning = false
        try {
            if (foregroundBootstrapped) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                } else {
                    @Suppress("DEPRECATION")
                    stopForeground(true)
                }
                foregroundBootstrapped = false
            }
        } catch (_: Throwable) {
            // Ignore foreground teardown errors
        }
        MediaSessionManager.releaseSession()
        stopSelf()
    }

    private fun ensureForegroundSafely(session: MediaSession, state: PlaybackStateStore.UnifiedPlaybackState) {
        try {
            val notification = buildInitialMediaStyleNotification(session, state)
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
            foregroundBootstrapped = true
        } catch (t: Throwable) {
            lastServiceError = t.message ?: "startForeground failed"
            Logger.warn(TAG, "ensureForegroundSafely warning: $lastServiceError")
        }
    }

    private fun buildInitialMediaStyleNotification(
        session: MediaSession,
        state: PlaybackStateStore.UnifiedPlaybackState
    ): Notification {
        val launchIntent = Intent(applicationContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val contentIntent = PendingIntent.getActivity(
            this,
            9405,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val title = state.title.ifBlank { "YMS Music" }
        val artist = state.artist.ifBlank { "YMS" }
        val subtitle = if (state.album.isNotBlank() && state.album != "YMS Music" && state.album != artist) {
            "$artist · ${state.album}"
        } else {
            artist
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_yms_media_notif)
            .setContentTitle(title)
            .setContentText(subtitle)
            .setSubText(if (state.source == "youtube") "YouTube" else "Local")
            .setOngoing(state.isPlaying)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setContentIntent(contentIntent)
            .setStyle(MediaStyleNotificationHelper.MediaStyle(session))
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
                        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    }
                    nm.createNotificationChannel(channel)
                }
            } catch (t: Throwable) {
                Logger.warn(TAG, "NotificationChannel warning: ${t.message}")
            }
        }
    }
}
