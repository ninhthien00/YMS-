package com.yms.music

import android.app.PendingIntent
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

typealias YmsMediaState = PlaybackStateStore.UnifiedPlaybackState

/**
 * Manages the AndroidX Media3 MediaSession backed strictly by PlaybackStateStore
 * (Single Source of Truth) via SimpleBasePlayer.
 *
 * - Reads metadata (title, artist, album, artwork), playback state, position, and duration
 *   exclusively from PlaybackStateStore.
 * - Forwards transport commands (Play/Pause/Next/Prev/Seek/Stop) directly through
 *   PlaybackStateStore.dispatchCommand without mutating playback state independently.
 * - Never creates or owns a second audio stream.
 */
@OptIn(UnstableApi::class)
object MediaSessionManager {

    private const val TAG = "YMSMediaSessionMgr"
    private const val SESSION_ID = "yms_media_session"
    private const val ARTWORK_MAX_DIM = 384
    const val CUSTOM_ACTION_TOGGLE_SHUFFLE = "com.yms.music.session.TOGGLE_SHUFFLE"
    const val CUSTOM_ACTION_CYCLE_REPEAT = "com.yms.music.session.CYCLE_REPEAT"

    private val SHUFFLE_COMMAND = SessionCommand(CUSTOM_ACTION_TOGGLE_SHUFFLE, Bundle.EMPTY)
    private val REPEAT_COMMAND = SessionCommand(CUSTOM_ACTION_CYCLE_REPEAT, Bundle.EMPTY)

