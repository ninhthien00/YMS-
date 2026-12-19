package com.yms.music

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Single Source of Truth for YMS playback state across all native surfaces:
 * 1. YMS WebView UI (authoritative HTML <audio> / YouTubeEngine publisher)
 * 2. Floating Bubble (OverlayManager / FloatingWindowView / MusicOverlayService)
 * 3. Android System PiP (PipManager)
 * 4. System Notification (YMSMediaService MediaStyle Notification)
 * 5. AndroidX Media3 MediaSession & MediaController (MediaSessionManager / MediaControllerManager)
 *
 * No native module is allowed to maintain or mutate playback state independently.
 * All transport commands (Play/Pause/Next/Previous/Seek/Stop) funnel through this hub
 * back to the active YMS playback engine, which pushes back the authoritative state.
 */
object PlaybackStateStore {

    private const val TAG = "YMSPlaybackStateStore"
    private const val PREFS_NAME = "yms_unified_playback_store_v1"
    private const val PREF_STATE_JSON = "unified_state_json"
    private const val PERSIST_THROTTLE_MS = 5000L
    private val NATIVE_SESSION_ID: String = java.util.UUID.randomUUID().toString().replace("-", "").take(12)

    enum class ActivityLifecyclePhase {
        NONE,
        CREATED,
        STARTED,
        RESUMED,
        PAUSED,
        STOPPED,
        DESTROYED
    }

    enum class WebViewLifecyclePhase {
        UNINITIALIZED,
        INITIALIZING,
        PAGE_LOADED,
        RESUMING,
        READY,
        BACKGROUND_ACTIVE,
        SUSPENDED,
        RENDER_GONE,
        DESTROYED
    }

    data class LifecycleSnapshot(
        val activityPhase: ActivityLifecyclePhase = ActivityLifecyclePhase.NONE,
        val webViewPhase: WebViewLifecyclePhase = WebViewLifecyclePhase.UNINITIALIZED,
        val screenInteractive: Boolean = true,
        val lastLifecycleReason: String = "",
        val renderGoneCount: Int = 0,
        val updatedAt: Long = System.currentTimeMillis()
    ) {
        val webViewAlive: Boolean
            get() = webViewPhase == WebViewLifecyclePhase.PAGE_LOADED ||
                webViewPhase == WebViewLifecyclePhase.RESUMING ||
                webViewPhase == WebViewLifecyclePhase.READY ||
                webViewPhase == WebViewLifecyclePhase.BACKGROUND_ACTIVE ||
                webViewPhase == WebViewLifecyclePhase.SUSPENDED

        val webViewReady: Boolean
            get() = webViewPhase == WebViewLifecyclePhase.READY

        fun toJSObject(): JSObject {
            return JSObject().apply {
                put("activityPhase", activityPhase.name.lowercase())
                put("webViewPhase", webViewPhase.name.lowercase())
                put("webViewAlive", webViewAlive)
                put("webViewReady", webViewReady)
                put("screenInteractive", screenInteractive)
                put("lastLifecycleReason", lastLifecycleReason)
                put("renderGoneCount", renderGoneCount)
                put("updatedAt", updatedAt)
            }
        }
    }

