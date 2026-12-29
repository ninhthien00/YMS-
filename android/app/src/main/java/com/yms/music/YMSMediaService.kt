package com.yms.music

import android.app.ForegroundServiceStartNotAllowedException
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import androidx.annotation.OptIn
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaNotification
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.MediaStyleNotificationHelper
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import com.google.common.collect.ImmutableList

/**
 * AndroidX Media3 MediaSessionService for YMS.
 * Declares Foreground Service type mediaPlayback, hosts the shared MediaSession,
 * presents the system MediaStyle notification, and owns background lifecycle for
 * native local ExoPlayer playback independently of WebView/MainActivity.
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

            val hasNativeLocalSession = state.source == "local" && (NativeLocalAudioEngine.hasLoadedQueue() || NativeLocalAudioEngine.isPlayerCreated())
            if (!PlaybackStateStore.isWebViewAlive() && !hasNativeLocalSession && !isRunning) {
                PlaybackStateStore.updateState(appCtx, state.copy(isPlaying = false), "media_service_webview_not_alive")
                return MediaServiceOpResult(
                    success = false,
                    code = "WEBVIEW_NOT_ALIVE",
                    message = "Neither native local engine nor WebView audio engine is active; YMSMediaService was not started.",
                    running = false
                )
            }

            PlaybackStateStore.updateState(appCtx, state, "media_service_start_or_update")

            // When the service is already running, PlaybackStateStore notifies MediaSessionManager
            // directly in-process — avoid redundant startService() IPC and background start races.
            if (isRunning && action == ACTION_UPDATE_MEDIA) {
                lastServiceError = ""
                return MediaServiceOpResult(
                    success = true,
                    code = "UPDATED_IN_PROCESS",
                    message = "YMSMediaService updated via in-process PlaybackStateStore observer.",
                    running = true
                )
            }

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
                val isFgsDenied = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                    t is ForegroundServiceStartNotAllowedException
                lastServiceError = t.message ?: if (isFgsDenied) {
                    "ForegroundServiceStartNotAllowedException"
                } else {
                    "Failed to start YMSMediaService"
                }
                Logger.warn(TAG, "YMSMediaService startOrUpdate warning: $lastServiceError")
                MediaServiceOpResult(
                    success = false,
                    code = if (isFgsDenied) "FGS_START_NOT_ALLOWED" else "SERVICE_START_RESTRICTED",
                    message = lastServiceError,
                    running = isRunning
                )
            }
        }

        fun isChannelNotificationEnabled(context: Context): Boolean {
            return try {
                val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return true
                if (!nm.areNotificationsEnabled()) return false
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    val ch = nm.getNotificationChannel(CHANNEL_ID) ?: return true
                    ch.importance != NotificationManager.IMPORTANCE_NONE
                } else {
                    true
                }
            } catch (_: Throwable) {
                true
            }
        }

        fun isLockscreenVisibilityPublic(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
            return try {
                val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return true
                val ch = nm.getNotificationChannel(CHANNEL_ID) ?: return true
                ch.lockscreenVisibility == Notification.VISIBILITY_PUBLIC || ch.lockscreenVisibility == NotificationCompat.VISIBILITY_PUBLIC
            } catch (_: Throwable) {
                true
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

    private class YmsMediaNotificationProvider(
        private val delegate: DefaultMediaNotificationProvider
    ) : MediaNotification.Provider {
        override fun createNotification(
            mediaSession: MediaSession,
            customLayout: ImmutableList<CommandButton>,
            actionFactory: MediaNotification.ActionFactory,
            onNotificationChangedCallback: MediaNotification.Provider.Callback
        ): MediaNotification {
            val wrappedCallback = MediaNotification.Provider.Callback { updated ->
                try {
                    updated.notification.visibility = Notification.VISIBILITY_PUBLIC
                } catch (_: Throwable) {}
                onNotificationChangedCallback.onNotificationChanged(updated)
            }
            val result = delegate.createNotification(
                mediaSession,
                customLayout,
                actionFactory,
                wrappedCallback
            )
            try {
                result.notification.visibility = Notification.VISIBILITY_PUBLIC
            } catch (_: Throwable) {}
            return result
        }

        override fun handleCustomCommand(
            session: MediaSession,
            action: String,
            extras: Bundle
        ): Boolean {
            return delegate.handleCustomCommand(session, action, extras)
        }
    }

    private var foregroundBootstrapped = false
    private var noisyReceiverRegistered = false
    private var lastNotificationSig = ""

    private val noisyAudioReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != AudioManager.ACTION_AUDIO_BECOMING_NOISY) return
            val state = PlaybackStateStore.getState(applicationContext)
            // For native local ExoPlayer playback, setHandleAudioBecomingNoisy(true) already
            // handles the pause cleanly without double-pausing; only dispatch JS/bridge pause
            // when WebView/YouTube owns playback or as fallback if ExoPlayer is still playing.
            if (state.source == "local" && NativeLocalAudioEngine.hasLoadedQueue()) {
                // ExoPlayer pauses immediately via setHandleAudioBecomingNoisy(true).
            } else if (state.isPlaying) {
                PlaybackStateStore.dispatchCommand(applicationContext, "becoming_noisy", "pause")
            }
            YMSNativePlugin.dispatchBecomingNoisyToJs()
        }
    }

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        createNotificationChannelIfNeeded()
        registerNoisyReceiverSafely()

        try {
            val defaultProvider = DefaultMediaNotificationProvider.Builder(this)
                .setNotificationId(NOTIFICATION_ID)
                .setChannelId(CHANNEL_ID)
                .build()
                .apply {
                    setSmallIcon(R.drawable.ic_yms_media_notif)
                }
            setMediaNotificationProvider(YmsMediaNotificationProvider(defaultProvider))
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

        val currentState = PlaybackStateStore.getState(applicationContext)
        val nativeLocalActive = currentState.source == "local" && (NativeLocalAudioEngine.hasLoadedQueue() || NativeLocalAudioEngine.isPlayerCreated())
        if (!PlaybackStateStore.isWebViewAlive() && !nativeLocalActive) {
            val pausedFallback = currentState.copy(isPlaying = false)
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
        val rawParsedState = try {
            if (!stateJson.isNullOrBlank()) {
                PlaybackStateStore.updateFromJSObject(applicationContext, JSObject(stateJson), "media_service_intent")
            } else {
                PlaybackStateStore.getState(applicationContext)
            }
        } catch (_: Throwable) {
            PlaybackStateStore.getState(applicationContext)
        }
        val actuallyPlaying = (rawParsedState.source == "local" && NativeLocalAudioEngine.hasLoadedQueue() && NativeLocalAudioEngine.isPlaying()) ||
            (PlaybackStateStore.isWebViewAlive() && rawParsedState.isPlaying)
        val parsedState = if (rawParsedState.isPlaying && !actuallyPlaying) {
            rawParsedState.copy(isPlaying = false, playbackState = if (rawParsedState.hasTrack) "paused" else "idle")
        } else {
            rawParsedState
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

        val wasBootstrapped = foregroundBootstrapped
        // Satisfy Android 8+ startForegroundService() contract immediately even if track is paused.
        if (!wasBootstrapped && session != null) {
            if (!ensureForegroundSafely(session, parsedState)) {
                stopMediaServiceCleanly()
                return START_NOT_STICKY
            }
        }

        try {
            super.onStartCommand(intent, flags, startId)
        } catch (t: Throwable) {
            Logger.warn(TAG, "MediaSessionService.onStartCommand warning: ${t.message}")
        }

        val artKey = "${parsedState.artworkUrl.length}:${parsedState.artworkUrl.hashCode()}"
        val notifSig = "${parsedState.trackId}|${parsedState.title}|${parsedState.artist}|${parsedState.album}|$artKey|${parsedState.source}|${parsedState.isPlaying}|${parsedState.playbackState}|${parsedState.durationMs}"
        val shouldRefreshNotification = !wasBootstrapped ||
            notifSig != lastNotificationSig ||
            (action == ACTION_START_SERVICE && parsedState.isPlaying)
        if (session != null && shouldRefreshNotification) {
            try {
                lastNotificationSig = notifSig
                onUpdateNotification(session, parsedState.isPlaying)
            } catch (t: Throwable) {
                Logger.warn(TAG, "Notification refresh warning: ${t.message}")
            }
        }

        // Return START_NOT_STICKY so Android never resurrects YMSMediaService without a live WebView after process kill.
        return START_NOT_STICKY
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? {
        val state = PlaybackStateStore.getState(applicationContext)
        val nativeActive = state.source == "local" && (NativeLocalAudioEngine.hasLoadedQueue() || NativeLocalAudioEngine.isPlayerCreated())
        if (!PlaybackStateStore.isWebViewAlive() && !nativeActive && !isRunning) {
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
        val cur = PlaybackStateStore.getState(applicationContext)
        val localActive = cur.source == "local" &&
            NativeLocalAudioEngine.hasLoadedQueue() &&
            NativeLocalAudioEngine.isPlaybackActiveOrBuffering()
        if (localActive) {
            // Native ExoPlayer continues playing/buffering local music even if MainActivity is swiped from Recents.
            PlaybackStateStore.handleWebViewDestroyed(applicationContext, "task_removed_local_bg")
            MusicOverlayService.stop(applicationContext)
            super.onTaskRemoved(rootIntent)
            return
        }
        PlaybackStateStore.handleWebViewDestroyed(applicationContext, "task_removed")
        MediaControllerManager.disconnect()
        MusicOverlayService.stop(applicationContext)
        stopMediaServiceCleanly()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isRunning = false
        foregroundBootstrapped = false
        lastNotificationSig = ""
        unregisterNoisyReceiverSafely()
        MediaControllerManager.disconnect()
        MediaSessionManager.releaseSession()
        NativeLocalAudioEngine.release()
        super.onDestroy()
    }

    private fun stopMediaServiceCleanly() {
        isRunning = false
        lastNotificationSig = ""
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
        NativeLocalAudioEngine.release()
        stopSelf()
    }

    private fun registerNoisyReceiverSafely() {
        if (noisyReceiverRegistered) return
        try {
            val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
            ContextCompat.registerReceiver(
                this,
                noisyAudioReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            noisyReceiverRegistered = true
        } catch (t: Throwable) {
            Logger.warn(TAG, "registerNoisyReceiverSafely warning: ${t.message}")
        }
    }

    private fun unregisterNoisyReceiverSafely() {
        if (!noisyReceiverRegistered) return
        try {
            unregisterReceiver(noisyAudioReceiver)
        } catch (_: Throwable) {
        } finally {
            noisyReceiverRegistered = false
        }
    }

    private fun ensureForegroundSafely(session: MediaSession, state: PlaybackStateStore.UnifiedPlaybackState): Boolean {
        return try {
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
            true
        } catch (t: Throwable) {
            val isRestricted = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t is ForegroundServiceStartNotAllowedException) ||
                t is SecurityException
            lastServiceError = t.message ?: if (isRestricted) "ForegroundServiceStartNotAllowedException" else "startForeground failed"
            Logger.warn(TAG, "ensureForegroundSafely warning: $lastServiceError")
            false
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
