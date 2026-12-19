package com.yms.music

import android.content.ComponentCallbacks2
import android.content.Context
import android.media.audiofx.Equalizer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.ln

/**
 * Native Local Audio Engine powered by AndroidX Media3 ExoPlayer.
 * - Independent of MainActivity and WebView lifecycles.
 * - Owns a single ExoPlayer instance configured with MUSIC AudioAttributes, automatic
 *   AudioFocus management, ACTION_AUDIO_BECOMING_NOISY handling, and WAKE_MODE_LOCAL.
 * - Synchronizes all track transitions, playback state, duration, position, shuffle, and repeat
 *   modes into PlaybackStateStore (Single Source of Truth).
 */
@OptIn(UnstableApi::class)
object NativeLocalAudioEngine {

    private const val TAG = "YMSNativeAudioEngine"
    private const val ARTWORK_MAX_DIM = 512
    private const val MAX_CONSECUTIVE_TRACK_ERRORS = 6
    private const val POSITION_SYNC_INTERVAL_MS = 1000L

    private val UI_EQ_FREQS_HZ = floatArrayOf(
        60f, 170f, 310f, 600f, 1000f, 3000f, 6000f, 12000f, 14000f, 16000f
    )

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
        fun toMediaItem(artworkBytes: ByteArray? = null): MediaItem {
            val metaBuilder = MediaMetadata.Builder()
                .setTitle(title.ifBlank { fileName.ifBlank { "YMS Music" } })
                .setArtist(artist.ifBlank { "Nghệ sĩ chưa biết" })
                .setAlbumTitle(album.ifBlank { "YMS Music" })
                .setIsPlayable(true)

            if (coverUri.startsWith("http://", ignoreCase = true) || coverUri.startsWith("https://", ignoreCase = true)) {
                try {
                    metaBuilder.setArtworkUri(Uri.parse(coverUri))
                } catch (_: Throwable) {}
            }
            if (artworkBytes != null && artworkBytes.isNotEmpty()) {
                metaBuilder.setArtworkData(artworkBytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
            }

            return MediaItem.Builder()
                .setMediaId(key)
                .setUri(Uri.parse(uri))
                .setTag(this)
                .setMediaMetadata(metaBuilder.build())
                .build()
        }

        fun toJSObject(): JSObject {
            return JSObject().apply {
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
        }

        companion object {
            fun fromJSObject(obj: JSObject?): NativeTrackItem? {
                if (obj == null) return null
                val uri = obj.optString("uri", "").trim()
                if (uri.isBlank()) return null
                val fileName = obj.optString("fileName", "").trim()
                val key = obj.optString("key", "").trim().ifBlank { fileName.ifBlank { uri } }
                val durMs = when {
                    obj.has("durationMs") -> obj.optLong("durationMs", 0L)
                    obj.has("duration") -> (obj.optDouble("duration", 0.0) * 1000.0).toLong()
                    else -> 0L
                }.coerceAtLeast(0L)
                return NativeTrackItem(
                    key = key,
                    uri = uri,
                    title = obj.optString("title", "").ifBlank { fileName.ifBlank { "YMS Music" } },
                    artist = obj.optString("artist", "").ifBlank { "Nghệ sĩ chưa biết" },
                    album = obj.optString("album", "").ifBlank { "YMS Music" },
                    coverUri = obj.optString("coverUri", "").trim(),
                    albumId = obj.optLong("albumId", -1L),
                    sourceType = obj.optString("sourceType", "").trim(),
                    durationMs = durMs,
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
    private val artworkExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "YmsExoArtworkWorker").apply { isDaemon = true }
    }
    private val listeners = CopyOnWriteArraySet<EngineEventListener>()
    private val queueLock = Any()

    @Volatile
    private var appContextRef: Context? = null

    @Volatile
    private var exoPlayer: ExoPlayer? = null

    @Volatile
    private var sessionForwardingPlayer: ForwardingPlayer? = null

    @Volatile
    private var queueItems: List<NativeTrackItem> = emptyList()

    @Volatile
    private var queueSignature: String = ""

    @Volatile
    private var currentQueueIndex: Int = -1

    @Volatile
    private var currentTrackKey: String = ""

    @Volatile
    private var currentPlaylistId: String = ""

    @Volatile
    private var currentQueueTitle: String = ""

    @Volatile
    private var shuffleEnabled: Boolean = false

    @Volatile
    private var repeatModeInt: Int = 0 // 0=off, 1=all, 2=one

    @Volatile
    private var sleepTimerMode: String = "off" // off | eot | <minutes>

    @Volatile
    private var consecutiveErrorCount: Int = 0

    @Volatile
    private var lastErrorTrackKey: String = ""

    @Volatile
    private var lastArtworkTrackKey: String = ""

    @Volatile
    private var lastArtworkBytes: ByteArray? = null

    @Volatile
    private var activeArtworkFuture: Future<*>? = null

    @Volatile
    private var nativeEqEnabled: Boolean = false

    @Volatile
    private var nativeEqGainsDb: FloatArray = FloatArray(10) { 0f }

    @Volatile
    private var androidEqualizer: Equalizer? = null

    @Volatile
    private var boundEqAudioSessionId: Int = C.AUDIO_SESSION_ID_UNSET

    @Volatile
    private var eqHardwareSupported: Boolean = true

    private var sleepTimerRunnable: Runnable? = null

    private val trackGenerationCounter = AtomicLong(0L)

    @Volatile
    private var trackGeneration: Long = 0L

    @Volatile
    private var lastGeneratedTrackKey: String = ""

    @Volatile
    private var lastGeneratedTrackIndex: Int = -1

    private fun ensureTrackGenerationFor(trackKey: String, queueIdx: Int, forceBump: Boolean = false): Long {
        if (forceBump || trackGeneration == 0L || trackKey != lastGeneratedTrackKey || queueIdx != lastGeneratedTrackIndex) {
            trackGeneration = trackGenerationCounter.incrementAndGet()
            lastGeneratedTrackKey = trackKey
            lastGeneratedTrackIndex = queueIdx
        }
        return trackGeneration
    }

    private val positionSyncRunnable = object : Runnable {
        override fun run() {
            val player = exoPlayer ?: return
            if (player.isPlaying) {
                syncStateToStore("native_exo_tick", emitEvent = true)
                mainHandler.postDelayed(this, POSITION_SYNC_INTERVAL_MS)
            }
        }
    }

    private val exoListener = object : Player.Listener {
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            val oldIndex = currentQueueIndex
            val oldKey = currentTrackKey
            val newIndex = exoPlayer?.currentMediaItemIndex ?: -1
            if (sleepTimerMode == "eot" &&
                reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO &&
                oldIndex >= 0 &&
                newIndex != oldIndex
            ) {
                sleepTimerMode = "off"
                exoPlayer?.pause()
                syncTrackIndexFromPlayer()
                syncStateToStore("native_sleep_eot", emitEvent = true)
                return
            }

            syncTrackIndexFromPlayer()
            val item = getCurrentTrackItem()
            val isSameTrackMetadataUpdate = reason == Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED &&
                oldIndex >= 0 &&
                oldIndex == newIndex &&
                (item == null || item.key == oldKey)
            if (item != null && !isSameTrackMetadataUpdate) {
                ensureTrackGenerationFor(item.key, currentQueueIndex)
                hydrateArtworkForTrack(item)
            }
            PlaybackStateStore.recordDiag(
                phase = "native_engine",
                event = "exo_media_item_transition",
                detail = "reason=$reason oldIdx=$oldIndex newIdx=$currentQueueIndex",
                trackId = item?.key ?: currentTrackKey,
                trackGeneration = trackGeneration,
                queueIndex = currentQueueIndex
            )
            syncStateToStore("native_exo_transition", emitEvent = true)
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (isPlaying) {
                consecutiveErrorCount = 0
                lastErrorTrackKey = ""
                startPositionSyncTicker()
            } else {
                stopPositionSyncTicker()
            }
            syncStateToStore(if (isPlaying) "native_exo_playing" else "native_exo_paused", emitEvent = true)
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            val player = exoPlayer ?: return
            if (playbackState == Player.STATE_READY) {
                consecutiveErrorCount = 0
                lastErrorTrackKey = ""
                syncStateToStore("native_exo_ready", emitEvent = true)
            } else if (playbackState == Player.STATE_BUFFERING) {
                syncStateToStore("native_exo_buffering", emitEvent = true)
            } else if (playbackState == Player.STATE_ENDED) {
                stopPositionSyncTicker()
                if (sleepTimerMode == "eot") {
                    sleepTimerMode = "off"
                }
                player.playWhenReady = false
                syncStateToStore("native_exo_ended", emitEvent = true)
            }
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int
        ) {
            if (reason == Player.DISCONTINUITY_REASON_SEEK ||
                reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT
            ) {
                syncTrackIndexFromPlayer()
                syncStateToStore("native_exo_seek", emitEvent = true)
            }
        }

        override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) {
            shuffleEnabled = shuffleModeEnabled
            appContextRef?.let { MediaSessionManager.refreshCustomLayout(it) }
            syncStateToStore("native_exo_shuffle", emitEvent = true)
        }

        override fun onRepeatModeChanged(repeatMode: Int) {
            repeatModeInt = fromPlayerRepeatMode(repeatMode)
            appContextRef?.let { MediaSessionManager.refreshCustomLayout(it) }
            syncStateToStore("native_exo_repeat", emitEvent = true)
        }

        override fun onAudioSessionIdChanged(audioSessionId: Int) {
            attachOrUpdateAndroidEqualizer(audioSessionId)
        }

        override fun onPlayerError(error: PlaybackException) {
            handlePlayerError(error)
        }
    }

    fun addEventListener(listener: EngineEventListener) {
        listeners.add(listener)
    }

    fun removeEventListener(listener: EngineEventListener) {
        listeners.remove(listener)
    }

    fun isPlayerCreated(): Boolean = exoPlayer != null

    fun hasLoadedQueue(): Boolean = exoPlayer != null && queueItems.isNotEmpty() && currentQueueIndex in queueItems.indices

    fun isEqHardwareSupported(): Boolean = eqHardwareSupported

    fun isPlaying(): Boolean {
        val p = exoPlayer ?: return false
        return try {
            p.isPlaying || (p.playWhenReady && p.playbackState != Player.STATE_IDLE && p.playbackState != Player.STATE_ENDED)
        } catch (_: Throwable) {
            false
        }
    }

    fun getCurrentTrackItem(): NativeTrackItem? {
        val list = queueItems
        val idx = currentQueueIndex
        return if (idx in list.indices) list[idx] else null
    }

    fun getQueueSignature(): String = queueSignature

    fun getOrCreateSessionPlayer(context: Context): Player {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val player = getOrCreateExoPlayerOnMain(appCtx)
        return sessionForwardingPlayer ?: createForwardingPlayer(player).also {
            sessionForwardingPlayer = it
        }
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
        val appCtx = context.applicationContext
        appContextRef = appCtx
        if (items.isEmpty()) return false
        val safeIdx = startIndex.coerceIn(0, items.lastIndex)
        val safePosMs = startPositionMs.coerceAtLeast(0L)

        var resultOk = false
        runOnMainBlocking {
            val player = getOrCreateExoPlayerOnMain(appCtx)
            consecutiveErrorCount = 0
            lastErrorTrackKey = ""

            val sameActiveQueue = signature.isNotBlank() &&
                signature == queueSignature &&
                items.size == queueItems.size &&
                player.mediaItemCount == items.size &&
                currentQueueIndex == safeIdx &&
                currentTrackKey == items[safeIdx].key

            synchronized(queueLock) {
                queueItems = items.toList()
                queueSignature = signature
                currentQueueIndex = safeIdx
                currentTrackKey = items[safeIdx].key
                currentPlaylistId = playlistId
                currentQueueTitle = queueTitle
            }
            if (!sameActiveQueue || player.playbackState == Player.STATE_IDLE) {
                ensureTrackGenerationFor(items[safeIdx].key, safeIdx, forceBump = !sameActiveQueue)
            }

            shuffleEnabled = shuffle
            repeatModeInt = repeatMode.coerceIn(0, 2)

            if (eqEnabled != null) nativeEqEnabled = eqEnabled
            if (eqGainsDb != null && eqGainsDb.size == 10) {
                nativeEqGainsDb = eqGainsDb.copyOf()
            }
            applyEqualizerSettingsSafe()

            player.shuffleModeEnabled = shuffleEnabled
            player.repeatMode = toPlayerRepeatMode(repeatModeInt)
            if (sameActiveQueue && player.playbackState != Player.STATE_IDLE) {
                if (abs(player.currentPosition - safePosMs) > 1500L) {
                    player.seekTo(safePosMs)
                }
                player.playWhenReady = playWhenReady
            } else {
                val mediaItems = items.map { track ->
                    val cachedArt = if (track.key == lastArtworkTrackKey) lastArtworkBytes else null
                    track.toMediaItem(cachedArt)
                }
                player.setMediaItems(mediaItems, safeIdx, safePosMs)
                player.prepare()
                player.playWhenReady = playWhenReady
            }

            MediaSessionManager.syncPlayerForSource(appCtx, "local")
            hydrateArtworkForTrack(items[safeIdx])

            val updatedState = buildUnifiedStateFromPlayer("native_load_queue")
            PlaybackStateStore.updateState(appCtx, updatedState, "native_load_queue")
            MediaSessionManager.refreshCustomLayout(appCtx)
            YMSMediaService.startOrUpdate(
                appCtx,
                updatedState,
                if (playWhenReady) YMSMediaService.ACTION_START_SERVICE else YMSMediaService.ACTION_UPDATE_MEDIA
            )
            emitStateToListeners("native_load_queue")
            resultOk = true
        }
        return resultOk
    }

    fun playIndex(
        context: Context,
        index: Int,
        startPositionMs: Long = 0L,
        playWhenReady: Boolean = true
    ): Boolean {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val list = queueItems
        if (list.isEmpty() || index !in list.indices) return false

        var resultOk = false
        runOnMainBlocking {
            val player = exoPlayer ?: return@runOnMainBlocking
            if (player.mediaItemCount != list.size) {
                val mediaItems = list.map { it.toMediaItem(if (it.key == lastArtworkTrackKey) lastArtworkBytes else null) }
                player.setMediaItems(mediaItems, index, startPositionMs.coerceAtLeast(0L))
                player.prepare()
            } else {
                player.seekTo(index, startPositionMs.coerceAtLeast(0L))
                if (player.playbackState == Player.STATE_IDLE) {
                    player.prepare()
                }
            }
            consecutiveErrorCount = 0
            lastErrorTrackKey = ""
            currentQueueIndex = index
            currentTrackKey = list[index].key
            ensureTrackGenerationFor(list[index].key, index, forceBump = true)
            player.playWhenReady = playWhenReady

            MediaSessionManager.syncPlayerForSource(appCtx, "local")
            hydrateArtworkForTrack(list[index])
            val updatedState = buildUnifiedStateFromPlayer("native_play_index")
            PlaybackStateStore.updateState(appCtx, updatedState, "native_play_index")
            YMSMediaService.startOrUpdate(
                appCtx,
                updatedState,
                if (playWhenReady || YMSMediaService.isRunning) YMSMediaService.ACTION_START_SERVICE else YMSMediaService.ACTION_UPDATE_MEDIA
            )
            emitStateToListeners("native_play_index")
            resultOk = true
        }
        return resultOk
    }

    fun updateQueue(
        context: Context,
        items: List<NativeTrackItem>,
        currentIndex: Int,
        signature: String
    ) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMainBlocking {
            val player = exoPlayer ?: return@runOnMainBlocking
            if (items.isEmpty()) {
                synchronized(queueLock) {
                    queueItems = emptyList()
                    queueSignature = ""
                    currentQueueIndex = -1
                    currentTrackKey = ""
                }
                ensureTrackGenerationFor("", -1, forceBump = true)
                player.clearMediaItems()
                syncStateToStore("native_queue_cleared", emitEvent = true)
                return@runOnMainBlocking
            }

            val safeIdx = currentIndex.coerceIn(0, items.lastIndex)
            val newTargetKey = items[safeIdx].key
            val currentItemSame = (newTargetKey == currentTrackKey && player.currentMediaItem?.mediaId == newTargetKey)

            synchronized(queueLock) {
                queueItems = items.toList()
                queueSignature = signature
                currentQueueIndex = safeIdx
                currentTrackKey = newTargetKey
            }
            if (!currentItemSame) {
                ensureTrackGenerationFor(newTargetKey, safeIdx, forceBump = true)
            } else {
                lastGeneratedTrackKey = newTargetKey
                lastGeneratedTrackIndex = safeIdx
            }

            if (currentItemSame && player.mediaItemCount > 0) {
                val curPlayerIdx = player.currentMediaItemIndex.coerceIn(0, player.mediaItemCount - 1)
                val beforeItems = items.subList(0, safeIdx).map { it.toMediaItem() }
                val afterItems = if (safeIdx + 1 < items.size) {
                    items.subList(safeIdx + 1, items.size).map { it.toMediaItem() }
                } else {
                    emptyList()
                }
                try {
                    if (curPlayerIdx > 0) {
                        player.removeMediaItems(0, curPlayerIdx)
                    }
                    if (player.mediaItemCount > 1) {
                        player.removeMediaItems(1, player.mediaItemCount)
                    }
                    if (beforeItems.isNotEmpty()) {
                        player.addMediaItems(0, beforeItems)
                    }
                    if (afterItems.isNotEmpty()) {
                        player.addMediaItems(afterItems)
                    }
                } catch (_: Throwable) {
                    val keepPos = player.currentPosition.coerceAtLeast(0L)
                    val keepPlay = player.playWhenReady
                    player.setMediaItems(items.map { it.toMediaItem() }, safeIdx, keepPos)
                    player.prepare()
                    player.playWhenReady = keepPlay
                }
            } else {
                val keepPlay = player.playWhenReady
                player.setMediaItems(items.map { it.toMediaItem() }, safeIdx, 0L)
                player.prepare()
                player.playWhenReady = keepPlay
                hydrateArtworkForTrack(items[safeIdx])
            }
            syncStateToStore("native_queue_updated", emitEvent = true)
        }
    }