    data class UnifiedPlaybackState(
        val trackId: String = "",
        val trackUri: String = "",
        val title: String = "YMS Music",
        val artist: String = "YMS",
        val album: String = "YMS Music",
        val artworkUrl: String = "",
        val source: String = "local",
        val isPlaying: Boolean = false,
        val playbackState: String = "idle", // "idle" | "buffering" | "playing" | "paused"
        val positionMs: Long = 0L,
        val durationMs: Long = 0L,
        val hasTrack: Boolean = false,
        val lyricStatus: String = "empty",
        val lyricCurrent: String = "",
        val lyricNext: String = "",
        val playbackRate: Float = 1.0f,
        val shuffleEnabled: Boolean = false,
        val repeatMode: Int = 0,
        val queueIndex: Int = -1,
        val queueSize: Int = 0,
        val playlistId: String = "",
        val queueTitle: String = "",
        val nativeEngineActive: Boolean = false,
        val trackGeneration: Long = 0L,
        val stateVersion: Long = 0L,
        val commandSeq: Long = 0L,
        val lastAction: String = "",
        val updatedAt: Long = System.currentTimeMillis(),
        val updatedElapsedMs: Long = SystemClock.elapsedRealtime()
    ) {
        val positionSec: Double get() = computeCurrentPositionMs() / 1000.0
        val durationSec: Double get() = durationMs.coerceAtLeast(0L) / 1000.0

        fun computeCurrentPositionMs(): Long {
            val base = positionMs.coerceAtLeast(0L)
            val computed = if (isPlaying && playbackState != "buffering" && playbackRate > 0f) {
                val delta = ((SystemClock.elapsedRealtime() - updatedElapsedMs).coerceAtLeast(0L) * playbackRate).toLong()
                base + delta
            } else {
                base
            }
            return if (durationMs > 0L) computed.coerceIn(0L, durationMs) else computed.coerceAtLeast(0L)
        }

        fun toJSObject(): JSObject {
            val curPosMs = computeCurrentPositionMs()
            val resolvedPlaybackState = when {
                !hasTrack -> "idle"
                playbackState == "buffering" && !isPlaying -> "buffering"
                isPlaying -> "playing"
                else -> "paused"
            }
            return JSObject().apply {
                put("trackId", trackId)
                put("trackUri", trackUri)
                put("title", title)
                put("artist", artist)
                put("album", album)
                put("artworkUrl", artworkUrl)
                put("coverUrl", artworkUrl)
                put("source", source)
                put("isPlaying", isPlaying)
                put("playbackState", resolvedPlaybackState)
                put("positionMs", curPosMs)
                put("position", curPosMs / 1000.0)
                put("durationMs", durationMs)
                put("duration", durationMs / 1000.0)
                put("hasTrack", hasTrack)
                put("lyricStatus", lyricStatus)
                put("lyricCurrent", lyricCurrent)
                put("lyricNext", lyricNext)
                put("playbackRate", playbackRate.toDouble())
                put("shuffleEnabled", shuffleEnabled)
                put("repeatMode", repeatMode)
                put("queueIndex", queueIndex)
                put("queueSize", queueSize)
                put("playlistId", playlistId)
                put("queueTitle", queueTitle)
                put("nativeEngineActive", nativeEngineActive)
                put("nativeSessionId", NATIVE_SESSION_ID)
                put("trackGeneration", trackGeneration)
                put("stateVersion", stateVersion)
                put("commandSeq", commandSeq)
                put("lastAction", lastAction)
                put("updatedAt", updatedAt)
                put("timestamp", updatedAt)
                put("available", true)
            }
        }

        companion object {
            fun fromJSObject(data: JSObject?, previous: UnifiedPlaybackState? = null): UnifiedPlaybackState {
                val base = previous ?: UnifiedPlaybackState()
                if (data == null) return base

                val trackObj = data.getJSObject("track")
                val lyricObj = data.getJSObject("lyricCue")
                val rawTrackId = trackObj?.optString("key", "")?.takeIf { it.isNotBlank() }
                    ?: trackObj?.optString("id", "")?.takeIf { it.isNotBlank() }
                    ?: data.optString("trackId", "").takeIf { it.isNotBlank() }
                    ?: data.optString("key", "").takeIf { it.isNotBlank() }
                val trackId = rawTrackId ?: base.trackId

                val hasExplicitNoTrack = data.has("hasTrack") && !data.optBoolean("hasTrack", true)

                val title = if (hasExplicitNoTrack && rawTrackId == null) {
                    "YMS Music"
                } else {
                    (trackObj?.getString("title") ?: data.getString("title"))
                        ?.takeIf { it.isNotBlank() } ?: base.title
                }

                val artist = if (hasExplicitNoTrack && rawTrackId == null) {
                    "YMS"
                } else {
                    (trackObj?.getString("artist") ?: data.getString("artist"))
                        ?.takeIf { it.isNotBlank() } ?: base.artist
                }

                val album = if (hasExplicitNoTrack && rawTrackId == null) {
                    "YMS Music"
                } else {
                    (trackObj?.getString("album") ?: data.getString("album"))
                        ?.takeIf { it.isNotBlank() } ?: base.album
                }

                val artworkUrl = when {
                    hasExplicitNoTrack && rawTrackId == null -> ""
                    trackObj != null && trackObj.has("coverUrl") -> trackObj.optString("coverUrl", "")
                    trackObj != null && trackObj.has("artworkUrl") -> trackObj.optString("artworkUrl", "")
                    data.has("artworkUrl") -> data.optString("artworkUrl", "")
                    data.has("coverUrl") -> data.optString("coverUrl", "")
                    else -> base.artworkUrl
                }

                val rawSource = (trackObj?.getString("source") ?: data.getString("source")) ?: base.source
                val source = if (rawSource.lowercase() == "youtube") "youtube" else "local"

                val rawPlaybackState = data.optString("playbackState", "").lowercase().trim()
                val isPlaying = if (data.has("isPlaying")) {
                    data.optBoolean("isPlaying", base.isPlaying)
                } else if (rawPlaybackState == "playing") {
                    true
                } else if (rawPlaybackState in setOf("paused", "idle", "buffering")) {
                    false
                } else {
                    base.isPlaying
                }

                val durMs = when {
                    data.has("durationMs") -> data.optLong("durationMs", base.durationMs)
                    data.has("duration") -> (data.optDouble("duration", base.durationMs / 1000.0) * 1000.0).toLong()
                    else -> base.durationMs
                }.coerceAtLeast(0L)

                val posMs = when {
                    data.has("positionMs") -> data.optLong("positionMs", base.positionMs)
                    data.has("position") -> (data.optDouble("position", base.positionMs / 1000.0) * 1000.0).toLong()
                    else -> base.computeCurrentPositionMs()
                }.coerceAtLeast(0L)

                val hasTrack = when {
                    data.has("hasTrack") -> data.optBoolean("hasTrack", base.hasTrack)
                    trackId.isNotBlank() || trackObj != null -> true
                    else -> base.hasTrack
                }

                val trackSwitched = rawTrackId != null && base.trackId.isNotBlank() && rawTrackId != base.trackId
                val hasExplicitLyricUpdate = lyricObj != null || data.has("lyricCurrent") || data.has("lyricStatus")
                val rawLyricStatus = when {
                    lyricObj != null && lyricObj.has("status") -> lyricObj.optString("status", "")
                    data.has("lyricStatus") -> data.optString("lyricStatus", "")
                    else -> ""
                }.lowercase()
                val lyricCurrent = when {
                    hasExplicitNoTrack && rawTrackId == null -> ""
                    lyricObj != null && lyricObj.has("current") -> lyricObj.optString("current", "")
                    data.has("lyricCurrent") -> data.optString("lyricCurrent", "")
                    trackSwitched -> ""
                    else -> base.lyricCurrent
                }
                val lyricNext = when {
                    hasExplicitNoTrack && rawTrackId == null -> ""
                    lyricObj != null && lyricObj.has("nextLine") -> lyricObj.optString("nextLine", "")
                    lyricObj != null && lyricObj.has("next") -> {
                        val arr = lyricObj.optJSONArray("next")
                        if (arr != null && arr.length() > 0) arr.optString(0, "") else ""
                    }
                    data.has("lyricNext") -> data.optString("lyricNext", "")
                    lyricObj != null -> ""
                    trackSwitched -> ""
                    else -> base.lyricNext
                }
                val lyricStatus = when {
                    hasExplicitNoTrack && rawTrackId == null -> "empty"
                    rawLyricStatus in listOf("loading", "empty", "ready", "hidden") -> rawLyricStatus
                    lyricCurrent.isNotBlank() -> "ready"
                    trackSwitched && !hasExplicitLyricUpdate -> "loading"
                    hasExplicitLyricUpdate -> "empty"
                    else -> base.lyricStatus
                }

                val rate = if (data.has("playbackRate")) {
                    data.optDouble("playbackRate", base.playbackRate.toDouble()).toFloat().coerceIn(0.25f, 3.0f)
                } else {
                    base.playbackRate
                }

                val incomingVer = if (data.has("stateVersion")) data.optLong("stateVersion", 0L) else 0L
                val nextVer = maxOf(base.stateVersion + 1L, incomingVer)
                val incomingTrackGen = if (data.has("trackGeneration")) data.optLong("trackGeneration", 0L) else 0L
                val nextTrackGen = when {
                    incomingTrackGen > 0L -> maxOf(base.trackGeneration, incomingTrackGen)
                    rawTrackId != null && rawTrackId != base.trackId -> base.trackGeneration + 1L
                    else -> base.trackGeneration
                }

                val lastAction = data.optString("lastAction", "").ifBlank { base.lastAction }
                val trackUri = (trackObj?.optString("uri", "") ?: data.optString("trackUri", ""))
                    .takeIf { it.isNotBlank() } ?: base.trackUri
                val shuffleEnabled = if (data.has("shuffleEnabled")) {
                    data.optBoolean("shuffleEnabled", base.shuffleEnabled)
                } else {
                    base.shuffleEnabled
                }
                val repeatMode = if (data.has("repeatMode")) {
                    data.optInt("repeatMode", base.repeatMode).coerceIn(0, 2)
                } else {
                    base.repeatMode
                }
                val queueIndex = if (data.has("queueIndex")) {
                    data.optInt("queueIndex", base.queueIndex)
                } else {
                    base.queueIndex
                }
                val queueSize = if (data.has("queueSize")) {
                    data.optInt("queueSize", base.queueSize).coerceAtLeast(0)
                } else {
                    base.queueSize
                }
                val playlistId = if (data.has("playlistId")) {
                    data.optString("playlistId", "").trim()
                } else {
                    base.playlistId
                }
                val queueTitle = if (data.has("queueTitle")) {
                    data.optString("queueTitle", "").trim()
                } else {
                    base.queueTitle
                }
                val incomingNativeFlag = if (source == "youtube") {
                    false
                } else if (data.has("nativeEngineActive")) {
                    data.optBoolean("nativeEngineActive", base.nativeEngineActive)
                } else {
                    base.nativeEngineActive
                }

                // When native ExoPlayer owns local playback, let native state stay authoritative
                // for playback status/position/duration while allowing JS to update lyrics & artwork
                // only when JS is reporting for the same track (not a stale pre-transition track).
                val nativeLocalAuthoritative = source == "local" &&
                    NativeLocalAudioEngine.hasLoadedQueue() &&
                    (base.nativeEngineActive || incomingNativeFlag)
                val jsMatchesNativeTrack = !nativeLocalAuthoritative ||
                    rawTrackId == null ||
                    base.trackId.isBlank() ||
                    rawTrackId == base.trackId
                val finalTrackId = if (nativeLocalAuthoritative) base.trackId.ifBlank { trackId } else if (hasTrack) trackId else ""
                val finalTitle = if (nativeLocalAuthoritative && (!jsMatchesNativeTrack || base.title.isNotBlank())) base.title.ifBlank { title } else title
                val finalArtist = if (nativeLocalAuthoritative && (!jsMatchesNativeTrack || base.artist.isNotBlank())) base.artist.ifBlank { artist } else artist
                val finalAlbum = if (nativeLocalAuthoritative && (!jsMatchesNativeTrack || base.album.isNotBlank())) base.album.ifBlank { album } else album
                val finalArtwork = if (!jsMatchesNativeTrack) base.artworkUrl else artworkUrl
                val finalLyricStatus = if (!jsMatchesNativeTrack) base.lyricStatus else lyricStatus
                val finalLyricCurrent = if (!jsMatchesNativeTrack) base.lyricCurrent else lyricCurrent
                val finalLyricNext = if (!jsMatchesNativeTrack) base.lyricNext else lyricNext
                val finalIsPlaying = if (nativeLocalAuthoritative) NativeLocalAudioEngine.isPlaying() else (hasTrack && isPlaying)
                val finalDurMs = if (nativeLocalAuthoritative && base.durationMs > 0L) base.durationMs else durMs
                val finalPosMs = if (nativeLocalAuthoritative) {
                    base.computeCurrentPositionMs()
                } else {
                    if (durMs > 0L) posMs.coerceAtMost(durMs) else posMs
                }
                val finalPlaybackState = when {
                    !(hasTrack || nativeLocalAuthoritative) -> "idle"
                    nativeLocalAuthoritative -> if (finalIsPlaying) "playing" else "paused"
                    rawPlaybackState == "buffering" && !finalIsPlaying -> "buffering"
                    finalIsPlaying -> "playing"
                    else -> "paused"
                }

                return base.copy(
                    trackId = finalTrackId,
                    trackUri = if (nativeLocalAuthoritative) base.trackUri.ifBlank { trackUri } else trackUri,
                    title = finalTitle,
                    artist = finalArtist,
                    album = finalAlbum,
                    artworkUrl = finalArtwork,
                    source = source,
                    isPlaying = finalIsPlaying,
                    playbackState = finalPlaybackState,
                    positionMs = finalPosMs,
                    durationMs = finalDurMs,
                    hasTrack = hasTrack || nativeLocalAuthoritative,
                    lyricStatus = finalLyricStatus,
                    lyricCurrent = finalLyricCurrent,
                    lyricNext = finalLyricNext,
                    playbackRate = if (nativeLocalAuthoritative) base.playbackRate else rate,
                    shuffleEnabled = if (nativeLocalAuthoritative) base.shuffleEnabled else shuffleEnabled,
                    repeatMode = if (nativeLocalAuthoritative) base.repeatMode else repeatMode,
                    queueIndex = if (nativeLocalAuthoritative) base.queueIndex else queueIndex,
                    queueSize = if (nativeLocalAuthoritative) base.queueSize else queueSize,
                    playlistId = playlistId.ifBlank { base.playlistId },
                    queueTitle = queueTitle.ifBlank { base.queueTitle },
                    nativeEngineActive = if (nativeLocalAuthoritative) true else incomingNativeFlag,
                    trackGeneration = if (nativeLocalAuthoritative) maxOf(base.trackGeneration, nextTrackGen) else nextTrackGen,
                    stateVersion = nextVer,
                    commandSeq = maxOf(base.commandSeq, data.optLong("ackCommandSeq", 0L)),
                    lastAction = lastAction,
                    updatedAt = System.currentTimeMillis(),
                    updatedElapsedMs = SystemClock.elapsedRealtime()
                )
            }
        }
    }

