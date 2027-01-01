package com.yms.music

import android.content.ComponentCallbacks2
import android.content.Context
import android.graphics.Bitmap
import android.media.audiofx.Equalizer
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.abs

/**
 * Single-instance AndroidX Media3 ExoPlayer engine for native local audio playback.
 *
 * Guarantees:
 * - Decoupled from MainActivity/WebView lifecycle; survives Home, screen off, app switch,
 *   Activity recreation, and Recent Apps swipe when actively playing/buffering.
 * - Single shared ExoPlayer with AudioAttributes (USAGE_MEDIA / AUDIO_CONTENT_TYPE_MUSIC),
 *   automatic AudioFocus management, ACTION_AUDIO_BECOMING_NOISY pause (no auto-resume),
 *   and WAKE_MODE_LOCAL for screen-off playback stability.
 * - Monotonic trackGeneration & stateVersion stamps so WebView can safely drop stale events.
 * - Clean hardware 10-band Equalizer binding, sleep timer (off | eot | minutes),
 *   and bounded off-main-thread artwork loading for MediaStyle / ColorOS Live Alerts.
 */
@OptIn(UnstableApi::class)
object NativeLocalAudioEngine {

    private const val TAG = "YMSNativeLocalEngine"
    private const val MAX_CONSECUTIVE_ERRORS = 6
    private const val ARTWORK_MAX_DIM = 384
    private const val EXTRA_TRACK_KEY = "yms_track_key"
    private const val EXTRA_URI = "yms_uri"
    private const val EXTRA_COVER_URI = "yms_cover_uri"
    private const val EXTRA_ALBUM_ID = "yms_album_id"
    private const val EXTRA_SOURCE_TYPE = "yms_source_type"
    private const val EXTRA_DURATION_MS = "yms_duration_ms"
    private const val EXTRA_FILE_NAME = "yms_file_name"

    private val YMS_EQ_CENTER_FREQS_HZ = intArrayOf(31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000)

    data class NativeTrackItem(
        val key: String,
        val uri: String,
        val title: String,
        val artist: String,
        val album: String,
        val coverUri: String = "",
        val albumId: Long = -1L,
        val sourceType: String = "",
        val durationMs: Long = 0L,
        val fileName: String = ""
    ) {
        fun toMediaItem(): MediaItem {
            val metaBuilder = MediaMetadata.Builder()
                .setTitle(title.ifBlank { "YMS Music" })
                .setArtist(artist.ifBlank { "YMS" })
                .setAlbumTitle(album.ifBlank { "YMS Music" })
                .setIsPlayable(true)
            val cleanCover = coverUri.trim()
            if (cleanCover.startsWith("http://", ignoreCase = true) ||
                cleanCover.startsWith("https://", ignoreCase = true) ||
                cleanCover.startsWith("content://", ignoreCase = true)
            ) {
                try {
                    metaBuilder.setArtworkUri(Uri.parse(cleanCover))
                } catch (_: Throwable) {
                }
            }
            val extras = Bundle().apply {
                putString(EXTRA_TRACK_KEY, key)
                putString(EXTRA_URI, uri)
                putString(EXTRA_COVER_URI, coverUri)
                putLong(EXTRA_ALBUM_ID, albumId)
                putString(EXTRA_SOURCE_TYPE, sourceType)
                putLong(EXTRA_DURATION_MS, durationMs)
                putString(EXTRA_FILE_NAME, fileName)
            }
            metaBuilder.setExtras(extras)
            return MediaItem.Builder()
                .setMediaId(key)
                .setUri(Uri.parse(uri))
                .setMediaMetadata(metaBuilder.build())
                .build()
        }

        fun toJSObject(): JSObject = JSObject().apply {
            put("key", key)
            put("uri", uri)
            put("title", title)
            put("artist", artist)
            put("album", album)
            put("coverUri", coverUri)
            put("albumId", albumId)
            put("sourceType", sourceType)
            put("durationMs", durationMs)
            put("fileName", fileName)
        }

        companion object {
            fun fromJSObject(obj: JSObject?): NativeTrackItem? {
                if (obj == null) return null
                val uri = obj.optString("uri", "").trim()
                if (uri.isBlank() ||
                    (!uri.startsWith("content://", ignoreCase = true) && !uri.startsWith("file://", ignoreCase = true))
                ) {
                    return null
                }
                val fileName = obj.optString("fileName", "").trim()
                val key = obj.optString("key", "").trim()
                    .ifBlank { fileName }
                    .ifBlank { uri }
                val title = obj.optString("title", "").trim()
                    .ifBlank { fileName.substringBeforeLast('.') }
                    .ifBlank { "YMS Music" }
                val artist = obj.optString("artist", "").trim().ifBlank { "YMS" }
                val album = obj.optString("album", "").trim().ifBlank { "YMS Music" }
                val coverUri = obj.optString("coverUri", "").trim()
                val albumId = if (obj.has("albumId")) obj.optLong("albumId", -1L) else -1L
                val sourceType = obj.optString("sourceType", "").trim()
                val durationMs = when {
                    obj.has("durationMs") -> obj.optLong("durationMs", 0L).coerceAtLeast(0L)
                    obj.has("duration") -> (obj.optDouble("duration", 0.0) * 1000.0).toLong().coerceAtLeast(0L)
                    else -> 0L
                }
                return NativeTrackItem(
                    key = key,
                    uri = uri,
                    title = title,
                    artist = artist,
                    album = album,
                    coverUri = coverUri,
                    albumId = albumId,
                    sourceType = sourceType,
                    durationMs = durationMs,
                    fileName = fileName
                )
            }
        }
    }