    private val mainHandler = Handler(Looper.getMainLooper())
    private val artworkExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "YmsMediaArtworkLoader").apply { isDaemon = true }
    }

    @Volatile
    private var appContextRef: Context? = null

    @Volatile
    private var bridgePlayer: YmsBridgePlayer? = null

    @Volatile
    private var mediaSession: MediaSession? = null

    @Volatile
    private var observerRegistered: Boolean = false

    private val artworkLock = Any()

    @Volatile
    private var lastLoadedArtworkKey: String = ""

    @Volatile
    private var loadingArtworkKey: String = ""

    @Volatile
    private var artworkRequestSeq: Long = 0L

    @Volatile
    private var cachedArtworkBytes: ByteArray? = null

    private const val MAX_REMOTE_ARTWORK_BYTES = 4 * 1024 * 1024 // 4 MB cap

    @Volatile
    private var lastInvalidatedMetaSig: String = ""

    @Volatile
    private var lastInvalidatedPosMs: Long = 0L

    @Volatile
    private var lastInvalidatedElapsedMs: Long = 0L

    @Volatile
    private var lastInvalidatedPlaying: Boolean = false

    @Volatile
    private var lastInvalidatedRate: Float = 1.0f

    @Volatile
    private var activeSessionMode: String = "bridge" // "exo" | "bridge"

    @Volatile
    private var lastCustomLayoutSig: String = ""

    private val sessionCallback = object : MediaSession.Callback {
        override fun onConnect(
            session: MediaSession,
            controller: MediaSession.ControllerInfo
        ): MediaSession.ConnectionResult {
            val base = super.onConnect(session, controller)
            val cmds = base.availableSessionCommands.buildUpon()
                .add(SHUFFLE_COMMAND)
                .add(REPEAT_COMMAND)
                .build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(cmds)
                .setAvailablePlayerCommands(base.availablePlayerCommands)
                .build()
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle
        ): ListenableFuture<SessionResult> {
            val ctx = appContextRef ?: return Futures.immediateFuture(SessionResult(SessionResult.RESULT_ERROR_UNKNOWN))
            when (customCommand.customAction) {
                CUSTOM_ACTION_TOGGLE_SHUFFLE -> {
                    PlaybackStateStore.dispatchCommand(ctx, "media_notification", "shuffle")
                    return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                }
                CUSTOM_ACTION_CYCLE_REPEAT -> {
                    PlaybackStateStore.dispatchCommand(ctx, "media_notification", "repeat")
                    return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                }
            }
            return super.onCustomCommand(session, controller, customCommand, args)
        }
    }

    private val unifiedObserver = object : PlaybackStateStore.StateObserver {
        override fun onUnifiedStateChanged(state: PlaybackStateStore.UnifiedPlaybackState, reason: String) {
            if (activeSessionMode == "exo") {
                appContextRef?.let { refreshCustomLayout(it) }
                return
            }
            if (state.hasTrack) {
                maybeLoadArtworkAsync(state.artworkUrl)
            }
            val metaSig = "${state.hasTrack}|${state.trackId}|${state.title}|${state.artist}|${state.album}|${state.artworkUrl}|${state.isPlaying}|${state.playbackState}|${state.durationMs}|${state.playbackRate}"
            val nowElapsed = android.os.SystemClock.elapsedRealtime()
            val curPos = state.positionMs
            val expectedPos = if (lastInvalidatedPlaying && state.playbackState != "buffering" && lastInvalidatedElapsedMs > 0L) {
                lastInvalidatedPosMs + ((nowElapsed - lastInvalidatedElapsedMs).coerceAtLeast(0L) * lastInvalidatedRate).toLong()
            } else {
                lastInvalidatedPosMs
            }
            val posDrift = kotlin.math.abs(curPos - expectedPos)
            val isExplicitSeekOrTransition = reason.contains("seek", ignoreCase = true) ||
                reason.contains("switch", ignoreCase = true) ||
                reason.contains("stop", ignoreCase = true) ||
                state.lastAction.contains("seek", ignoreCase = true)

            if (metaSig != lastInvalidatedMetaSig || isExplicitSeekOrTransition || posDrift >= 1500L) {
                lastInvalidatedMetaSig = metaSig
                lastInvalidatedPosMs = curPos
                lastInvalidatedElapsedMs = state.updatedElapsedMs
                lastInvalidatedPlaying = state.isPlaying
                lastInvalidatedRate = state.playbackRate
                postPlayerInvalidate()
            }
        }
    }

    fun isSessionActive(): Boolean {
        return mediaSession != null && (bridgePlayer != null || NativeLocalAudioEngine.isPlayerCreated())
    }

    fun getStateSnapshot(context: Context? = null): PlaybackStateStore.UnifiedPlaybackState {
        return PlaybackStateStore.getState(context ?: appContextRef)
    }

    fun getSession(): MediaSession? = mediaSession

    fun getOrCreateSession(context: Context): MediaSession {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        mediaSession?.let { existing ->
            val targetMode = if (PlaybackStateStore.getState(appCtx).source == "local" && NativeLocalAudioEngine.hasLoadedQueue()) {
                "exo"
            } else {
                "bridge"
            }
            if (targetMode != activeSessionMode) {
                syncPlayerForSource(appCtx, if (targetMode == "exo") "local" else "youtube")
            }
            return existing
        }

        return runOnMainBlocking {
            mediaSession?.let { return@runOnMainBlocking it }
            if (!observerRegistered) {
                PlaybackStateStore.addObserver(unifiedObserver)
                observerRegistered = true
            }

            val loaded = PlaybackStateStore.getState(appCtx)
            val useExo = loaded.source == "local" && NativeLocalAudioEngine.hasLoadedQueue()
            val initialPlayer: Player = if (useExo) {
                activeSessionMode = "exo"
                NativeLocalAudioEngine.getOrCreateSessionPlayer(appCtx)
            } else {
                activeSessionMode = "bridge"
                maybeLoadArtworkAsync(loaded.artworkUrl)
                bridgePlayer ?: YmsBridgePlayer().also { bridgePlayer = it }
            }

            val launchIntent = Intent(appCtx, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val sessionActivity = PendingIntent.getActivity(
                appCtx,
                9405,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val created = MediaSession.Builder(appCtx, initialPlayer)
                .setId(SESSION_ID)
                .setSessionActivity(sessionActivity)
                .setCallback(sessionCallback)
                .build()

            mediaSession = created
            lastCustomLayoutSig = ""
            refreshCustomLayout(appCtx)
            if (activeSessionMode == "bridge") {
                bridgePlayer?.notifyStateChanged()
            }
            created
        } ?: throw IllegalStateException("Failed to initialize MediaSession on main thread")
    }

    fun syncPlayerForSource(context: Context, source: String) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val wantExo = source.equals("local", ignoreCase = true) && NativeLocalAudioEngine.hasLoadedQueue()
        val nextMode = if (wantExo) "exo" else "bridge"
        val session = mediaSession ?: run {
            activeSessionMode = nextMode
            return
        }
        if (activeSessionMode == nextMode) {
            if (!wantExo) postPlayerInvalidate()
            refreshCustomLayout(appCtx)
            return
        }
        val switchTask = Runnable {
            val activeSession = mediaSession ?: return@Runnable
            if (wantExo) {
                val exoSessionPlayer = NativeLocalAudioEngine.getOrCreateSessionPlayer(appCtx)
                activeSessionMode = "exo"
                activeSession.setPlayer(exoSessionPlayer)
            } else {
                if (NativeLocalAudioEngine.isPlaying()) {
                    NativeLocalAudioEngine.pause(appCtx, "session_switch_to_bridge")
                }
                val bridge = bridgePlayer ?: YmsBridgePlayer().also { bridgePlayer = it }
                activeSessionMode = "bridge"
                activeSession.setPlayer(bridge)
                maybeLoadArtworkAsync(PlaybackStateStore.getState(appCtx).artworkUrl)
                bridge.notifyStateChanged()
            }
            refreshCustomLayout(appCtx)
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            switchTask.run()
        } else {
            mainHandler.post(switchTask)
        }
    }

    fun refreshCustomLayout(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val task = Runnable {
            val session = mediaSession ?: return@Runnable
            val state = PlaybackStateStore.getState(appCtx)
            val showQueueActions = state.source == "local" && NativeLocalAudioEngine.hasLoadedQueue() && state.hasTrack
            val layoutSig = if (showQueueActions) {
                "local|${state.shuffleEnabled}|${state.repeatMode}|${state.queueSize > 1}"
            } else {
                "none"
            }
            if (layoutSig == lastCustomLayoutSig) return@Runnable
            lastCustomLayoutSig = layoutSig

            if (!showQueueActions) {
                try {
                    session.setCustomLayout(ImmutableList.of())
                } catch (t: Throwable) {
                    Logger.warn(TAG, "setCustomLayout clear warning: ${t.message}")
                }
                return@Runnable
            }

            val buttons = ImmutableList.builder<CommandButton>()
            if (state.queueSize > 1) {
                buttons.add(
                    CommandButton.Builder()
                        .setDisplayName(if (state.shuffleEnabled) "Tắt xáo trộn" else "Bật xáo trộn")
                        .setSessionCommand(SHUFFLE_COMMAND)
                        .setIconResId(if (state.shuffleEnabled) R.drawable.ic_notif_shuffle_on else R.drawable.ic_notif_shuffle_off)
                        .setEnabled(true)
                        .build()
                )
            }
            val repeatIcon = when (state.repeatMode) {
                1 -> R.drawable.ic_notif_repeat_all
                2 -> R.drawable.ic_notif_repeat_one
                else -> R.drawable.ic_notif_repeat_off
            }
            val repeatLabel = when (state.repeatMode) {
                1 -> "Lặp tất cả"
                2 -> "Lặp 1 bài"
                else -> "Tắt lặp lại"
            }
            buttons.add(
                CommandButton.Builder()
                    .setDisplayName(repeatLabel)
                    .setSessionCommand(REPEAT_COMMAND)
                    .setIconResId(repeatIcon)
                    .setEnabled(true)
                    .build()
            )
            try {
                session.setCustomLayout(buttons.build())
            } catch (t: Throwable) {
                Logger.warn(TAG, "setCustomLayout update warning: ${t.message}")
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run()
        } else {
            mainHandler.post(task)
        }
    }

    fun updateState(context: Context, state: PlaybackStateStore.UnifiedPlaybackState): PlaybackStateStore.UnifiedPlaybackState {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        return PlaybackStateStore.updateState(appCtx, state, "media_session_update")
    }

    fun updateStateFromJSObject(context: Context, data: JSObject?): PlaybackStateStore.UnifiedPlaybackState {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        return PlaybackStateStore.updateFromJSObject(appCtx, data, "media_session_js_update")
    }

    fun dispatchDirectCommand(context: Context, command: String, positionSec: Double? = null): Boolean {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        return PlaybackStateStore.dispatchCommand(appCtx, "media_session", command, positionSec)
    }

    fun trimMemoryCaches(level: Int) {
        val critical = level in ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW..ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND
        if (critical && !PlaybackStateStore.getState(appContextRef).isPlaying) {
            cachedArtworkBytes = null
            lastLoadedArtworkKey = ""
            loadingArtworkKey = ""
        }
    }

    fun releaseSession() {
        runOnMainBlocking {
            if (observerRegistered) {
                PlaybackStateStore.removeObserver(unifiedObserver)
                observerRegistered = false
            }
            cachedArtworkBytes = null
            lastLoadedArtworkKey = ""
            loadingArtworkKey = ""
            lastCustomLayoutSig = ""
            activeSessionMode = "bridge"
            try {
                mediaSession?.release()
            } catch (t: Throwable) {
                Logger.warn(TAG, "MediaSession release warning: ${t.message}")
            } finally {
                mediaSession = null
            }
            try {
                bridgePlayer?.release()
            } catch (t: Throwable) {
                Logger.warn(TAG, "BridgePlayer release warning: ${t.message}")
            } finally {
                bridgePlayer = null
            }
        }
    }

    private fun postPlayerInvalidate() {
        val player = bridgePlayer ?: return
        if (Looper.myLooper() == Looper.getMainLooper()) {
            player.notifyStateChanged()
        } else {
            mainHandler.post {
                bridgePlayer?.notifyStateChanged()
            }
        }
    }

    private fun maybeLoadArtworkAsync(rawUrl: String) {
        val clean = rawUrl.trim()
        if (clean.isBlank() || clean.startsWith("data:image/svg", ignoreCase = true) || clean.startsWith("blob:", ignoreCase = true)) {
            val changed = synchronized(artworkLock) {
                val had = lastLoadedArtworkKey.isNotEmpty() || cachedArtworkBytes != null || loadingArtworkKey.isNotEmpty()
                artworkRequestSeq += 1L
                lastLoadedArtworkKey = ""
                loadingArtworkKey = ""
                cachedArtworkBytes = null
                had
            }
            if (changed) postPlayerInvalidate()
            return
        }
        val reqSeq = synchronized(artworkLock) {
            if (clean == lastLoadedArtworkKey || clean == loadingArtworkKey) {
                return
            }
            loadingArtworkKey = clean
            artworkRequestSeq += 1L
            artworkRequestSeq
        }
        artworkExecutor.execute {
            val bytes = decodeOrFetchArtworkBytes(clean)
            val accepted = synchronized(artworkLock) {
                if (reqSeq != artworkRequestSeq || loadingArtworkKey != clean) {
                    false
                } else {
                    lastLoadedArtworkKey = clean
                    loadingArtworkKey = ""
                    cachedArtworkBytes = bytes
                    true
                }
            }
            if (accepted) {
                postPlayerInvalidate()
            }
        }
    }

    private fun readStreamBounded(input: java.io.InputStream, maxBytes: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0
        while (total < maxBytes) {
            val read = input.read(buf, 0, minOf(buf.size, maxBytes - total))
            if (read <= 0) break
            out.write(buf, 0, read)
            total += read
        }
        return if (total >= maxBytes) null else out.toByteArray()
    }

    private fun decodeOrFetchArtworkBytes(urlStr: String): ByteArray? {
        return try {
            val bitmap: Bitmap? = if (urlStr.startsWith("data:image/", ignoreCase = true)) {
                val commaIdx = urlStr.indexOf(',')
                if (commaIdx <= 0) null
                else {
                    val b64 = urlStr.substring(commaIdx + 1)
                    val decoded = Base64.decode(b64, Base64.DEFAULT)
                    decodeScaledBitmap(decoded)
                }
            } else if (urlStr.startsWith("http://", ignoreCase = true) || urlStr.startsWith("https://", ignoreCase = true)) {
                val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 4500
                    readTimeout = 4500
                    instanceFollowRedirects = true
                    doInput = true
                }
                try {
                    if (conn.responseCode in 200..299) {
                        val contentLen = conn.contentLengthLong
                        if (contentLen > MAX_REMOTE_ARTWORK_BYTES) {
                            null
                        } else {
                            val rawBytes = conn.inputStream.use { readStreamBounded(it, MAX_REMOTE_ARTWORK_BYTES) }
                            if (rawBytes != null) decodeScaledBitmap(rawBytes) else null
                        }
                    } else {
                        null
                    }
                } finally {
                    conn.disconnect()
                }
            } else if (urlStr.startsWith("content://", ignoreCase = true)) {
                decodeContentUriArtwork(urlStr)
            } else {
                null
            }

            if (bitmap == null) return null
            val out = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 85, out)
            bitmap.recycle()
            out.toByteArray()
        } catch (_: Throwable) {
            null
        }
    }

    private fun decodeContentUriArtwork(uriStr: String): Bitmap? {
        val ctx = appContextRef ?: return null
        return YmsArtworkExtractor.decodeArtworkBitmap(
            ctx = ctx,
            uriStr = uriStr,
            coverUriStr = null,
            albumId = -1L,
            sourceType = "",
            maxDim = ARTWORK_MAX_DIM
        )
    }

    private fun decodeScaledBitmap(rawBytes: ByteArray): Bitmap? {
        if (rawBytes.isEmpty()) return null
        val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, boundsOpts)
        if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) return null

        var sampleSize = 1
        var w = boundsOpts.outWidth
        var h = boundsOpts.outHeight
        while (w / 2 >= ARTWORK_MAX_DIM || h / 2 >= ARTWORK_MAX_DIM) {
            sampleSize *= 2
            w /= 2
            h /= 2
        }
        val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
        val decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts) ?: return null
        if (decoded.width <= ARTWORK_MAX_DIM && decoded.height <= ARTWORK_MAX_DIM) {
            return decoded
        }
        val scale = minOf(
            ARTWORK_MAX_DIM.toFloat() / decoded.width.toFloat(),
            ARTWORK_MAX_DIM.toFloat() / decoded.height.toFloat()
        )
        val targetW = (decoded.width * scale).toInt().coerceAtLeast(1)
        val targetH = (decoded.height * scale).toInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(decoded, targetW, targetH, true)
        if (scaled !== decoded) decoded.recycle()
        return scaled
    }

    private fun <T> runOnMainBlocking(block: () -> T): T? {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return block()
        }
        val latch = CountDownLatch(1)
        var result: T? = null
        var error: Throwable? = null
        mainHandler.post {
            try {
                result = block()
            } catch (t: Throwable) {
                error = t
            } finally {
                latch.countDown()
            }
        }
        try {
            latch.await(2500L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        if (error != null) {
            Logger.error(TAG, "Main thread MediaSession op failed", error)
        }
        return result
    }

    /**
     * Stateless SimpleBasePlayer projection of PlaybackStateStore.UnifiedPlaybackState.
     * Transport callbacks route strictly to PlaybackStateStore.dispatchCommand().
     */
    private class YmsBridgePlayer : SimpleBasePlayer(Looper.getMainLooper()) {

        fun notifyStateChanged() {
            invalidateState()
        }

        override fun getState(): State {
            val snap = PlaybackStateStore.getState(appContextRef)
            val hasTrack = snap.hasTrack || snap.trackId.isNotBlank()

            val commandsBuilder = Player.Commands.Builder()
                .add(Player.COMMAND_PLAY_PAUSE)
                .add(Player.COMMAND_STOP)
                .add(Player.COMMAND_GET_CURRENT_MEDIA_ITEM)
                .add(Player.COMMAND_GET_TIMELINE)
                .add(Player.COMMAND_GET_METADATA)

            if (hasTrack) {
                commandsBuilder
                    .add(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)
                    .add(Player.COMMAND_SEEK_TO_DEFAULT_POSITION)
                    .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                    .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                    .add(Player.COMMAND_SEEK_TO_NEXT)
                    .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                    .add(Player.COMMAND_SEEK_BACK)
                    .add(Player.COMMAND_SEEK_FORWARD)
            }

            if (!hasTrack) {
                val emptyItem = MediaItem.Builder().setMediaId("yms_idle").build()
                val emptyData = MediaItemData.Builder("yms_idle")
                    .setMediaItem(emptyItem)
                    .setMediaMetadata(
                        MediaMetadata.Builder()
                            .setTitle("YMS Music")
                            .setArtist("Chưa phát bài hát")
                            .setAlbumTitle("YMS Music")
                            .build()
                    )
                    .build()
                return State.Builder()
                    .setAvailableCommands(commandsBuilder.build())
                    .setPlayWhenReady(false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
                    .setPlaybackState(Player.STATE_IDLE)
                    .setPlaybackParameters(PlaybackParameters(1.0f))
                    .setPlaylist(listOf(emptyData))
                    .setCurrentMediaItemIndex(0)
                    .setContentPositionMs(
                        object : SimpleBasePlayer.PositionSupplier {
                            override fun get(): Long = 0L
                        }
                    )
                    .build()
            }

            val metaBuilder = MediaMetadata.Builder()
                .setTitle(snap.title.ifBlank { "YMS Music" })
                .setArtist(snap.artist.ifBlank { "YMS" })
                .setAlbumTitle(snap.album.ifBlank { "YMS Music" })
                .setIsPlayable(true)

            val artUrl = snap.artworkUrl.trim()
            if (artUrl.startsWith("http://", ignoreCase = true) || artUrl.startsWith("https://", ignoreCase = true)) {
                try {
                    metaBuilder.setArtworkUri(Uri.parse(artUrl))
                } catch (_: Throwable) {}
            }
            val bytes = if (artUrl.isNotBlank() && artUrl == lastLoadedArtworkKey) cachedArtworkBytes else null
            if (bytes != null && bytes.isNotEmpty()) {
                metaBuilder.setArtworkData(bytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
            }

            val currentMetadata = metaBuilder.build()
            val currentItem = MediaItem.Builder()
                .setMediaId(snap.trackId.ifBlank { "yms_current" })
                .setMediaMetadata(currentMetadata)
                .build()

            val durationUs = if (snap.durationMs > 0L) snap.durationMs * 1000L else C.TIME_UNSET
            val prevSlot = MediaItemData.Builder("yms_virtual_prev")
                .setMediaItem(MediaItem.Builder().setMediaId("yms_virtual_prev").build())
                .build()
            val currentSlot = MediaItemData.Builder(snap.trackId.ifBlank { "yms_current" })
                .setMediaItem(currentItem)
                .setMediaMetadata(currentMetadata)
                .setDurationUs(durationUs)
                .setIsSeekable(snap.durationMs > 0L)
                .build()
            val nextSlot = MediaItemData.Builder("yms_virtual_next")
                .setMediaItem(MediaItem.Builder().setMediaId("yms_virtual_next").build())
                .build()

            val resolvedPlayerState = when {
                (snap.playbackState == "buffering" || snap.playbackState == "loading") && !snap.isPlaying -> Player.STATE_BUFFERING
                (snap.playbackState == "stopped" || snap.playbackState == "idle" || snap.playbackState == "error") && !snap.isPlaying -> Player.STATE_IDLE
                else -> Player.STATE_READY
            }

            return State.Builder()
                .setAvailableCommands(commandsBuilder.build())
                .setPlayWhenReady(snap.isPlaying, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
                .setPlaybackState(resolvedPlayerState)
                .setPlaybackParameters(PlaybackParameters(snap.playbackRate.coerceIn(0.25f, 3.0f)))
                .setPlaylist(listOf(prevSlot, currentSlot, nextSlot))
                .setCurrentMediaItemIndex(1)
                .setContentPositionMs(
                    object : SimpleBasePlayer.PositionSupplier {
                        override fun get(): Long =
                            PlaybackStateStore.getState(appContextRef).computeCurrentPositionMs()
                    }
                )
                .build()
        }

        override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> {
            val ctx = appContextRef
            if (ctx != null) {
                PlaybackStateStore.dispatchCommand(
                    ctx,
                    "media_session",
                    if (playWhenReady) "play" else "pause"
                )
            }
            return Futures.immediateVoidFuture()
        }

        override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> {
            val ctx = appContextRef ?: return Futures.immediateVoidFuture()
            val isNext = seekCommand == Player.COMMAND_SEEK_TO_NEXT ||
                seekCommand == Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM ||
                mediaItemIndex == 2
            if (isNext) {
                PlaybackStateStore.dispatchCommand(ctx, "media_session", "next")
                return Futures.immediateVoidFuture()
            }

            val isPrev = seekCommand == Player.COMMAND_SEEK_TO_PREVIOUS ||
                seekCommand == Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM ||
                mediaItemIndex == 0
            if (isPrev) {
                PlaybackStateStore.dispatchCommand(ctx, "media_session", "prev")
                return Futures.immediateVoidFuture()
            }

            val cur = PlaybackStateStore.getState(ctx)
            val safePosMs = if (positionMs == C.TIME_UNSET || positionMs < 0L) 0L else positionMs
            val clamped = if (cur.durationMs > 0L) safePosMs.coerceIn(0L, cur.durationMs) else safePosMs.coerceAtLeast(0L)
            PlaybackStateStore.dispatchCommand(ctx, "media_session", "seek", clamped / 1000.0)
            return Futures.immediateVoidFuture()
        }

        override fun handleStop(): ListenableFuture<*> {
            val ctx = appContextRef
            if (ctx != null) {
                PlaybackStateStore.dispatchCommand(ctx, "media_session", "stop")
                mainHandler.post {
                    MediaControllerManager.disconnect()
                    YMSMediaService.stop(ctx)
                }
            }
            return Futures.immediateVoidFuture()
        }
    }
}