    data class SyncUpdateResult(
        val state: UnifiedPlaybackState,
        val accepted: Boolean,
        val rejectedReason: String = ""
    )

    data class PendingMediaCommand(
        val seq: Long,
        val action: String,
        val source: String,
        val positionSec: Double? = null,
        val timestamp: Long = System.currentTimeMillis()
    ) {
        fun toJSObject(): JSObject {
            return JSObject().apply {
                put("seq", seq)
                put("action", action)
                put("source", source)
                if (positionSec != null) put("position", positionSec)
                put("timestamp", timestamp)
            }
        }
    }

    interface StateObserver {
        fun onUnifiedStateChanged(state: UnifiedPlaybackState, reason: String)
    }

    interface CommandWakeListener {
        fun onMediaCommandReceived(command: String, source: String)
    }

    interface CommandDispatcher {
        /**
         * Delivers a transport command back to the authoritative YMS WebView player.
         * Returns true if delivered live to WebView; returns false if WebView is not ready
         * so PlaybackStateStore buffers it in the unified pending queue.
         */
        fun onDispatchTransportCommand(
            source: String,
            command: String,
            positionSec: Double?,
            state: UnifiedPlaybackState
        ): Boolean
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val lock = Any()
    private val pendingCommandLock = Any()
    private val lifecycleLock = Any()
    private val observers = CopyOnWriteArraySet<StateObserver>()
    private val commandWakeListeners = CopyOnWriteArraySet<CommandWakeListener>()
    private val pendingCommands = mutableListOf<PendingMediaCommand>()
    private var nextCommandSeq = 1L