    fun play(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (queueItems.isEmpty()) return@runOnMain
            if (player.playbackState == Player.STATE_IDLE) {
                player.prepare()
            } else if (player.playbackState == Player.STATE_ENDED) {
                player.seekTo(currentQueueIndex.coerceIn(0, queueItems.lastIndex), 0L)
            }
            MediaSessionManager.syncPlayerForSource(appCtx, "local")
            player.play()
            val updatedState = buildUnifiedStateFromPlayer("native_play")
            PlaybackStateStore.updateState(appCtx, updatedState, "native_play")
            YMSMediaService.startOrUpdate(appCtx, updatedState, YMSMediaService.ACTION_START_SERVICE)
            emitStateToListeners("native_play")
        }
    }

    fun pause(context: Context, reason: String = "native_pause") {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            player.pause()
            syncStateToStore(reason, emitEvent = true)
        }
    }

    fun togglePlayPause(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (player.isPlaying || player.playWhenReady) {
                pause(appCtx, "native_toggle_pause")
            } else {
                play(appCtx)
            }
        }
    }

    fun seekToMs(context: Context, positionMs: Long) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            val dur = player.duration.takeIf { it > 0L && it != C.TIME_UNSET } ?: 0L
            val clamped = if (dur > 0L) positionMs.coerceIn(0L, dur) else positionMs.coerceAtLeast(0L)
            player.seekTo(clamped)
            syncStateToStore("native_seek", emitEvent = true)
        }
    }

    fun skipToNext(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (player.mediaItemCount == 0) return@runOnMain
            MediaSessionManager.syncPlayerForSource(appCtx, "local")
            if (player.hasNextMediaItem()) {
                player.seekToNextMediaItem()
            } else if (queueItems.isNotEmpty()) {
                player.seekTo(0, 0L)
            }
            if (player.playbackState == Player.STATE_IDLE || player.playbackState == Player.STATE_ENDED) {
                player.prepare()
            }
            player.play()
            syncTrackIndexFromPlayer()
            getCurrentTrackItem()?.let {
                ensureTrackGenerationFor(it.key, currentQueueIndex)
                hydrateArtworkForTrack(it)
            }
            val updatedState = buildUnifiedStateFromPlayer("native_next")
            PlaybackStateStore.updateState(appCtx, updatedState, "native_next")
            YMSMediaService.startOrUpdate(appCtx, updatedState, YMSMediaService.ACTION_START_SERVICE)
            emitStateToListeners("native_next")
        }
    }

    fun skipToPrevious(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            val player = exoPlayer ?: return@runOnMain
            if (player.mediaItemCount == 0) return@runOnMain
            MediaSessionManager.syncPlayerForSource(appCtx, "local")
            if (player.currentPosition > 4000L) {
                player.seekTo(0L)
            } else if (player.hasPreviousMediaItem()) {
                player.seekToPreviousMediaItem()
            } else if (queueItems.isNotEmpty()) {
                player.seekTo(queueItems.lastIndex, 0L)
            }
            if (player.playbackState == Player.STATE_IDLE || player.playbackState == Player.STATE_ENDED) {
                player.prepare()
            }
            player.play()
            syncTrackIndexFromPlayer()
            getCurrentTrackItem()?.let {
                ensureTrackGenerationFor(it.key, currentQueueIndex)
                hydrateArtworkForTrack(it)
            }
            val updatedState = buildUnifiedStateFromPlayer("native_prev")
            PlaybackStateStore.updateState(appCtx, updatedState, "native_prev")
            YMSMediaService.startOrUpdate(appCtx, updatedState, YMSMediaService.ACTION_START_SERVICE)
            emitStateToListeners("native_prev")
        }
    }

    fun stopPlayback(context: Context, reason: String = "native_stop") {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            stopPositionSyncTicker()
            cancelSleepTimerInternal()
            exoPlayer?.pause()
            PlaybackStateStore.handleUserStop(appCtx, reason)
            emitStateToListeners(reason)
        }
    }

    fun pauseForExternalSourceSwitch(context: Context, targetSource: String) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMainBlocking {
            stopPositionSyncTicker()
            exoPlayer?.pause()
            val cur = PlaybackStateStore.getState(appCtx)
            val normalizedSrc = if (targetSource.trim().lowercase() == "youtube") "youtube" else "local"
            val updated = cur.copy(
                source = normalizedSrc,
                isPlaying = false,
                playbackState = if (cur.hasTrack) "paused" else "idle",
                nativeEngineActive = false,
                lastAction = "switch_source:$normalizedSrc"
            )
            PlaybackStateStore.updateState(appCtx, updated, "switch_source:$normalizedSrc")
            MediaSessionManager.syncPlayerForSource(appCtx, targetSource)
        }
    }

    fun setPlaybackModes(context: Context, shuffle: Boolean, repeatMode: Int) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMainBlocking {
            shuffleEnabled = shuffle
            repeatModeInt = repeatMode.coerceIn(0, 2)
            exoPlayer?.let { player ->
                player.shuffleModeEnabled = shuffleEnabled
                player.repeatMode = toPlayerRepeatMode(repeatModeInt)
            }
            MediaSessionManager.refreshCustomLayout(appCtx)
            syncStateToStore("native_modes_updated", emitEvent = true)
        }
    }

    fun syncEqualizer(enabled: Boolean, gainsDb: FloatArray?) {
        runOnMain {
            nativeEqEnabled = enabled
            if (gainsDb != null && gainsDb.size == 10) {
                nativeEqGainsDb = gainsDb.copyOf()
            }
            applyEqualizerSettingsSafe()
        }
    }

    fun setSleepTimer(context: Context, mode: String) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val clean = mode.trim().lowercase().ifBlank { "off" }
        runOnMain {
            cancelSleepTimerInternal()
            sleepTimerMode = clean
            if (clean != "off" && clean != "eot") {
                val minutes = clean.toLongOrNull() ?: 0L
                if (minutes > 0L) {
                    val task = Runnable {
                        sleepTimerRunnable = null
                        sleepTimerMode = "off"
                        exoPlayer?.pause()
                        syncStateToStore("native_sleep_timer", emitEvent = true)
                    }
                    sleepTimerRunnable = task
                    mainHandler.postDelayed(task, minutes * 60_000L)
                } else {
                    sleepTimerMode = "off"
                }
            }
        }
    }

    fun getSnapshotJSObject(context: Context? = null, includeQueue: Boolean = false): JSObject {
        val ctx = context?.applicationContext ?: appContextRef
        return readOnMainBlocking(
            fallback = { buildSnapshotJSObjectInternal(ctx, includeQueue, safeFallback = true) },
            block = { buildSnapshotJSObjectInternal(ctx, includeQueue, safeFallback = false) }
        )
    }

    private fun buildSnapshotJSObjectInternal(ctx: Context?, includeQueue: Boolean, safeFallback: Boolean): JSObject {
        val stored = PlaybackStateStore.getState(ctx)
        val player = exoPlayer
        val liveExoReady = !safeFallback && player != null && hasLoadedQueue()
        if (liveExoReady) {
            try { syncTrackIndexFromPlayer() } catch (_: Throwable) {}
        }
        val item = getCurrentTrackItem()
        val liveExoPlaying = liveExoReady && isPlaying()
        val activeLocal = liveExoReady && (stored.source == "local" || liveExoPlaying)
        val resolvedSource = if (activeLocal) "local" else stored.source
        val durMs = if (activeLocal && player != null) {
            val d = player.duration
            if (d > 0L && d != C.TIME_UNSET) d else (item?.durationMs ?: stored.durationMs)
        } else {
            stored.durationMs
        }.coerceAtLeast(0L)
        val posMs = if (activeLocal && player != null) {
            val rawPos = player.currentPosition.coerceAtLeast(0L)
            if (durMs > 0L) rawPos.coerceAtMost(durMs) else rawPos
        } else {
            stored.computeCurrentPositionMs()
        }
        val playingNow = if (activeLocal) liveExoPlaying else stored.isPlaying
        val resolvedState = when {
            !stored.hasTrack && item == null -> "idle"
            playingNow -> "playing"
            !safeFallback && player != null && activeLocal && player.playbackState == Player.STATE_BUFFERING -> "buffering"
            else -> "paused"
        }
        val resolvedGen = maxOf(trackGeneration, stored.trackGeneration)
        val resolvedTrackId = if (activeLocal) {
            player?.currentMediaItem?.mediaId?.takeIf { it.isNotBlank() } ?: item?.key ?: stored.trackId
        } else {
            item?.key ?: stored.trackId
        }
        val nowMs = System.currentTimeMillis()
        val resolvedHasTrack = if (activeLocal) {
            item != null || resolvedTrackId.isNotBlank()
        } else {
            stored.hasTrack || resolvedTrackId.isNotBlank()
        }

        return stored.toJSObject().apply {
            put("available", true)
            put("source", resolvedSource)
            put("stateSource", if (activeLocal) "exo_live" else "store")
            put("nativeEngineActive", hasLoadedQueue() && resolvedSource == "local")
            put("nativeAudioAvailable", true)
            put("exoCreated", exoPlayer != null)
            put("hasTrack", resolvedHasTrack)
            put("trackId", resolvedTrackId)
            put("trackGeneration", resolvedGen)
            put("queueIndex", currentQueueIndex)
            put("queueSize", queueItems.size)
            put("queueSignature", queueSignature)
            put("trackUri", item?.uri ?: stored.trackUri)
            put("title", item?.title?.takeIf { it.isNotBlank() } ?: stored.title)
            put("artist", item?.artist?.takeIf { it.isNotBlank() } ?: stored.artist)
            put("album", item?.album?.takeIf { it.isNotBlank() } ?: stored.album)
            put("shuffleEnabled", shuffleEnabled)
            put("repeatMode", repeatModeInt)
            put("sleepTimerMode", sleepTimerMode)
            put("eqHardwareSupported", eqHardwareSupported)
            put("playbackState", resolvedState)
            put("isPlaying", playingNow)
            put("positionMs", posMs)
            put("position", posMs / 1000.0)
            put("currentTime", posMs / 1000.0)
            put("durationMs", durMs)
            put("duration", durMs / 1000.0)
            put("updatedAt", nowMs)
            put("timestamp", nowMs)
            put("playbackSessionId", optString("nativeSessionId", ""))
            if (includeQueue) {
                val qArr = JSArray()
                val snapshotList = queueItems
                val cap = minOf(snapshotList.size, 800)
                for (i in 0 until cap) {
                    qArr.put(snapshotList[i].key)
                }
                put("queueTrackIds", qArr)
            }
        }
    }

    fun trimMemoryCaches(level: Int) {
        val critical = level in ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW..ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND
        if (critical && !isPlaying()) {
            lastArtworkTrackKey = ""
            lastArtworkBytes = null
        }
    }

    fun release() {
        runOnMain {
            stopPositionSyncTicker()
            cancelSleepTimerInternal()
            activeArtworkFuture?.cancel(true)
            activeArtworkFuture = null
            lastArtworkTrackKey = ""
            lastArtworkBytes = null
            releaseAndroidEqualizer()
            try {
                exoPlayer?.removeListener(exoListener)
                exoPlayer?.release()
            } catch (t: Throwable) {
                Logger.warn(TAG, "ExoPlayer release warning: ${t.message}")
            } finally {
                exoPlayer = null
                sessionForwardingPlayer = null
            }
            synchronized(queueLock) {
                queueItems = emptyList()
                queueSignature = ""
                currentQueueIndex = -1
                currentTrackKey = ""
                currentPlaylistId = ""
                currentQueueTitle = ""
            }
        }
    }

    private fun getOrCreateExoPlayerOnMain(appCtx: Context): ExoPlayer {
        exoPlayer?.let { return it }
        val attrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        val created = ExoPlayer.Builder(appCtx)
            .setAudioAttributes(attrs, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .setMaxSeekToPreviousPositionMs(4000L)
            .build()
            .apply {
                addListener(exoListener)
            }
        exoPlayer = created
        sessionForwardingPlayer = createForwardingPlayer(created)
        attachOrUpdateAndroidEqualizer(created.audioSessionId)
        return created
    }

    private fun createForwardingPlayer(player: ExoPlayer): ForwardingPlayer {
        return object : ForwardingPlayer(player) {
            override fun getAvailableCommands(): Player.Commands {
                val base = super.getAvailableCommands().buildUpon()
                if (queueItems.size > 1) {
                    base.add(Player.COMMAND_SEEK_TO_NEXT)
                    base.add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                    base.add(Player.COMMAND_SEEK_TO_PREVIOUS)
                    base.add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                }
                base.add(Player.COMMAND_SET_SHUFFLE_MODE)
                base.add(Player.COMMAND_SET_REPEAT_MODE)
                return base.build()
            }

            override fun isCommandAvailable(command: Int): Boolean {
                if (queueItems.size > 1 && (
                        command == Player.COMMAND_SEEK_TO_NEXT ||
                        command == Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM ||
                        command == Player.COMMAND_SEEK_TO_PREVIOUS ||
                        command == Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM
                    )
                ) {
                    return true
                }
                if (command == Player.COMMAND_SET_SHUFFLE_MODE || command == Player.COMMAND_SET_REPEAT_MODE) {
                    return true
                }
                return super.isCommandAvailable(command)
            }

            override fun play() {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.play(ctx)
                } else {
                    super.play()
                }
            }

            override fun pause() {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.pause(ctx, "media_session_pause")
                } else {
                    super.pause()
                }
            }

            override fun setPlayWhenReady(playWhenReady: Boolean) {
                val ctx = appContextRef
                if (ctx != null) {
                    if (playWhenReady) {
                        this@NativeLocalAudioEngine.play(ctx)
                    } else {
                        this@NativeLocalAudioEngine.pause(ctx, "media_session_play_when_ready")
                    }
                } else {
                    super.setPlayWhenReady(playWhenReady)
                }
            }

            override fun seekTo(positionMs: Long) {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.seekToMs(ctx, positionMs)
                } else {
                    super.seekTo(positionMs)
                }
            }

            override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
                val ctx = appContextRef
                if (ctx != null && mediaItemIndex in queueItems.indices) {
                    if (mediaItemIndex == currentQueueIndex) {
                        this@NativeLocalAudioEngine.seekToMs(ctx, positionMs)
                    } else {
                        this@NativeLocalAudioEngine.playIndex(ctx, mediaItemIndex, positionMs, player.playWhenReady)
                    }
                } else {
                    super.seekTo(mediaItemIndex, positionMs)
                }
            }

            override fun seekToNext() {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.skipToNext(ctx)
                } else {
                    super.seekToNext()
                }
            }

            override fun seekToNextMediaItem() {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.skipToNext(ctx)
                } else {
                    super.seekToNextMediaItem()
                }
            }

            override fun seekToPrevious() {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.skipToPrevious(ctx)
                } else {
                    super.seekToPrevious()
                }
            }

            override fun seekToPreviousMediaItem() {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.skipToPrevious(ctx)
                } else {
                    super.seekToPreviousMediaItem()
                }
            }

            override fun setShuffleModeEnabled(shuffleModeEnabled: Boolean) {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.setPlaybackModes(ctx, shuffleModeEnabled, repeatModeInt)
                } else {
                    super.setShuffleModeEnabled(shuffleModeEnabled)
                }
            }

            override fun setRepeatMode(repeatMode: Int) {
                val ctx = appContextRef
                if (ctx != null) {
                    this@NativeLocalAudioEngine.setPlaybackModes(ctx, shuffleEnabled, fromPlayerRepeatMode(repeatMode))
                } else {
                    super.setRepeatMode(repeatMode)
                }
            }

            override fun stop() {
                val ctx = appContextRef
                if (ctx != null) {
                    stopPlayback(ctx, "media_session_stop")
                    mainHandler.post {
                        MediaControllerManager.disconnect()
                        YMSMediaService.stop(ctx)
                    }
                } else {
                    player.pause()
                }
            }
        }
    }

    private fun syncTrackIndexFromPlayer() {
        val player = exoPlayer ?: return
        val list = queueItems
        if (list.isEmpty()) return
        val mediaId = player.currentMediaItem?.mediaId
        val byIndex = player.currentMediaItemIndex
        val resolvedIdx = when {
            mediaId != null && byIndex in list.indices && list[byIndex].key == mediaId -> byIndex
            mediaId != null -> list.indexOfFirst { it.key == mediaId }.takeIf { it >= 0 } ?: byIndex
            else -> byIndex
        }
        if (resolvedIdx in list.indices) {
            currentQueueIndex = resolvedIdx
            currentTrackKey = list[resolvedIdx].key
        }
    }

    private fun buildUnifiedStateFromPlayer(reason: String): PlaybackStateStore.UnifiedPlaybackState {
        val ctx = appContextRef
        val prev = PlaybackStateStore.getState(ctx)
        val item = getCurrentTrackItem()
        val player = exoPlayer

        if (item == null || player == null) {
            return prev.copy(
                isPlaying = false,
                lastAction = reason,
                nativeEngineActive = false,
                shuffleEnabled = shuffleEnabled,
                repeatMode = repeatModeInt,
                queueIndex = -1,
                queueSize = queueItems.size,
                updatedAt = System.currentTimeMillis(),
                updatedElapsedMs = SystemClock.elapsedRealtime()
            )
        }

        val playerDur = player.duration.takeIf { it > 0L && it != C.TIME_UNSET } ?: item.durationMs
        val durMs = maxOf(0L, playerDur)
        val posMs = player.currentPosition.coerceAtLeast(0L).let {
            if (durMs > 0L) it.coerceAtMost(durMs) else it
        }
        val playingNow = isPlaying()
        val trackChanged = prev.trackId.isNotBlank() && prev.trackId != item.key
        val resolvedArt = item.coverUri.ifBlank { item.uri }
        val speed = try { player.playbackParameters.speed.coerceIn(0.25f, 3.0f) } catch (_: Throwable) { 1.0f }
        val curPlaybackState = when {
            playingNow -> "playing"
            player.playbackState == Player.STATE_BUFFERING -> "buffering"
            else -> "paused"
        }

        return prev.copy(
            trackId = item.key,
            trackUri = item.uri,
            title = item.title.ifBlank { prev.title },
            artist = item.artist.ifBlank { prev.artist },
            album = item.album.ifBlank { prev.album },
            artworkUrl = if (resolvedArt.isNotBlank()) resolvedArt else prev.artworkUrl,
            source = "local",
            isPlaying = playingNow,
            playbackState = curPlaybackState,
            positionMs = posMs,
            durationMs = durMs,
            hasTrack = true,
            lyricStatus = if (trackChanged) "loading" else prev.lyricStatus,
            lyricCurrent = if (trackChanged) "" else prev.lyricCurrent,
            lyricNext = if (trackChanged) "" else prev.lyricNext,
            playbackRate = speed,
            shuffleEnabled = shuffleEnabled,
            repeatMode = repeatModeInt,
            queueIndex = currentQueueIndex,
            queueSize = queueItems.size,
            playlistId = currentPlaylistId.ifBlank { prev.playlistId },
            queueTitle = currentQueueTitle.ifBlank { prev.queueTitle },
            nativeEngineActive = true,
            trackGeneration = maxOf(trackGeneration, prev.trackGeneration),
            lastAction = reason,
            updatedAt = System.currentTimeMillis(),
            updatedElapsedMs = SystemClock.elapsedRealtime()
        )
    }

    private fun syncStateToStore(reason: String, emitEvent: Boolean) {
        val ctx = appContextRef ?: return
        val prev = PlaybackStateStore.getState(ctx)
        if (prev.source != "local" && exoPlayer?.isPlaying != true) {
            return
        }
        val next = buildUnifiedStateFromPlayer(reason)
        PlaybackStateStore.updateState(ctx, next, reason)
        if (emitEvent) {
            emitStateToListeners(reason)
        }
    }

    private fun emitStateToListeners(reason: String) {
        if (listeners.isEmpty()) return
        val snap = getSnapshotJSObject(appContextRef)
        for (l in listeners) {
            try {
                l.onNativePlaybackUpdated(snap, reason)
            } catch (t: Throwable) {
                Logger.warn(TAG, "Listener emit warning ($reason): ${t.message}")
            }
        }
    }

    private fun handlePlayerError(error: PlaybackException) {
        val ctx = appContextRef ?: return
        val player = exoPlayer ?: return
        val failedItem = getCurrentTrackItem()
        val failedKey = failedItem?.key ?: ""

        Logger.warn(TAG, "ExoPlayer playback error on '$failedKey': ${error.errorCodeName} (${error.message})")

        if (failedKey.isNotBlank() && failedKey != lastErrorTrackKey) {
            lastErrorTrackKey = failedKey
            consecutiveErrorCount += 1
        } else if (failedKey.isBlank()) {
            consecutiveErrorCount += 1
        }

        val payload = JSObject().apply {
            put("trackId", failedKey)
            put("uri", failedItem?.uri ?: "")
            put("errorCode", error.errorCode)
            put("errorCodeName", error.errorCodeName)
            put("message", error.message ?: "Cannot decode or open local audio file")
            put("consecutiveErrors", consecutiveErrorCount)
        }
        for (l in listeners) {
            try {
                l.onNativePlaybackError(payload)
            } catch (_: Throwable) {}
        }

        val maxRetry = minOf(queueItems.size, MAX_CONSECUTIVE_TRACK_ERRORS)
        if (queueItems.size > 1 && consecutiveErrorCount < maxRetry && player.hasNextMediaItem()) {
            player.seekToNextMediaItem()
            player.prepare()
            player.play()
            syncTrackIndexFromPlayer()
            getCurrentTrackItem()?.let {
                ensureTrackGenerationFor(it.key, currentQueueIndex)
                hydrateArtworkForTrack(it)
            }
            syncStateToStore("native_exo_error_skip", emitEvent = true)
        } else {
            player.pause()
            syncStateToStore("native_exo_error_stopped", emitEvent = true)
        }
    }

    private fun hydrateArtworkForTrack(item: NativeTrackItem) {
        val ctx = appContextRef ?: return
        if (item.key == lastArtworkTrackKey) {
            if (lastArtworkBytes != null && lastArtworkBytes!!.isNotEmpty()) {
                applyArtworkBytesToCurrentMediaItem(item.key, lastArtworkBytes!!)
            } else {
                clearArtworkBytesOnCurrentMediaItem(item.key)
            }
            return
        }
        activeArtworkFuture?.cancel(false)
        activeArtworkFuture = artworkExecutor.submit {
            val res = YmsArtworkExtractor.extractCoverResult(
                ctx = ctx,
                trackUriStr = item.uri,
                coverUriStr = item.coverUri,
                albumId = item.albumId,
                sourceType = item.sourceType,
                maxDim = ARTWORK_MAX_DIM
            )
            val bytes = res?.jpegBytes?.takeIf { it.isNotEmpty() }
            mainHandler.post {
                lastArtworkTrackKey = item.key
                lastArtworkBytes = bytes
                if (bytes != null) {
                    applyArtworkBytesToCurrentMediaItem(item.key, bytes)
                } else {
                    clearArtworkBytesOnCurrentMediaItem(item.key)
                }
            }
        }
    }

    private fun applyArtworkBytesToCurrentMediaItem(trackKey: String, bytes: ByteArray) {
        val player = exoPlayer ?: return
        val idx = player.currentMediaItemIndex
        if (idx !in 0 until player.mediaItemCount) return
        val currentItem = player.getMediaItemAt(idx)
        if (currentItem.mediaId != trackKey) return
        val existingBytes = currentItem.mediaMetadata.artworkData
        if (existingBytes != null && existingBytes.contentEquals(bytes)) return
        val nextMeta = currentItem.mediaMetadata.buildUpon()
            .setArtworkData(bytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
            .build()
        val updated = currentItem.buildUpon()
            .setMediaMetadata(nextMeta)
            .build()
        try {
            player.replaceMediaItem(idx, updated)
        } catch (t: Throwable) {
            Logger.warn(TAG, "replaceMediaItem artwork update warning: ${t.message}")
        }
    }

    private fun clearArtworkBytesOnCurrentMediaItem(trackKey: String) {
        val player = exoPlayer ?: return
        val idx = player.currentMediaItemIndex
        if (idx !in 0 until player.mediaItemCount) return
        val currentItem = player.getMediaItemAt(idx)
        if (currentItem.mediaId != trackKey) return
        val existingBytes = currentItem.mediaMetadata.artworkData
        if (existingBytes == null || existingBytes.isEmpty()) return
        val nextMeta = currentItem.mediaMetadata.buildUpon()
            .setArtworkData(null, null)
            .build()
        val updated = currentItem.buildUpon()
            .setMediaMetadata(nextMeta)
            .build()
        try {
            player.replaceMediaItem(idx, updated)
        } catch (t: Throwable) {
            Logger.warn(TAG, "replaceMediaItem clear artwork warning: ${t.message}")
        }
    }

    private fun attachOrUpdateAndroidEqualizer(audioSessionId: Int) {
        if (audioSessionId == C.AUDIO_SESSION_ID_UNSET || audioSessionId == 0) return
        if (boundEqAudioSessionId == audioSessionId && androidEqualizer != null) {
            applyEqualizerSettingsSafe()
            return
        }
        releaseAndroidEqualizer()
        try {
            val eq = Equalizer(0, audioSessionId)
            androidEqualizer = eq
            boundEqAudioSessionId = audioSessionId
            eqHardwareSupported = true
            applyEqualizerSettingsSafe()
        } catch (t: Throwable) {
            eqHardwareSupported = false
            Logger.warn(TAG, "Android hardware Equalizer unavailable for session $audioSessionId: ${t.message}")
            releaseAndroidEqualizer()
        }
    }

    private fun applyEqualizerSettingsSafe() {
        val eq = androidEqualizer ?: return
        try {
            eq.setEnabled(nativeEqEnabled)
            val numBands = eq.numberOfBands.toInt().coerceAtLeast(0)
            if (numBands == 0) return
            val range = eq.bandLevelRange
            val minMb = range[0].toInt()
            val maxMb = range[1].toInt()

            for (band in 0 until numBands) {
                val centerHz = (eq.getCenterFreq(band.toShort()) / 1000f).coerceAtLeast(20f)
                val targetDb = if (nativeEqEnabled) interpolateEqGainDb(centerHz, nativeEqGainsDb) else 0f
                val targetMb = (targetDb * 100f).toInt().coerceIn(minMb, maxMb).toShort()
                eq.setBandLevel(band.toShort(), targetMb)
            }
        } catch (t: Throwable) {
            Logger.warn(TAG, "applyEqualizerSettingsSafe warning: ${t.message}")
        }
    }

    private fun interpolateEqGainDb(freqHz: Float, gains: FloatArray): Float {
        if (gains.size != UI_EQ_FREQS_HZ.size) return 0f
        if (freqHz <= UI_EQ_FREQS_HZ[0]) return gains[0]
        val last = UI_EQ_FREQS_HZ.lastIndex
        if (freqHz >= UI_EQ_FREQS_HZ[last]) return gains[last]

        val logTarget = ln(freqHz)
        for (i in 0 until last) {
            val f0 = UI_EQ_FREQS_HZ[i]
            val f1 = UI_EQ_FREQS_HZ[i + 1]
            if (freqHz in f0..f1) {
                val l0 = ln(f0)
                val l1 = ln(f1)
                val t = if (abs(l1 - l0) > 1e-6f) ((logTarget - l0) / (l1 - l0)).coerceIn(0f, 1f) else 0f
                return gains[i] + (gains[i + 1] - gains[i]) * t
            }
        }
        return 0f
    }

    private fun releaseAndroidEqualizer() {
        try {
            androidEqualizer?.release()
        } catch (_: Throwable) {
        } finally {
            androidEqualizer = null
            boundEqAudioSessionId = C.AUDIO_SESSION_ID_UNSET
        }
    }

    private fun cancelSleepTimerInternal() {
        sleepTimerRunnable?.let { mainHandler.removeCallbacks(it) }
        sleepTimerRunnable = null
    }

    private fun startPositionSyncTicker() {
        mainHandler.removeCallbacks(positionSyncRunnable)
        mainHandler.postDelayed(positionSyncRunnable, POSITION_SYNC_INTERVAL_MS)
    }

    private fun stopPositionSyncTicker() {
        mainHandler.removeCallbacks(positionSyncRunnable)
    }

    private fun toPlayerRepeatMode(mode: Int): Int {
        return when (mode) {
            1 -> Player.REPEAT_MODE_ALL
            2 -> Player.REPEAT_MODE_ONE
            else -> Player.REPEAT_MODE_OFF
        }
    }

    private fun fromPlayerRepeatMode(playerMode: Int): Int {
        return when (playerMode) {
            Player.REPEAT_MODE_ALL -> 1
            Player.REPEAT_MODE_ONE -> 2
            else -> 0
        }
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    private fun runOnMainBlocking(timeoutMs: Long = 2500L, block: () -> Unit): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return try {
                block()
                true
            } catch (t: Throwable) {
                Logger.warn(TAG, "runOnMainBlocking warning: ${t.message}")
                false
            }
        }
        val latch = CountDownLatch(1)
        var ok = false
        mainHandler.post {
            try {
                block()
                ok = true
            } catch (t: Throwable) {
                Logger.warn(TAG, "runOnMainBlocking post warning: ${t.message}")
            } finally {
                latch.countDown()
            }
        }
        try {
            latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        return ok
    }

    private fun <T> readOnMainBlocking(timeoutMs: Long = 2000L, fallback: () -> T, block: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return try {
                block()
            } catch (t: Throwable) {
                Logger.warn(TAG, "readOnMainBlocking warning: ${t.message}")
                fallback()
            }
        }
        val latch = CountDownLatch(1)
        val ref = arrayOfNulls<Any?>(1)
        mainHandler.post {
            try {
                ref[0] = block()
            } catch (t: Throwable) {
                Logger.warn(TAG, "readOnMainBlocking post warning: ${t.message}")
            } finally {
                latch.countDown()
            }
        }
        val completed = try {
            latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
        @Suppress("UNCHECKED_CAST")
        return if (completed && ref[0] != null) ref[0] as T else fallback()
    }
}
