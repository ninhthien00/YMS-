package com.yms.music

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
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
import androidx.media3.session.MediaSession
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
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

    @Volatile
    private var lastLoadedArtworkKey: String = ""

    @Volatile
    private var loadingArtworkKey: String = ""

    @Volatile
    private var cachedArtworkBytes: ByteArray? = null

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

    private val unifiedObserver = object : PlaybackStateStore.StateObserver {
        override fun onUnifiedStateChanged(state: PlaybackStateStore.UnifiedPlaybackState, reason: String) {
            maybeLoadArtworkAsync(state.artworkUrl)
            val metaSig = "${state.hasTrack}|${state.trackId}|${state.title}|${state.artist}|${state.album}|${state.artworkUrl}|${state.isPlaying}|${state.durationMs}|${state.playbackRate}"
            val nowElapsed = android.os.SystemClock.elapsedRealtime()
            val curPos = state.positionMs
            val expectedPos = if (lastInvalidatedPlaying && lastInvalidatedElapsedMs > 0L) {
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
        return mediaSession != null && bridgePlayer != null
    }

    fun getStateSnapshot(context: Context? = null): PlaybackStateStore.UnifiedPlaybackState {
        return PlaybackStateStore.getState(context ?: appContextRef)
    }

    fun getSession(): MediaSession? = mediaSession

    fun getOrCreateSession(context: Context): MediaSession {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        mediaSession?.let { return it }

        return runOnMainBlocking {
            mediaSession?.let { return@runOnMainBlocking it }
            if (!observerRegistered) {
                PlaybackStateStore.addObserver(unifiedObserver)
                observerRegistered = true
            }

            val loaded = PlaybackStateStore.getState(appCtx)
            val player = bridgePlayer ?: YmsBridgePlayer().also { bridgePlayer = it }
            maybeLoadArtworkAsync(loaded.artworkUrl)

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

            val created = MediaSession.Builder(appCtx, player)
                .setId(SESSION_ID)
                .setSessionActivity(sessionActivity)
                .build()

            mediaSession = created
            player.notifyStateChanged()
            created
        } ?: throw IllegalStateException("Failed to initialize MediaSession on main thread")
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

    fun releaseSession() {
        runOnMainBlocking {
            if (observerRegistered) {
                PlaybackStateStore.removeObserver(unifiedObserver)
                observerRegistered = false
            }
            cachedArtworkBytes = null
            lastLoadedArtworkKey = ""
            loadingArtworkKey = ""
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
            if (lastLoadedArtworkKey.isNotEmpty() || cachedArtworkBytes != null) {
                lastLoadedArtworkKey = ""
                loadingArtworkKey = ""
                cachedArtworkBytes = null
                postPlayerInvalidate()
            }
            return
        }
        if (clean == lastLoadedArtworkKey || clean == loadingArtworkKey) {
            return
        }
        loadingArtworkKey = clean
        artworkExecutor.execute {
            val bytes = decodeOrFetchArtworkBytes(clean)
            val currentArt = PlaybackStateStore.getState(appContextRef).artworkUrl.trim()
            if (loadingArtworkKey == clean || currentArt == clean) {
                lastLoadedArtworkKey = clean
                loadingArtworkKey = ""
                cachedArtworkBytes = bytes
                if (bytes != null) {
                    postPlayerInvalidate()
                }
            }
        }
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
                        val rawBytes = conn.inputStream.use { it.readBytes() }
                        decodeScaledBitmap(rawBytes)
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

            return State.Builder()
                .setAvailableCommands(commandsBuilder.build())
                .setPlayWhenReady(snap.isPlaying, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
                .setPlaybackState(Player.STATE_READY)
                .setPlaybackParameters(PlaybackParameters(snap.playbackRate))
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