    private const val COMMAND_SETTLE_WINDOW_MS = 2500L

    @Volatile
    private var currentState: UnifiedPlaybackState = UnifiedPlaybackState()

    @Volatile
    private var lifecycleSnapshot: LifecycleSnapshot = LifecycleSnapshot()

    @Volatile
    private var hydratedFromPrefs: Boolean = false

    @Volatile
    private var commandDispatcher: CommandDispatcher? = null

    @Volatile
    private var lastPersistedMetaSig: String = ""

    @Volatile
    private var lastPersistedPosMs: Long = -1L

    @Volatile
    private var lastPersistedElapsedMs: Long = 0L

    @Volatile
    private var lastAcceptedWvSessionId: String = ""

    @Volatile
    private var lastAcceptedJsSyncSeq: Long = 0L

    @Volatile
    private var latestDispatchedCommandSeq: Long = 0L

    @Volatile
    private var lastCommandDispatchedElapsedMs: Long = 0L

    private const val MAX_DIAG_ENTRIES = 240
    private val diagLock = Any()
    private val diagBuffer = ArrayDeque<JSObject>(MAX_DIAG_ENTRIES)

    @Volatile
    private var diagnosticsEnabled: Boolean = false

    fun setDiagnosticsEnabled(enabled: Boolean) {
        diagnosticsEnabled = enabled
        if (!enabled) {
            clearDiagnosticLogs()
        }
    }

    fun isDiagnosticsEnabled(): Boolean = diagnosticsEnabled

    fun recordDiag(
        phase: String,
        event: String,
        correlationId: String = "",
        detail: String = "",
        trackId: String = "",
        trackGeneration: Long = -1L,
        queueIndex: Int = -1
    ) {
        if (!diagnosticsEnabled) return
        val entry = JSObject().apply {
            put("ts", System.currentTimeMillis())
            put("elapsedMs", SystemClock.elapsedRealtime())
            put("side", "native")
            put("phase", phase)
            put("event", event)
            if (correlationId.isNotBlank()) put("correlationId", correlationId)
            if (detail.isNotBlank()) put("detail", detail)
            if (trackId.isNotBlank()) put("trackId", trackId)
            if (trackGeneration >= 0L) put("trackGeneration", trackGeneration)
            if (queueIndex >= 0) put("queueIndex", queueIndex)
            val life = getLifecycleSnapshot()
            put("activityPhase", life.activityPhase.name.lowercase())
            put("webViewPhase", life.webViewPhase.name.lowercase())
        }
        synchronized(diagLock) {
            while (diagBuffer.size >= MAX_DIAG_ENTRIES) {
                diagBuffer.removeFirstOrNull()
            }
            diagBuffer.addLast(entry)
        }
    }

    fun getDiagnosticLogsJSArray(): JSArray {
        val arr = JSArray()
        synchronized(diagLock) {
            for (item in diagBuffer) {
                arr.put(item)
            }
        }
        return arr
    }

    fun clearDiagnosticLogs() {
        synchronized(diagLock) {
            diagBuffer.clear()
        }
    }

    fun addObserver(observer: StateObserver) {
        observers.add(observer)
    }

    fun removeObserver(observer: StateObserver) {
        observers.remove(observer)
    }

    fun addCommandWakeListener(listener: CommandWakeListener) {
        commandWakeListeners.add(listener)
    }

    fun removeCommandWakeListener(listener: CommandWakeListener) {
        commandWakeListeners.remove(listener)
    }

    fun setCommandDispatcher(dispatcher: CommandDispatcher?) {
        commandDispatcher = dispatcher
    }

    fun getLifecycleSnapshot(): LifecycleSnapshot = synchronized(lifecycleLock) { lifecycleSnapshot }