    interface EngineEventListener {
        fun onNativePlaybackUpdated(snapshot: JSObject, reason: String)
        fun onNativePlaybackError(errorPayload: JSObject)
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val artworkExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "YmsNativeArtwork").apply { isDaemon = true }
    }
    private val listeners = CopyOnWriteArraySet<EngineEventListener>()
    private val stateLock = Any()

    @Volatile
    private var appContextRef: Context? = null

    @Volatile
    private var exoPlayer: ExoPlayer? = null

    @Volatile
    private var equalizer: Equalizer? = null

    @Volatile
    private var equalizerSessionId: Int = C.AUDIO_SESSION_ID_UNSET

    @Volatile
    private var eqHardwareSupported: Boolean = true

    @Volatile
    private var eqEnabled: Boolean = false

    @Volatile
    private var eqGainsDb: FloatArray = FloatArray(10)

    @Volatile
    private var queueItems: List<NativeTrackItem> = emptyList()

    @Volatile
    private var queueSignature: String = ""

    @Volatile
    private var playlistId: String = ""

    @Volatile
    private var queueTitle: String = ""

    @Volatile
    private var currentIndex: Int = -1

    @Volatile
    private var shuffleEnabled: Boolean = false

    @Volatile
    private var repeatMode: Int = 0 // 0 = off, 1 = all, 2 = one

    @Volatile
    private var sleepTimerMode: String = "off"

    @Volatile
    private var nativeSessionId: String = UUID.randomUUID().toString()

    @Volatile
    private var trackGeneration: Long = 0L

    @Volatile
    private var stateVersion: Long = 0L

    @Volatile
    private var lastAction: String = "init"

    @Volatile
    private var lastPositionMs: Long = 0L

    @Volatile
    private var lastDurationMs: Long = 0L

    @Volatile
    private var lastIsPlaying: Boolean = false

    @Volatile
    private var lastPlaybackState: String = "idle" // idle | loading | buffering | playing | paused | stopped | error

    @Volatile
    private var lastErrorMessage: String = ""

    @Volatile
    private var consecutiveErrors: Int = 0

    @Volatile
    private var cachedArtworkTrackKey: String = ""

    @Volatile
    private var cachedArtworkBytes: ByteArray? = null

    @Volatile
    private var artworkRequestSeq: Long = 0L

    private var sleepTimerRunnable: Runnable? = null
    private var pendingPositionSyncRunnable: Runnable? = null
    private var volumeFadeRunnable: Runnable? = null
    private var lastLoadElapsedMs: Long = 0L
    private var lastEmittedMetaSig: String = ""
    private var lastEmittedPosMs: Long = -1L
    private var lastEmittedElapsedMs: Long = 0L

    private val playerListener = object : Player.Listener {
        override fun onAudioSessionIdChanged(audioSessionId: Int) {
            if (audioSessionId != C.AUDIO_SESSION_ID_UNSET && audioSessionId > 0) {
                if (hasActiveNonZeroEq()) {
                    rebindEqualizer(audioSessionId)
                } else {
                    releaseEqualizer()
                }
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            val player = exoPlayer ?: return
            val ctx = appContextRef ?: return
            if (isPlaying) {
                consecutiveErrors = 0
                lastErrorMessage = ""
            }
            val resolvedState = resolvePlaybackStateString(player)
            updateCachedPlayerMetrics(player, resolvedState)
            val reason = if (isPlaying) "native_playing" else "native_paused"
            lastAction = reason
            pushStateToStoreAndListeners(ctx, reason, forceEmit = true)
            schedulePositionHeartbeatIfNeeded()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            val player = exoPlayer ?: return
            val ctx = appContextRef ?: return
            if (playbackState == Player.STATE_ENDED) {
                if (sleepTimerMode == "eot") {
                    clearSleepTimerInternal()
                    sleepTimerMode = "off"
                    player.playWhenReady = false
                    player.seekTo(0L)
                    updateCachedPlayerMetrics(player, "paused")
                    lastAction = "native_sleep_eot"
                    pushStateToStoreAndListeners(ctx, "native_sleep_eot", forceEmit = true)
                    return
                }
                if (repeatMode == 2 && queueItems.isNotEmpty()) {
                    player.seekTo(0L)
                    player.play()
                    return
                }
                updateCachedPlayerMetrics(player, "stopped")
                lastAction = "native_exo_ended"
                pushStateToStoreAndListeners(ctx, "native_exo_ended", forceEmit = true)
                return
            }

            if (playbackState == Player.STATE_READY) {
                consecutiveErrors = 0
                lastErrorMessage = ""
            }
            val resolved = resolvePlaybackStateString(player)
            updateCachedPlayerMetrics(player, resolved)
            lastAction = when (playbackState) {
                Player.STATE_BUFFERING -> "native_buffering"
                Player.STATE_READY -> if (player.isPlaying) "native_ready_playing" else "native_ready_paused"
                else -> "native_idle"
            }
            pushStateToStoreAndListeners(ctx, lastAction, forceEmit = true)
            schedulePositionHeartbeatIfNeeded()
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            val player = exoPlayer ?: return
            val ctx = appContextRef ?: return
            if (sleepTimerMode == "eot" && reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                clearSleepTimerInternal()
                sleepTimerMode = "off"
                player.playWhenReady = false
                updateCachedPlayerMetrics(player, "paused")
                lastAction = "native_sleep_eot"
                pushStateToStoreAndListeners(ctx, "native_sleep_eot", forceEmit = true)
                return
            }
            val nextIdx = player.currentMediaItemIndex
            if (nextIdx in queueItems.indices) {
                currentIndex = nextIdx
                trackGeneration += 1L
                val item = queueItems[nextIdx]
                lastPositionMs = player.currentPosition.coerceAtLeast(0L)
                lastDurationMs = resolveDurationMs(player, item)
                maybeLoadTrackArtworkAsync(ctx, item)
            }
            val action = when (reason) {
                Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> "native_next"
                Player.MEDIA_ITEM_TRANSITION_REASON_AUTO -> "native_exo_transition"
                else -> "native_track_changed"
            }
            lastAction = action
            updateCachedPlayerMetrics(player, resolvePlaybackStateString(player))
            pushStateToStoreAndListeners(ctx, action, forceEmit = true)
        }

        override fun onPlaybackParametersChanged(playbackParameters: androidx.media3.common.PlaybackParameters) {
            val player = exoPlayer ?: return
            val ctx = appContextRef ?: return
            updateCachedPlayerMetrics(player, resolvePlaybackStateString(player))
            lastAction = "native_rate_changed"
            pushStateToStoreAndListeners(ctx, "native_rate_changed", forceEmit = true)
        }

        override fun onShuffleModeEnabledChanged(shuffleEnabledFlag: Boolean) {
            shuffleEnabled = shuffleEnabledFlag
            val ctx = appContextRef ?: return
            lastAction = "native_shuffle"
            pushStateToStoreAndListeners(ctx, "native_shuffle", forceEmit = true)
            MediaSessionManager.refreshCustomLayout(ctx)
        }

        override fun onRepeatModeChanged(exoRepeatMode: Int) {
            repeatMode = fromExoRepeatMode(exoRepeatMode)
            val ctx = appContextRef ?: return
            lastAction = "native_repeat"
            pushStateToStoreAndListeners(ctx, "native_repeat", forceEmit = true)
            MediaSessionManager.refreshCustomLayout(ctx)
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int
        ) {
            if (reason == Player.DISCONTINUITY_REASON_SEEK ||
                reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT
            ) {
                val player = exoPlayer ?: return
                val ctx = appContextRef ?: return
                updateCachedPlayerMetrics(player, resolvePlaybackStateString(player))
                lastAction = "native_seek"
                pushStateToStoreAndListeners(ctx, "native_seek", forceEmit = true)
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            val player = exoPlayer ?: return
            val ctx = appContextRef ?: return
            consecutiveErrors += 1
            val failingItem = getCurrentTrackItem()
            val message = error.message ?: "ExoPlayer error (${error.errorCodeName})"
            lastErrorMessage = message
            Logger.warn(TAG, "ExoPlayer error #$consecutiveErrors on ${failingItem?.key}: $message")

            emitErrorToListeners(
                JSObject().apply {
                    put("trackId", failingItem?.key ?: "")
                    put("uri", failingItem?.uri ?: "")
                    put("code", error.errorCodeName)
                    put("message", message)
                    put("consecutiveErrors", consecutiveErrors)
                }
            )

            val canAutoSkip = queueItems.size > 1 && consecutiveErrors < minOf(queueItems.size, MAX_CONSECUTIVE_ERRORS)
            if (canAutoSkip && player.hasNextMediaItem()) {
                player.seekToNextMediaItem()
                player.prepare()
                player.play()
                return
            }

            updateCachedPlayerMetrics(player, "error")
            lastAction = "native_error"
            pushStateToStoreAndListeners(ctx, "native_error", forceEmit = true)
        }
    }

    fun addEventListener(listener: EngineEventListener) {
        listeners.add(listener)
    }

    fun removeEventListener(listener: EngineEventListener) {
        listeners.remove(listener)
    }

    fun hasLoadedQueue(): Boolean = queueItems.isNotEmpty() && currentIndex in queueItems.indices

    fun isPlayerCreated(): Boolean = exoPlayer != null

    fun isPlaying(): Boolean = lastIsPlaying

    fun isPlaybackActiveOrBuffering(): Boolean {
        return lastIsPlaying || lastPlaybackState == "buffering" || lastPlaybackState == "loading"
    }

    fun getCurrentPlaybackState(): String = lastPlaybackState

    fun isEqHardwareSupported(): Boolean = eqHardwareSupported

    fun getOrCreateSessionPlayer(context: Context): Player {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        return runOnMainBlocking {
            getOrCreatePlayerLocked(appCtx)
        } ?: throw IllegalStateException("Unable to create ExoPlayer on main thread")
    }

    fun loadQueueAndPlay(
        context: Context,
        items: List<NativeTrackItem>,
        startIndex: Int,
        startPositionMs: Long,
        playWhenReady: Boolean,
        shuffle: Boolean,
        repeatMode: Int,
        signature: String,
        eqEnabled: Boolean? = null,
        eqGainsDb: FloatArray? = null,
        playlistId: String = "",
        queueTitle: String = ""
    ): Boolean {
        if (items.isEmpty()) return false
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val safeIdx = startIndex.coerceIn(0, items.lastIndex)
        val safeStartMs = startPositionMs.coerceAtLeast(0L)
        val safeRepeat = repeatMode.coerceIn(0, 2)
        // Build MediaItem list on the calling background thread so large queues never stall the UI thread.
        val preparedItems = items.toList()
        val mediaItems = preparedItems.map { it.toMediaItem() }

        return runOnMainBlocking {
            val wasIdle = exoPlayer == null || exoPlayer?.playbackState == Player.STATE_IDLE || exoPlayer?.playbackState == Player.STATE_ENDED
            val player = getOrCreatePlayerLocked(appCtx)
            if (eqEnabled != null) this.eqEnabled = eqEnabled
            if (eqGainsDb != null && eqGainsDb.size == 10) {
                this.eqGainsDb = eqGainsDb.copyOf()
            }

            synchronized(stateLock) {
                queueItems = preparedItems
                queueSignature = signature
                this.playlistId = playlistId
                this.queueTitle = queueTitle
                currentIndex = safeIdx
                shuffleEnabled = shuffle
                this.repeatMode = safeRepeat
                trackGeneration += 1L
                consecutiveErrors = 0
                lastErrorMessage = ""
                lastPositionMs = safeStartMs
                lastDurationMs = preparedItems[safeIdx].durationMs.coerceAtLeast(0L)
                lastPlaybackState = "loading"
                lastAction = if (playWhenReady) "native_load_play" else "native_load_paused"
            }

            // Configure or bypass Equalizer strictly BEFORE prepare()/playWhenReady to prevent OEM DSP gain transients.
            applyEqualizerSettings()
            lastLoadElapsedMs = SystemClock.elapsedRealtime()
            if (playWhenReady && wasIdle) {
                startColdStartVolumeFade(player, 150L)
            } else {
                cancelVolumeFadeAndRestoreFull(player)
            }

            player.setMediaItems(mediaItems, safeIdx, safeStartMs)
            player.shuffleModeEnabled = shuffle
            player.repeatMode = toExoRepeatMode(safeRepeat)
            player.prepare()
            player.playWhenReady = playWhenReady

            val currentItem = preparedItems[safeIdx]
            maybeLoadTrackArtworkAsync(appCtx, currentItem)
            pushStateToStoreAndListeners(appCtx, lastAction, forceEmit = true)
            MediaSessionManager.syncPlayerForSource(appCtx, "local")
            ensureMediaServiceForLocalPlayback(appCtx, playWhenReady)
            schedulePositionHeartbeatIfNeeded()
            true
        } ?: false
    }

    fun playIndex(
        context: Context,
        index: Int,
        startPositionMs: Long = 0L,
        playWhenReady: Boolean = true
    ): Boolean {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        return runOnMainBlocking {
            val player = exoPlayer ?: return@runOnMainBlocking false
            if (index !in queueItems.indices) return@runOnMainBlocking false
            val safeStart = startPositionMs.coerceAtLeast(0L)
            synchronized(stateLock) {
                currentIndex = index
                trackGeneration += 1L
                consecutiveErrors = 0
                lastErrorMessage = ""
                lastPositionMs = safeStart
                lastDurationMs = queueItems[index].durationMs.coerceAtLeast(0L)
                lastPlaybackState = "loading"
                lastAction = if (playWhenReady) "native_play_index" else "native_cue_index"
            }
            player.seekTo(index, safeStart)
            player.prepare()
            player.playWhenReady = playWhenReady
            maybeLoadTrackArtworkAsync(appCtx, queueItems[index])
            pushStateToStoreAndListeners(appCtx, lastAction, forceEmit = true)
            MediaSessionManager.syncPlayerForSource(appCtx, "local")
            ensureMediaServiceForLocalPlayback(appCtx, playWhenReady)
            schedulePositionHeartbeatIfNeeded()
            true
        } ?: false
    }

    fun updateQueue(
        context: Context,
        items: List<NativeTrackItem>,
        currentIndex: Int,
        signature: String
    ) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        if (items.isEmpty()) return
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            val oldKey = getCurrentTrackItem()?.key
            val safeIdx = currentIndex.coerceIn(0, items.lastIndex)
            val newCurrentKey = items[safeIdx].key
            val keepPos = oldKey != null && oldKey == newCurrentKey
            val posMs = if (keepPos) player.currentPosition.coerceAtLeast(0L) else 0L
            val wasPlaying = player.playWhenReady

            synchronized(stateLock) {
                queueItems = items.toList()
                queueSignature = signature
                this.currentIndex = safeIdx
                if (!keepPos) trackGeneration += 1L
                lastAction = "native_update_queue"
            }
            val mediaItems = items.map { it.toMediaItem() }
            if (keepPos) {
                val curExoIdx = player.currentMediaItemIndex
                val beforeItems = mediaItems.subList(0, safeIdx)
                val afterItems = if (safeIdx + 1 < mediaItems.size) mediaItems.subList(safeIdx + 1, mediaItems.size) else emptyList()
                if (curExoIdx in 0 until player.mediaItemCount) {
                    if (curExoIdx + 1 < player.mediaItemCount) {
                        player.removeMediaItems(curExoIdx + 1, player.mediaItemCount)
                    }
                    if (curExoIdx > 0) {
                        player.removeMediaItems(0, curExoIdx)
                    }
                    if (beforeItems.isNotEmpty()) player.addMediaItems(0, beforeItems)
                    if (afterItems.isNotEmpty()) player.addMediaItems(player.mediaItemCount, afterItems)
                } else {
                    player.setMediaItems(mediaItems, safeIdx, posMs)
                    player.prepare()
                    player.playWhenReady = wasPlaying
                }
            } else {
                player.setMediaItems(mediaItems, safeIdx, posMs)
                player.prepare()
                player.playWhenReady = wasPlaying
                maybeLoadTrackArtworkAsync(appCtx, items[safeIdx])
            }
            pushStateToStoreAndListeners(appCtx, "native_update_queue", forceEmit = true)
            MediaSessionManager.refreshCustomLayout(appCtx)
        }
    }

    fun setPlaybackModes(context: Context, shuffle: Boolean, repeatMode: Int) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val safeRepeat = repeatMode.coerceIn(0, 2)
        runOnMain {
            synchronized(stateLock) {
                this.shuffleEnabled = shuffle
                this.repeatMode = safeRepeat
                lastAction = "native_modes"
            }
            exoPlayer?.let { p ->
                if (p.shuffleModeEnabled != shuffle) p.shuffleModeEnabled = shuffle
                val targetExoRepeat = toExoRepeatMode(safeRepeat)
                if (p.repeatMode != targetExoRepeat) p.repeatMode = targetExoRepeat
            }
            pushStateToStoreAndListeners(appCtx, "native_modes", forceEmit = true)
            MediaSessionManager.refreshCustomLayout(appCtx)
        }
    }

    fun syncEqualizer(enabled: Boolean, gainsDb: FloatArray?) {
        runOnMain {
            eqEnabled = enabled
            if (gainsDb != null && gainsDb.size == 10) {
                eqGainsDb = gainsDb.copyOf()
            }
            applyEqualizerSettings()
        }
    }

    fun setSleepTimer(context: Context, mode: String) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val clean = mode.trim().lowercase().ifBlank { "off" }
        runOnMain {
            clearSleepTimerInternal()
            sleepTimerMode = clean
            if (clean == "off" || clean == "eot") return@runOnMain
            val minutes = clean.toLongOrNull() ?: return@runOnMain
            if (minutes <= 0L) {
                sleepTimerMode = "off"
                return@runOnMain
            }
            val delayMs = (minutes * 60_000L).coerceAtMost(24L * 60L * 60_000L)
            val task = Runnable {
                sleepTimerRunnable = null
                sleepTimerMode = "off"
                pause(appCtx, "native_sleep_timer")
            }
            sleepTimerRunnable = task
            mainHandler.postDelayed(task, delayMs)
        }
    }

    fun pauseForExternalSourceSwitch(context: Context, targetSource: String) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer
            if (player != null) {
                cancelVolumeFadeAndRestoreFull(player)
                try {
                    if (player.isPlaying || player.playWhenReady) {
                        player.playWhenReady = false
                        player.pause()
                    }
                    lastPositionMs = player.currentPosition.coerceAtLeast(0L)
                    lastDurationMs = resolveDurationMs(player, getCurrentTrackItem())
                } catch (t: Throwable) {
                    Logger.warn(TAG, "pauseForExternalSourceSwitch warning: ${t.message}")
                }
            }
            lastIsPlaying = false
            lastPlaybackState = if (hasLoadedQueue()) "paused" else "idle"
            lastAction = "switch_to_$targetSource"
            cancelPositionHeartbeat()
            MediaSessionManager.syncPlayerForSource(appCtx, targetSource)
            if (targetSource.equals("youtube", ignoreCase = true)) {
                val cur = PlaybackStateStore.getState(appCtx)
                if (cur.source == "local") {
                    PlaybackStateStore.updateState(
                        appCtx,
                        cur.copy(
                            isPlaying = false,
                            playbackState = "paused",
                            nativeEngineActive = false,
                            positionMs = lastPositionMs,
                            lastAction = lastAction
                        ),
                        "switch_to_youtube"
                    )
                }
            } else {
                pushStateToStoreAndListeners(appCtx, lastAction, forceEmit = true)
            }
        }
    }

    fun play(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (!hasLoadedQueue()) return@runOnMain
            val wasIdleOrEnded = player.playbackState == Player.STATE_IDLE || player.playbackState == Player.STATE_ENDED
            if (wasIdleOrEnded) {
                if (player.playbackState == Player.STATE_ENDED) {
                    player.seekTo(0L)
                }
                startColdStartVolumeFade(player, 120L)
                player.prepare()
            }
            lastAction = "native_play"
            player.playWhenReady = true
            player.play()
            ensureMediaServiceForLocalPlayback(appCtx, true)
            schedulePositionHeartbeatIfNeeded()
        }
    }

    fun pause(context: Context, reason: String = "native_pause") {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer
            if (player != null) {
                cancelVolumeFadeAndRestoreFull(player)
                player.playWhenReady = false
                player.pause()
                updateCachedPlayerMetrics(player, if (hasLoadedQueue()) "paused" else "idle")
            } else {
                lastIsPlaying = false
                lastPlaybackState = if (hasLoadedQueue()) "paused" else "idle"
            }
            lastAction = reason
            cancelPositionHeartbeat()
            pushStateToStoreAndListeners(appCtx, reason, forceEmit = true)
        }
    }

    fun togglePlayPause(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (player.isPlaying || (player.playWhenReady && player.playbackState == Player.STATE_BUFFERING)) {
                pause(appCtx, "native_toggle_pause")
            } else {
                play(appCtx)
            }
        }
    }

    fun skipToNext(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (queueItems.isEmpty()) return@runOnMain
            lastAction = "native_next"
            consecutiveErrors = 0
            if (player.hasNextMediaItem()) {
                player.seekToNextMediaItem()
            } else if (queueItems.size > 1) {
                player.seekTo(0, 0L)
            } else {
                player.seekTo(0L)
            }
            player.prepare()
            player.playWhenReady = true
            player.play()
            ensureMediaServiceForLocalPlayback(appCtx, true)
        }
    }

    fun skipToPrevious(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (queueItems.isEmpty()) return@runOnMain
            lastAction = "native_prev"
            consecutiveErrors = 0
            if (player.currentPosition > 4000L) {
                player.seekTo(0L)
            } else if (player.hasPreviousMediaItem()) {
                player.seekToPreviousMediaItem()
            } else if (queueItems.size > 1) {
                player.seekTo(queueItems.lastIndex, 0L)
            } else {
                player.seekTo(0L)
            }
            if (player.playbackState == Player.STATE_IDLE || player.playbackState == Player.STATE_ENDED) {
                player.prepare()
            }
            player.playWhenReady = true
            player.play()
            ensureMediaServiceForLocalPlayback(appCtx, true)
        }
    }

    fun seekToMs(context: Context, positionMs: Long) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            val dur = resolveDurationMs(player, getCurrentTrackItem())
            val safePos = if (dur > 0L) positionMs.coerceIn(0L, dur) else positionMs.coerceAtLeast(0L)
            lastPositionMs = safePos
            lastAction = "native_seek"
            player.seekTo(safePos)
            pushStateToStoreAndListeners(appCtx, "native_seek", forceEmit = true)
        }
    }

    fun stopPlayback(context: Context, reason: String = "native_stop") {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            clearSleepTimerInternal()
            sleepTimerMode = "off"
            cancelPositionHeartbeat()
            val player = exoPlayer
            if (player != null) {
                player.playWhenReady = false
                player.pause()
                player.stop()
                lastPositionMs = player.currentPosition.coerceAtLeast(0L)
            }
            lastIsPlaying = false
            lastPlaybackState = "stopped"
            lastAction = reason
            pushStateToStoreAndListeners(appCtx, reason, forceEmit = true)
        }
    }

    fun getSnapshotJSObject(context: Context?, includeQueue: Boolean = false): JSObject {
        val ctx = context?.applicationContext ?: appContextRef
        val player = exoPlayer
        val curItem = getCurrentTrackItem()
        val hasTrack = curItem != null
        val isPlayingNow = lastIsPlaying
        val posMs = if (player != null && Looper.myLooper() == Looper.getMainLooper()) {
            player.currentPosition.coerceAtLeast(0L).also { lastPositionMs = it }
        } else {
            lastPositionMs
        }
        val durMs = if (player != null && Looper.myLooper() == Looper.getMainLooper()) {
            resolveDurationMs(player, curItem).also { if (it > 0L) lastDurationMs = it }
        } else {
            if (lastDurationMs > 0L) lastDurationMs else (curItem?.durationMs ?: 0L)
        }
        val out = JSObject().apply {
            put("source", "local")
            put("nativeEngineActive", hasTrack)
            put("exoCreated", exoPlayer != null)
            put("hasTrack", hasTrack)
            put("nativeSessionId", nativeSessionId)
            put("trackGeneration", trackGeneration)
            put("stateVersion", stateVersion)
            put("trackId", curItem?.key ?: "")
            put("trackUri", curItem?.uri ?: "")
            put("fileName", curItem?.fileName ?: "")
            put("title", curItem?.title ?: "")
            put("artist", curItem?.artist ?: "")
            put("album", curItem?.album ?: "")
            put("artworkUrl", curItem?.coverUri ?: "")
            put("isPlaying", isPlayingNow)
            put("playbackState", lastPlaybackState)
            put("positionMs", posMs)
            put("position", posMs / 1000.0)
            put("durationMs", durMs)
            put("duration", durMs / 1000.0)
            put("queueIndex", if (hasTrack) currentIndex else -1)
            put("queueSize", queueItems.size)
            put("queueSignature", queueSignature)
            put("playlistId", playlistId)
            put("queueTitle", queueTitle)
            put("shuffleEnabled", shuffleEnabled)
            put("repeatMode", repeatMode)
            put("sleepTimerMode", sleepTimerMode)
            put("eqHardwareSupported", eqHardwareSupported)
            put("lastAction", lastAction)
            if (lastErrorMessage.isNotBlank()) put("lastError", lastErrorMessage)
            if (includeQueue) {
                val ids = JSArray()
                for (it in queueItems) ids.put(it.key)
                put("queueTrackIds", ids)
            }
        }
        if (ctx != null) {
            out.put("mediaServiceRunning", YMSMediaService.isRunning)
        }
        return out
    }

    fun trimMemoryCaches(level: Int) {
        val severe = level in ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW..ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND
        if (severe && !lastIsPlaying) {
            cachedArtworkBytes = null
            cachedArtworkTrackKey = ""
        }
    }

    fun release() {
        runOnMainBlocking {
            clearSleepTimerInternal()
            cancelPositionHeartbeat()
            cancelVolumeFadeAndRestoreFull(exoPlayer)
            releaseEqualizer()
            val player = exoPlayer
            exoPlayer = null
            if (player != null) {
                try {
                    player.removeListener(playerListener)
                    player.stop()
                    player.clearMediaItems()
                    player.release()
                } catch (t: Throwable) {
                    Logger.warn(TAG, "ExoPlayer release warning: ${t.message}")
                }
            }
            synchronized(stateLock) {
                queueItems = emptyList()
                queueSignature = ""
                playlistId = ""
                queueTitle = ""
                currentIndex = -1
                lastIsPlaying = false
                lastPlaybackState = "idle"
                lastPositionMs = 0L
                lastDurationMs = 0L
                lastErrorMessage = ""
                consecutiveErrors = 0
                cachedArtworkBytes = null
                cachedArtworkTrackKey = ""
                nativeSessionId = UUID.randomUUID().toString()
            }
        }
    }

    private fun hasActiveNonZeroEq(): Boolean {
        if (!eqEnabled) return false
        for (g in eqGainsDb) {
            if (g.isFinite() && abs(g) > 0.05f) return true
        }
        return false
    }

    private fun startColdStartVolumeFade(player: ExoPlayer, durationMs: Long) {
        cancelVolumeFadeOnly()
        try {
            player.volume = 0f
        } catch (_: Throwable) {
            return
        }
        val armMs = SystemClock.elapsedRealtime()
        var fadeStartMs = -1L
        val safeDuration = durationMs.coerceIn(60L, 400L).toFloat()
        val step = object : Runnable {
            override fun run() {
                val active = exoPlayer
                if (active !== player || !player.playWhenReady) {
                    volumeFadeRunnable = null
                    try { player.volume = 1f } catch (_: Throwable) {}
                    return
                }
                val now = SystemClock.elapsedRealtime()
                if (fadeStartMs < 0L) {
                    if (player.playbackState == Player.STATE_READY && player.isPlaying) {
                        fadeStartMs = now
                    } else if ((now - armMs) > 2500L) {
                        // Safety timeout guarantees volume is never left muted if playback stalls or transitions.
                        volumeFadeRunnable = null
                        try { player.volume = 1f } catch (_: Throwable) {}
                        return
                    } else {
                        volumeFadeRunnable = this
                        mainHandler.postDelayed(this, 20L)
                        return
                    }
                }
                val elapsed = (now - fadeStartMs).coerceAtLeast(0L)
                val t = (elapsed.toFloat() / safeDuration).coerceIn(0f, 1f)
                val eased = t * t * (3f - 2f * t) // smoothstep
                try {
                    player.volume = eased
                } catch (_: Throwable) {}
                if (t < 1f) {
                    volumeFadeRunnable = this
                    mainHandler.postDelayed(this, 18L)
                } else {
                    volumeFadeRunnable = null
                    try { player.volume = 1f } catch (_: Throwable) {}
                }
            }
        }
        volumeFadeRunnable = step
        mainHandler.postDelayed(step, 20L)
    }

    private fun cancelVolumeFadeOnly() {
        volumeFadeRunnable?.let { mainHandler.removeCallbacks(it) }
        volumeFadeRunnable = null
    }

    private fun cancelVolumeFadeAndRestoreFull(player: ExoPlayer?) {
        cancelVolumeFadeOnly()
        if (player != null) {
            try { player.volume = 1f } catch (_: Throwable) {}
        }
    }

    private fun getOrCreatePlayerLocked(appCtx: Context): ExoPlayer {
        exoPlayer?.let { return it }
        val attrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()
        val created = ExoPlayer.Builder(appCtx)
            .setAudioAttributes(attrs, /* handleAudioFocus= */ true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .build()
        created.addListener(playerListener)
        exoPlayer = created
        // Never attach hardware Equalizer eagerly during cold player creation; bind lazily only if active & non-flat.
        if (hasActiveNonZeroEq()) {
            val sid = created.audioSessionId
            if (sid != C.AUDIO_SESSION_ID_UNSET && sid > 0) {
                rebindEqualizer(sid)
            }
        }
        return created
    }

    private fun rebindEqualizer(audioSessionId: Int) {
        if (!hasActiveNonZeroEq()) {
            releaseEqualizer()
            return
        }
        if (equalizer != null && equalizerSessionId == audioSessionId) {
            applyEqualizerSettings()
            return
        }
        releaseEqualizer()
        try {
            val eq = Equalizer(0, audioSessionId)
            equalizer = eq
            equalizerSessionId = audioSessionId
            eqHardwareSupported = eq.numberOfBands > 0
            applyEqualizerSettings()
        } catch (t: Throwable) {
            eqHardwareSupported = false
            equalizer = null
            equalizerSessionId = C.AUDIO_SESSION_ID_UNSET
            Logger.warn(TAG, "Hardware Equalizer unavailable on this device: ${t.message}")
        }
    }

    private fun applyEqualizerSettings() {
        if (!hasActiveNonZeroEq()) {
            releaseEqualizer()
            return
        }
        val player = exoPlayer
        if (equalizer == null) {
            val sid = player?.audioSessionId ?: C.AUDIO_SESSION_ID_UNSET
            if (sid == C.AUDIO_SESSION_ID_UNSET || sid <= 0) return
            try {
                val eq = Equalizer(0, sid)
                equalizer = eq
                equalizerSessionId = sid
                eqHardwareSupported = eq.numberOfBands > 0
            } catch (t: Throwable) {
                eqHardwareSupported = false
                equalizer = null
                equalizerSessionId = C.AUDIO_SESSION_ID_UNSET
                Logger.warn(TAG, "Hardware Equalizer lazy-bind unavailable: ${t.message}")
                return
            }
        }
        val eq = equalizer ?: return
        try {
            val bandCount = eq.numberOfBands.toInt()
            val levelRange = eq.bandLevelRange
            val minMb = levelRange[0].toInt()
            val maxMb = levelRange[1].toInt()
            for (b in 0 until bandCount) {
                val centerHz = eq.getCenterFreq(b.toShort()) / 1000
                val gainDb = sampleGainDbForFreq(centerHz)
                val targetMb = (gainDb * 100f).toInt().coerceIn(minMb, maxMb).toShort()
                eq.setBandLevel(b.toShort(), targetMb)
            }
            if (!eq.enabled) {
                eq.enabled = true
            }
        } catch (t: Throwable) {
            Logger.warn(TAG, "applyEqualizerSettings warning: ${t.message}")
        }
    }

    private fun sampleGainDbForFreq(freqHz: Int): Float {
        if (freqHz <= YMS_EQ_CENTER_FREQS_HZ.first()) return eqGainsDb[0]
        if (freqHz >= YMS_EQ_CENTER_FREQS_HZ.last()) return eqGainsDb[9]
        for (i in 0 until YMS_EQ_CENTER_FREQS_HZ.lastIndex) {
            val f0 = YMS_EQ_CENTER_FREQS_HZ[i]
            val f1 = YMS_EQ_CENTER_FREQS_HZ[i + 1]
            if (freqHz in f0..f1) {
                val t = (freqHz - f0).toFloat() / (f1 - f0).toFloat().coerceAtLeast(1f)
                return eqGainsDb[i] + (eqGainsDb[i + 1] - eqGainsDb[i]) * t
            }
        }
        return 0f
    }

    private fun releaseEqualizer() {
        try {
            equalizer?.release()
        } catch (_: Throwable) {
        } finally {
            equalizer = null
            equalizerSessionId = C.AUDIO_SESSION_ID_UNSET
        }
    }

    private fun maybeLoadTrackArtworkAsync(appCtx: Context, item: NativeTrackItem) {
        val trackKey = item.key
        if (trackKey.isBlank()) return
        if (trackKey == cachedArtworkTrackKey && cachedArtworkBytes != null) {
            applyArtworkBytesToCurrentMediaItem(trackKey, cachedArtworkBytes!!)
            return
        }
        val reqSeq = ++artworkRequestSeq
        artworkExecutor.execute {
            val bmp: Bitmap? = try {
                YmsArtworkExtractor.decodeArtworkBitmap(
                    ctx = appCtx,
                    uriStr = item.uri,
                    coverUriStr = item.coverUri.ifBlank { null },
                    albumId = item.albumId,
                    sourceType = item.sourceType,
                    maxDim = ARTWORK_MAX_DIM
                )
            } catch (_: Throwable) {
                null
            }
            if (bmp == null) return@execute
            val jpegBytes = try {
                val out = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.JPEG, 85, out)
                bmp.recycle()
                out.toByteArray()
            } catch (_: Throwable) {
                try {
                    if (!bmp.isRecycled) bmp.recycle()
                } catch (_: Throwable) {
                }
                return@execute
            }
            if (jpegBytes.isEmpty()) return@execute
            val applyTask = Runnable {
                if (reqSeq != artworkRequestSeq) return@Runnable
                val cur = getCurrentTrackItem() ?: return@Runnable
                if (cur.key != trackKey) return@Runnable
                cachedArtworkTrackKey = trackKey
                cachedArtworkBytes = jpegBytes
                applyArtworkBytesToCurrentMediaItem(trackKey, jpegBytes)
            }
            // Defer notification artwork replacement past the cold-start window so it never perturbs initial audio output.
            val sinceLoadMs = SystemClock.elapsedRealtime() - lastLoadElapsedMs
            val delayMs = if (sinceLoadMs < 600L) (600L - sinceLoadMs).coerceAtLeast(150L) else 0L
            mainHandler.postDelayed(applyTask, delayMs)
        }
    }

    private fun applyArtworkBytesToCurrentMediaItem(trackKey: String, jpegBytes: ByteArray) {
        val player = exoPlayer ?: return
        val curIdx = player.currentMediaItemIndex
        val curMedia = player.currentMediaItem ?: return
        if (curMedia.mediaId != trackKey || curIdx !in 0 until player.mediaItemCount) return
        val existingBytes = curMedia.mediaMetadata.artworkData
        if (existingBytes != null && existingBytes.contentEquals(jpegBytes)) return
        try {
            val updatedMeta = curMedia.mediaMetadata.buildUpon()
                .setArtworkData(jpegBytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                .build()
            val updatedItem = curMedia.buildUpon()
                .setMediaMetadata(updatedMeta)
                .build()
            player.replaceMediaItem(curIdx, updatedItem)
        } catch (t: Throwable) {
            Logger.warn(TAG, "applyArtworkBytesToCurrentMediaItem warning: ${t.message}")
        }
    }

    private fun pushStateToStoreAndListeners(appCtx: Context, reason: String, forceEmit: Boolean) {
        val curItem = getCurrentTrackItem()
        val nowElapsed = SystemClock.elapsedRealtime()
        val metaSig = "${curItem?.key}|$lastIsPlaying|$lastPlaybackState|$lastDurationMs|$shuffleEnabled|$repeatMode|$currentIndex|${queueItems.size}|$trackGeneration"
        val posDrift = abs(lastPositionMs - lastEmittedPosMs)
        val shouldEmit = forceEmit || metaSig != lastEmittedMetaSig || posDrift >= 1500L || (nowElapsed - lastEmittedElapsedMs) >= 5000L
        if (!shouldEmit) return

        stateVersion += 1L
        lastEmittedMetaSig = metaSig
        lastEmittedPosMs = lastPositionMs
        lastEmittedElapsedMs = nowElapsed

        val prevStore = PlaybackStateStore.getState(appCtx)
        val sameTrack = curItem != null && prevStore.source == "local" && prevStore.trackId == curItem.key
        val nextUnified = prevStore.copy(
            trackId = curItem?.key ?: "",
            trackUri = curItem?.uri ?: "",
            title = curItem?.title ?: "",
            artist = curItem?.artist ?: "",
            album = curItem?.album ?: "",
            artworkUrl = if (sameTrack && prevStore.artworkUrl.isNotBlank()) prevStore.artworkUrl else (curItem?.coverUri ?: ""),
            source = "local",
            isPlaying = lastIsPlaying,
            playbackState = lastPlaybackState,
            positionMs = lastPositionMs,
            durationMs = if (lastDurationMs > 0L) lastDurationMs else (curItem?.durationMs ?: 0L),
            hasTrack = curItem != null,
            lyricStatus = if (sameTrack) prevStore.lyricStatus else "",
            lyricCurrent = if (sameTrack) prevStore.lyricCurrent else "",
            lyricNext = if (sameTrack) prevStore.lyricNext else "",
            shuffleEnabled = shuffleEnabled,
            repeatMode = repeatMode,
            queueIndex = if (curItem != null) currentIndex else -1,
            queueSize = queueItems.size,
            playlistId = playlistId,
            queueTitle = queueTitle,
            nativeEngineActive = curItem != null,
            trackGeneration = maxOf(prevStore.trackGeneration, trackGeneration),
            stateVersion = maxOf(prevStore.stateVersion + 1L, stateVersion),
            lastAction = reason
        )
        PlaybackStateStore.updateState(appCtx, nextUnified, reason)

        if (listeners.isNotEmpty()) {
            val snap = getSnapshotJSObject(appCtx, includeQueue = false)
            snap.put("reason", reason)
            for (l in listeners) {
                try {
                    l.onNativePlaybackUpdated(snap, reason)
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun emitErrorToListeners(payload: JSObject) {
        for (l in listeners) {
            try {
                l.onNativePlaybackError(payload)
            } catch (_: Throwable) {
            }
        }
    }

    private fun ensureMediaServiceForLocalPlayback(appCtx: Context, startNow: Boolean) {
        if (!startNow && !YMSMediaService.isRunning) return
        val state = PlaybackStateStore.getState(appCtx)
        if (!YMSMediaService.isRunning) {
            YMSMediaService.startOrUpdate(appCtx, state, YMSMediaService.ACTION_START_SERVICE)
        }
    }

    private fun updateCachedPlayerMetrics(player: ExoPlayer, resolvedState: String) {
        lastIsPlaying = player.isPlaying
        lastPlaybackState = resolvedState
        lastPositionMs = player.currentPosition.coerceAtLeast(0L)
        val dur = resolveDurationMs(player, getCurrentTrackItem())
        if (dur > 0L) lastDurationMs = dur
    }

    private fun resolvePlaybackStateString(player: ExoPlayer): String {
        return when (player.playbackState) {
            Player.STATE_BUFFERING -> "buffering"
            Player.STATE_READY -> if (player.isPlaying) "playing" else "paused"
            Player.STATE_ENDED -> "stopped"
            else -> if (hasLoadedQueue()) "loading" else "idle"
        }
    }

    private fun resolveDurationMs(player: ExoPlayer, item: NativeTrackItem?): Long {
        val exoDur = player.duration
        if (exoDur != C.TIME_UNSET && exoDur > 0L) return exoDur
        return item?.durationMs?.coerceAtLeast(0L) ?: 0L
    }

    private fun getCurrentTrackItem(): NativeTrackItem? {
        return queueItems.getOrNull(currentIndex)
    }

    private fun schedulePositionHeartbeatIfNeeded() {
        cancelPositionHeartbeat()
        if (!lastIsPlaying || !hasLoadedQueue()) return
        val task = object : Runnable {
            override fun run() {
                pendingPositionSyncRunnable = null
                val player = exoPlayer ?: return
                val ctx = appContextRef ?: return
                if (!player.isPlaying) return
                updateCachedPlayerMetrics(player, resolvePlaybackStateString(player))
                // Only sync store position periodically when running (never spams IPC or notification)
                pushStateToStoreAndListeners(ctx, "native_heartbeat", forceEmit = false)
                pendingPositionSyncRunnable = this
                mainHandler.postDelayed(this, 5000L)
            }
        }
        pendingPositionSyncRunnable = task
        mainHandler.postDelayed(task, 5000L)
    }

    private fun cancelPositionHeartbeat() {
        pendingPositionSyncRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingPositionSyncRunnable = null
    }

    private fun clearSleepTimerInternal() {
        sleepTimerRunnable?.let { mainHandler.removeCallbacks(it) }
        sleepTimerRunnable = null
    }

    private fun toExoRepeatMode(mode: Int): Int = when (mode) {
        1 -> Player.REPEAT_MODE_ALL
        2 -> Player.REPEAT_MODE_ONE
        else -> Player.REPEAT_MODE_OFF
    }

    private fun fromExoRepeatMode(exoMode: Int): Int = when (exoMode) {
        Player.REPEAT_MODE_ALL -> 1
        Player.REPEAT_MODE_ONE -> 2
        else -> 0
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    private fun <T> runOnMainBlocking(block: () -> T): T? {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return block()
        }
        val latch = CountDownLatch(1)
        var result: T? = null
        var err: Throwable? = null
        mainHandler.post {
            try {
                result = block()
            } catch (t: Throwable) {
                err = t
            } finally {
                latch.countDown()
            }
        }
        try {
            latch.await(2500L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        if (err != null) {
            Logger.error(TAG, "Main thread ExoPlayer operation failed", err)
        }
        return result
    }
}