    fun isWebViewAlive(): Boolean = synchronized(lifecycleLock) { lifecycleSnapshot.webViewAlive }

    fun isWebViewReady(): Boolean = synchronized(lifecycleLock) { lifecycleSnapshot.webViewReady }

    fun updateActivityLifecycle(phase: ActivityLifecyclePhase, reason: String = ""): LifecycleSnapshot {
        return synchronized(lifecycleLock) {
            val nextReason = reason.ifBlank { lifecycleSnapshot.lastLifecycleReason }
            if (lifecycleSnapshot.activityPhase == phase && lifecycleSnapshot.lastLifecycleReason == nextReason) {
                return@synchronized lifecycleSnapshot
            }
            lifecycleSnapshot = lifecycleSnapshot.copy(
                activityPhase = phase,
                lastLifecycleReason = nextReason,
                updatedAt = System.currentTimeMillis()
            )
            lifecycleSnapshot
        }
    }

    fun updateWebViewLifecycle(phase: WebViewLifecyclePhase, reason: String = ""): LifecycleSnapshot {
        return synchronized(lifecycleLock) {
            val cur = lifecycleSnapshot
            val isTerminal = cur.webViewPhase == WebViewLifecyclePhase.DESTROYED ||
                cur.webViewPhase == WebViewLifecyclePhase.RENDER_GONE
            val canExitTerminal = phase == WebViewLifecyclePhase.INITIALIZING ||
                phase == WebViewLifecyclePhase.UNINITIALIZED ||
                phase == WebViewLifecyclePhase.DESTROYED ||
                phase == WebViewLifecyclePhase.RENDER_GONE
            if (isTerminal && !canExitTerminal) {
                return@synchronized cur
            }
            val nextReason = reason.ifBlank { cur.lastLifecycleReason }
            if (cur.webViewPhase == phase &&
                cur.lastLifecycleReason == nextReason &&
                phase != WebViewLifecyclePhase.RENDER_GONE
            ) {
                return@synchronized cur
            }
            val nextGoneCount = if (phase == WebViewLifecyclePhase.RENDER_GONE) {
                cur.renderGoneCount + 1
            } else {
                cur.renderGoneCount
            }
            lifecycleSnapshot = cur.copy(
                webViewPhase = phase,
                lastLifecycleReason = nextReason,
                renderGoneCount = nextGoneCount,
                updatedAt = System.currentTimeMillis()
            )
            lifecycleSnapshot
        }
    }

    fun updateScreenInteractive(interactive: Boolean): LifecycleSnapshot {
        return synchronized(lifecycleLock) {
            lifecycleSnapshot = lifecycleSnapshot.copy(
                screenInteractive = interactive,
                updatedAt = System.currentTimeMillis()
            )
            lifecycleSnapshot
        }
    }

    fun getState(context: Context? = null): UnifiedPlaybackState {
        synchronized(lock) {
            if (!hydratedFromPrefs && !currentState.hasTrack && context != null) {
                hydratedFromPrefs = true
                val saved = loadPersistedState(context)
                if (saved.hasTrack || saved.trackId.isNotBlank()) {
                    currentState = saved
                }
            }
            return currentState
        }
    }

    fun updateFromJSObject(
        context: Context,
        data: JSObject?,
        reason: String = "web_authoritative_sync"
    ): UnifiedPlaybackState {
        return updateFromJSObjectWithStatus(context, data, reason).state
    }

    fun updateFromJSObjectWithStatus(
        context: Context,
        data: JSObject?,
        reason: String = "web_authoritative_sync"
    ): SyncUpdateResult {
        val appCtx = context.applicationContext
        if (data == null) {
            return SyncUpdateResult(getState(appCtx), accepted = false, rejectedReason = "null_payload")
        }

        val outcome = synchronized(lock) {
            hydratedFromPrefs = true
            val base = currentState
            val trackObj = data.getJSObject("track")
            val incomingHasTrack = if (data.has("hasTrack")) {
                data.optBoolean("hasTrack", true)
            } else {
                trackObj != null || data.optString("trackId", "").isNotBlank() || data.optString("key", "").isNotBlank()
            }
            val incomingTrackId = trackObj?.optString("key", "")?.takeIf { it.isNotBlank() }
                ?: trackObj?.optString("id", "")?.takeIf { it.isNotBlank() }
                ?: data.optString("trackId", "").takeIf { it.isNotBlank() }
                ?: data.optString("key", "").takeIf { it.isNotBlank() }
                ?: ""

            val nativeLocalRunning = base.source == "local" &&
                NativeLocalAudioEngine.hasLoadedQueue() &&
                (base.nativeEngineActive || base.hasTrack)

            val rawIncomingSource = (trackObj?.getString("source") ?: data.getString("source")) ?: base.source
            val incomingSource = if (rawIncomingSource.lowercase() == "youtube") "youtube" else "local"
            val trackMismatch = base.trackId.isNotBlank() && incomingTrackId.isNotBlank() && incomingTrackId != base.trackId

            // Guard 1: Never allow stale WebView bootstrap/resume/UI feedback or low-priority ticks to overwrite active ExoPlayer state.
            val isLifecycleSync = reason in setOf(
                "init", "startup", "legacy_media_sync", "webview_resume", "js_unified_sync",
                "activity_resumed", "activity_pageshow", "native_onAppResumed", "native_resume_sync",
                "immediate_external_update", "playback_ui_sync", "pip_init"
            )
            val isLowPriorityTick = reason in setOf("playback_tick", "tick", "js_tick", "position_sync", "update_media_state")
            val incomingWvSession = data.optString("wvSessionId", "").trim()
            val incomingJsSeq = if (data.has("jsSyncSeq")) data.optLong("jsSyncSeq", 0L) else 0L
            val incomingAckCmdSeq = if (data.has("ackCommandSeq")) data.optLong("ackCommandSeq", 0L) else 0L

            val exoLivePlaying = base.source == "local" && NativeLocalAudioEngine.hasLoadedQueue() && NativeLocalAudioEngine.isPlaying()
            if ((nativeLocalRunning && isLifecycleSync || exoLivePlaying && isLowPriorityTick) &&
                (!incomingHasTrack || incomingTrackId.isBlank() || incomingSource != "local" || trackMismatch)
            ) {
                return@synchronized SyncUpdateResult(base, accepted = false, rejectedReason = "native_local_authoritative_protected")
            }

            // Guard 2: Reject out-of-order JS sync sequence numbers from the same WebView session.
            if (incomingWvSession.isNotBlank() &&
                incomingWvSession == lastAcceptedWvSessionId &&
                incomingJsSeq > 0L &&
                incomingJsSeq < lastAcceptedJsSyncSeq
            ) {
                return@synchronized SyncUpdateResult(base, accepted = false, rejectedReason = "stale_js_sync_seq")
            }

            // Guard 3: Native command settle barrier prevents delayed background ticks from overriding recent Seek/Play/Pause.
            if (isLowPriorityTick &&
                latestDispatchedCommandSeq > 0L &&
                incomingAckCmdSeq < latestDispatchedCommandSeq &&
                (SystemClock.elapsedRealtime() - lastCommandDispatchedElapsedMs) < COMMAND_SETTLE_WINDOW_MS
            ) {
                return@synchronized SyncUpdateResult(base, accepted = false, rejectedReason = "stale_tick_before_command_ack")
            }

            // Guard 4: Reject backward position regressions from delayed non-seek ticks on the same active playing track.
            val isSeekAction = reason.contains("seek", ignoreCase = true) ||
                reason.contains("restart", ignoreCase = true) ||
                reason.contains("prev", ignoreCase = true)
            if (isLowPriorityTick && !isSeekAction && base.isPlaying && !trackMismatch && incomingSource == base.source) {
                val incomingPosMs = when {
                    data.has("positionMs") -> data.optLong("positionMs", -1L)
                    data.has("position") -> (data.optDouble("position", -1.0) * 1000.0).toLong()
                    data.has("currentTime") -> (data.optDouble("currentTime", -1.0) * 1000.0).toLong()
                    else -> -1L
                }
                val liveStorePosMs = base.computeCurrentPositionMs()
                if (incomingPosMs >= 0L && liveStorePosMs > 1500L && (incomingPosMs + 1500L) < liveStorePosMs) {
                    return@synchronized SyncUpdateResult(base, accepted = false, rejectedReason = "stale_backward_position")
                }
            }

            if (incomingWvSession.isNotBlank()) {
                if (incomingWvSession != lastAcceptedWvSessionId) {
                    lastAcceptedWvSessionId = incomingWvSession
                    lastAcceptedJsSyncSeq = incomingJsSeq.coerceAtLeast(0L)
                } else if (incomingJsSeq > 0L) {
                    lastAcceptedJsSyncSeq = incomingJsSeq
                }
            }

            val prev = currentState
            val merged = UnifiedPlaybackState.fromJSObject(data, base)
            currentState = merged
            val redundantPausedSync = isPausedStateUnchanged(prev, merged) && isLifecycleSync
            SyncUpdateResult(merged, accepted = !redundantPausedSync, rejectedReason = if (redundantPausedSync) "redundant_paused_sync" else "")
        }

        if (outcome.accepted) {
            maybePersistState(appCtx, outcome.state, reason)
            notifyObservers(outcome.state, reason)
        }
        return outcome
    }

    fun updateState(
        context: Context,
        state: UnifiedPlaybackState,
        reason: String = "native_sync"
    ): UnifiedPlaybackState {
        val appCtx = context.applicationContext
        var prevState = currentState
        val next = synchronized(lock) {
            hydratedFromPrefs = true
            prevState = currentState
            val resolvedTrackGen = when {
                state.trackGeneration > 0L -> maxOf(currentState.trackGeneration, state.trackGeneration)
                state.trackId.isNotBlank() && state.trackId != currentState.trackId -> currentState.trackGeneration + 1L
                else -> currentState.trackGeneration
            }
            val stamped = state.copy(
                trackGeneration = resolvedTrackGen,
                stateVersion = maxOf(currentState.stateVersion + 1L, state.stateVersion),
                commandSeq = maxOf(currentState.commandSeq, state.commandSeq, latestDispatchedCommandSeq),
                updatedAt = System.currentTimeMillis(),
                updatedElapsedMs = SystemClock.elapsedRealtime()
            )
            currentState = stamped
            stamped
        }
        maybePersistState(appCtx, next, reason)
        if (!isPausedStateUnchanged(prevState, next) || reason.contains("seek", ignoreCase = true) || reason.contains("stop", ignoreCase = true)) {
            notifyObservers(next, reason)
        }
        return next
    }

    private fun isPausedStateUnchanged(a: UnifiedPlaybackState, b: UnifiedPlaybackState): Boolean {
        return !a.isPlaying && !b.isPlaying &&
            a.hasTrack == b.hasTrack &&
            a.trackId == b.trackId &&
            a.title == b.title &&
            a.artist == b.artist &&
            a.album == b.album &&
            a.artworkUrl == b.artworkUrl &&
            a.source == b.source &&
            a.playbackState == b.playbackState &&
            a.durationMs == b.durationMs &&
            kotlin.math.abs(a.positionMs - b.positionMs) < 500L &&
            a.shuffleEnabled == b.shuffleEnabled &&
            a.repeatMode == b.repeatMode &&
            a.queueIndex == b.queueIndex &&
            a.queueSize == b.queueSize &&
            a.playlistId == b.playlistId &&
            a.lyricStatus == b.lyricStatus &&
            a.lyricCurrent == b.lyricCurrent
    }

    fun handleWebViewDestroyed(context: Context, reason: String = "webview_destroyed"): UnifiedPlaybackState {
        val appCtx = context.applicationContext
        val isRenderGone = reason.contains("crash", ignoreCase = true) ||
            reason.contains("render", ignoreCase = true) ||
            reason.contains("reclaim", ignoreCase = true)
        updateWebViewLifecycle(
            if (isRenderGone) WebViewLifecyclePhase.RENDER_GONE else WebViewLifecyclePhase.DESTROYED,
            reason
        )
        val current = getState(appCtx)
        val preserveNativeLocal = current.source == "local" &&
            NativeLocalAudioEngine.hasLoadedQueue() &&
            NativeLocalAudioEngine.isPlaying()
        if (preserveNativeLocal) {
            clearPendingCommands()
            val liveNative = current.copy(
                isPlaying = true,
                nativeEngineActive = true,
                stateVersion = current.stateVersion + 1L,
                lastAction = reason,
                updatedAt = System.currentTimeMillis(),
                updatedElapsedMs = SystemClock.elapsedRealtime()
            ).also {
                synchronized(lock) { currentState = it }
            }
            savePersistedState(appCtx, liveNative)
            notifyObservers(liveNative, reason)
            return liveNative
        }

        clearPendingCommands()
        val pausedSnapshot = synchronized(lock) {
            val base = getState(appCtx)
            val frozenPos = base.computeCurrentPositionMs()
            base.copy(
                isPlaying = false,
                positionMs = frozenPos,
                stateVersion = base.stateVersion + 1L,
                lastAction = reason,
                updatedAt = System.currentTimeMillis(),
                updatedElapsedMs = SystemClock.elapsedRealtime()
            ).also { currentState = it }
        }
        savePersistedState(appCtx, pausedSnapshot)
        notifyObservers(pausedSnapshot, reason)
        return pausedSnapshot
    }

    fun handleUserStop(context: Context, reason: String = "user_stop"): UnifiedPlaybackState {
        val appCtx = context.applicationContext
        clearPendingCommands()
        val pausedSnapshot = synchronized(lock) {
            val base = getState(appCtx)
            val frozenPos = base.computeCurrentPositionMs()
            base.copy(
                isPlaying = false,
                positionMs = frozenPos,
                stateVersion = base.stateVersion + 1L,
                lastAction = "stop",
                updatedAt = System.currentTimeMillis(),
                updatedElapsedMs = SystemClock.elapsedRealtime()
            ).also { currentState = it }
        }
        savePersistedState(appCtx, pausedSnapshot)
        notifyObservers(pausedSnapshot, reason)
        return pausedSnapshot
    }

    fun dispatchCommand(
        context: Context,
        source: String,
        rawCommand: String,
        positionSec: Double? = null
    ): Boolean {
        val appCtx = context.applicationContext
        val normalized = normalizeCommand(rawCommand)
        if (normalized !in setOf("play", "pause", "toggle", "next", "prev", "seek", "stop", "shuffle", "repeat")) {
            return false
        }

        val curSnapshot = getState(appCtx)
        val useNativeLocalEngine = curSnapshot.source == "local" && NativeLocalAudioEngine.hasLoadedQueue()
        if (useNativeLocalEngine) {
            when (normalized) {
                "play" -> NativeLocalAudioEngine.play(appCtx)
                "pause" -> NativeLocalAudioEngine.pause(appCtx, "command_pause:$source")
                "toggle" -> NativeLocalAudioEngine.togglePlayPause(appCtx)
                "next" -> NativeLocalAudioEngine.skipToNext(appCtx)
                "prev" -> NativeLocalAudioEngine.skipToPrevious(appCtx)
                "seek" -> NativeLocalAudioEngine.seekToMs(appCtx, ((positionSec ?: 0.0) * 1000.0).toLong().coerceAtLeast(0L))
                "stop" -> NativeLocalAudioEngine.stopPlayback(appCtx, "command_stop:$source")
                "shuffle" -> {
                    val snap = NativeLocalAudioEngine.getSnapshotJSObject(appCtx)
                    NativeLocalAudioEngine.setPlaybackModes(appCtx, !snap.optBoolean("shuffleEnabled", false), snap.optInt("repeatMode", 0))
                }
                "repeat" -> {
                    val snap = NativeLocalAudioEngine.getSnapshotJSObject(appCtx)
                    NativeLocalAudioEngine.setPlaybackModes(appCtx, snap.optBoolean("shuffleEnabled", false), (snap.optInt("repeatMode", 0) + 1) % 3)
                }
            }
            return true
        }

        val cmdSeq = synchronized(pendingCommandLock) {
            nextCommandSeq++
        }
        latestDispatchedCommandSeq = cmdSeq
        lastCommandDispatchedElapsedMs = SystemClock.elapsedRealtime()

        if (normalized == "stop") {
            val stoppedState = handleUserStop(appCtx, "stop_command")
            val dispatcher = commandDispatcher
            if (dispatcher != null && isWebViewAlive()) {
                try {
                    dispatcher.onDispatchTransportCommand(source, "stop", null, stoppedState.copy(commandSeq = cmdSeq))
                } catch (t: Throwable) {
                    Logger.warn(TAG, "Stop dispatch warning: ${t.message}")
                }
            }
            return true
        }

        for (listener in commandWakeListeners) {
            try {
                listener.onMediaCommandReceived(normalized, source)
            } catch (t: Throwable) {
                Logger.warn(TAG, "CommandWakeListener warning ($normalized): ${t.message}")
            }
        }

        val optimisticSnapshot = synchronized(lock) {
            val cur = getState(appCtx)
            if (normalized == "seek" && positionSec != null) {
                val targetMs = (positionSec * 1000.0).toLong().coerceAtLeast(0L)
                val clampedMs = if (cur.durationMs > 0L) targetMs.coerceIn(0L, cur.durationMs) else targetMs
                cur.copy(
                    positionMs = clampedMs,
                    stateVersion = cur.stateVersion + 1L,
                    commandSeq = cmdSeq,
                    lastAction = "seek",
                    updatedAt = System.currentTimeMillis(),
                    updatedElapsedMs = SystemClock.elapsedRealtime()
                ).also { currentState = it }
            } else {
                cur.copy(
                    commandSeq = cmdSeq,
                    lastAction = normalized
                ).also { currentState = it }
            }
        }

        if (normalized == "seek") {
            notifyObservers(optimisticSnapshot, "native_bridge_seek:$source")
        }

        val dispatcher = commandDispatcher
        val delivered = if (dispatcher != null) {
            try {
                dispatcher.onDispatchTransportCommand(source, normalized, positionSec, optimisticSnapshot)
            } catch (t: Throwable) {
                Logger.warn(TAG, "CommandDispatcher failed for '$normalized': ${t.message}")
                false
            }
        } else {
            false
        }

        if (!delivered && isWebViewAliveOrInitializing()) {
            val queuedCmd = if (normalized == "seek" && positionSec != null) "seek:$positionSec" else normalized
            enqueuePendingCommand(queuedCmd, source = source, positionSec = positionSec, explicitSeq = cmdSeq)
        }
        return delivered
    }

    private fun isWebViewAliveOrInitializing(): Boolean = synchronized(lifecycleLock) {
        lifecycleSnapshot.webViewAlive ||
            (lifecycleSnapshot.webViewPhase == WebViewLifecyclePhase.INITIALIZING &&
                lifecycleSnapshot.activityPhase != ActivityLifecyclePhase.DESTROYED)
    }

    fun enqueuePendingCommand(
        action: String,
        source: String = "native",
        positionSec: Double? = null,
        maxQueueSize: Int = 8,
        explicitSeq: Long? = null
    ): PendingMediaCommand? {
        val normalized = action.lowercase().trim()
        if (!isWebViewAliveOrInitializing() && normalized in setOf("play", "toggle", "next", "prev", "shuffle", "repeat")) {
            return null
        }
        val now = System.currentTimeMillis()
        synchronized(pendingCommandLock) {
            if (normalized == "play" || normalized == "pause" || normalized == "toggle" || normalized == "stop") {
                pendingCommands.removeAll {
                    it.action == "play" || it.action == "pause" || it.action == "toggle" || it.action == "stop"
                }
            }
            while (pendingCommands.size >= maxQueueSize) {
                pendingCommands.removeAt(0)
            }
            val cmd = PendingMediaCommand(
                seq = explicitSeq ?: nextCommandSeq++,
                action = normalized,
                source = source,
                positionSec = positionSec,
                timestamp = now
            )
            pendingCommands.add(cmd)
            return cmd
        }
    }

    fun drainPendingCommands(maxAgeMs: Long = 45_000L): List<PendingMediaCommand> {
        val now = System.currentTimeMillis()
        synchronized(pendingCommandLock) {
            if (pendingCommands.isEmpty()) return emptyList()
            val fresh = pendingCommands.filter { (now - it.timestamp) <= maxAgeMs }
            pendingCommands.clear()
            return fresh
        }
    }

    fun getPendingCommandCount(maxAgeMs: Long = 45_000L): Int {
        val now = System.currentTimeMillis()
        synchronized(pendingCommandLock) {
            pendingCommands.removeAll { (now - it.timestamp) > maxAgeMs }
            return pendingCommands.size
        }
    }

    fun clearPendingCommands() {
        synchronized(pendingCommandLock) {
            pendingCommands.clear()
        }
    }

    private fun normalizeCommand(raw: String): String {
        return when (raw.lowercase().trim()) {
            "previous" -> "prev"
            "playpause" -> "toggle"
            else -> raw.lowercase().trim()
        }
    }

    private fun notifyObservers(state: UnifiedPlaybackState, reason: String) {
        if (observers.isEmpty()) return
        val dispatch = Runnable {
            for (observer in observers) {
                try {
                    observer.onUnifiedStateChanged(state, reason)
                } catch (t: Throwable) {
                    Logger.warn(TAG, "Observer notification warning ($reason): ${t.message}")
                }
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            dispatch.run()
        } else {
            mainHandler.post(dispatch)
        }
    }

    private fun loadPersistedState(context: Context): UnifiedPlaybackState {
        return try {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val raw = prefs.getString(PREF_STATE_JSON, null) ?: return UnifiedPlaybackState()
            val parsed = UnifiedPlaybackState.fromJSObject(JSObject(raw), null)
            val hasLoadedTrack = parsed.hasTrack || parsed.trackId.isNotBlank()
            parsed.copy(
                isPlaying = false,
                playbackState = if (hasLoadedTrack) "paused" else "idle",
                nativeEngineActive = false
            )
        } catch (_: Throwable) {
            UnifiedPlaybackState()
        }
    }

    private fun maybePersistState(context: Context, state: UnifiedPlaybackState, reason: String) {
        val metaSig = "${state.trackId}|${state.title}|${state.artist}|${state.durationMs}|${state.isPlaying}|${state.hasTrack}|${state.source}|${state.playlistId}|${state.queueIndex}|${state.shuffleEnabled}|${state.repeatMode}"
        val nowElapsed = SystemClock.elapsedRealtime()
        val posChanged = kotlin.math.abs(state.positionMs - lastPersistedPosMs) >= 500L
        val isPausedTransition = !state.isPlaying && (metaSig != lastPersistedMetaSig || posChanged)
        val isExplicitAction = reason.contains("seek", ignoreCase = true) ||
            reason.contains("stop", ignoreCase = true) ||
            reason.contains("switch", ignoreCase = true) ||
            reason.contains("destroy", ignoreCase = true)
        val isCritical = metaSig != lastPersistedMetaSig ||
            isPausedTransition ||
            (isExplicitAction && posChanged) ||
            (state.isPlaying && (nowElapsed - lastPersistedElapsedMs) >= PERSIST_THROTTLE_MS)
        if (!isCritical) return
        lastPersistedMetaSig = metaSig
        lastPersistedPosMs = state.positionMs
        lastPersistedElapsedMs = nowElapsed
        savePersistedState(context, state)
    }

    private fun savePersistedState(context: Context, state: UnifiedPlaybackState) {
        try {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putString(PREF_STATE_JSON, state.toJSObject().toString()).apply()
        } catch (_: Throwable) {
            // Keep non-fatal
        }
    }
}
