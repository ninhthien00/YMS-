package com.yms.music

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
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
            get() = webViewPhase == WebViewLifecyclePhase.READY ||
                webViewPhase == WebViewLifecyclePhase.BACKGROUND_ACTIVE ||
                webViewPhase == WebViewLifecyclePhase.SUSPENDED

        fun toJSObject(): JSObject {
            return JSObject().apply {
                put("activityPhase", activityPhase.name.lowercase())
                put("webViewPhase", webViewPhase.name.lowercase())
                put("webViewAlive", webViewAlive)
                put("screenInteractive", screenInteractive)
                put("lastLifecycleReason", lastLifecycleReason)
                put("renderGoneCount", renderGoneCount)
                put("updatedAt", updatedAt)
            }
        }
    }

    data class UnifiedPlaybackState(
        val trackId: String = "",
        val title: String = "YMS Music",
        val artist: String = "YMS",
        val album: String = "YMS Music",
        val artworkUrl: String = "",
        val source: String = "local",
        val isPlaying: Boolean = false,
        val positionMs: Long = 0L,
        val durationMs: Long = 0L,
        val hasTrack: Boolean = false,
        val lyricStatus: String = "empty",
        val lyricCurrent: String = "",
        val lyricNext: String = "",
        val playbackRate: Float = 1.0f,
        val stateVersion: Long = 0L,
        val lastAction: String = "",
        val updatedAt: Long = System.currentTimeMillis(),
        val updatedElapsedMs: Long = SystemClock.elapsedRealtime()
    ) {
        val positionSec: Double get() = computeCurrentPositionMs() / 1000.0
        val durationSec: Double get() = durationMs.coerceAtLeast(0L) / 1000.0

        fun computeCurrentPositionMs(): Long {
            val base = positionMs.coerceAtLeast(0L)
            val computed = if (isPlaying && playbackRate > 0f) {
                val delta = ((SystemClock.elapsedRealtime() - updatedElapsedMs).coerceAtLeast(0L) * playbackRate).toLong()
                base + delta
            } else {
                base
            }
            return if (durationMs > 0L) computed.coerceIn(0L, durationMs) else computed.coerceAtLeast(0L)
        }

        fun toJSObject(): JSObject {
            val curPosMs = computeCurrentPositionMs()
            return JSObject().apply {
                put("trackId", trackId)
                put("title", title)
                put("artist", artist)
                put("album", album)
                put("artworkUrl", artworkUrl)
                put("coverUrl", artworkUrl)
                put("source", source)
                put("isPlaying", isPlaying)
                put("playbackState", if (!hasTrack) "idle" else if (isPlaying) "playing" else "paused")
                put("positionMs", curPosMs)
                put("position", curPosMs / 1000.0)
                put("durationMs", durationMs)
                put("duration", durationMs / 1000.0)
                put("hasTrack", hasTrack)
                put("lyricStatus", lyricStatus)
                put("lyricCurrent", lyricCurrent)
                put("lyricNext", lyricNext)
                put("playbackRate", playbackRate.toDouble())
                put("stateVersion", stateVersion)
                put("lastAction", lastAction)
                put("updatedAt", updatedAt)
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

                val isPlaying = if (data.has("isPlaying")) {
                    data.optBoolean("isPlaying", base.isPlaying)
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

                val lastAction = data.optString("lastAction", "").ifBlank { base.lastAction }

                return base.copy(
                    trackId = if (hasTrack) trackId else "",
                    title = title,
                    artist = artist,
                    album = album,
                    artworkUrl = artworkUrl,
                    source = source,
                    isPlaying = hasTrack && isPlaying,
                    positionMs = if (durMs > 0L) posMs.coerceAtMost(durMs) else posMs,
                    durationMs = durMs,
                    hasTrack = hasTrack,
                    lyricStatus = lyricStatus,
                    lyricCurrent = lyricCurrent,
                    lyricNext = lyricNext,
                    playbackRate = rate,
                    stateVersion = nextVer,
                    lastAction = lastAction,
                    updatedAt = System.currentTimeMillis(),
                    updatedElapsedMs = SystemClock.elapsedRealtime()
                )
            }
        }
    }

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
    private var lastPersistedElapsedMs: Long = 0L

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

    fun updateActivityLifecycle(phase: ActivityLifecyclePhase, reason: String = ""): LifecycleSnapshot {
        return synchronized(lifecycleLock) {
            lifecycleSnapshot = lifecycleSnapshot.copy(
                activityPhase = phase,
                lastLifecycleReason = reason.ifBlank { lifecycleSnapshot.lastLifecycleReason },
                updatedAt = System.currentTimeMillis()
            )
            lifecycleSnapshot
        }
    }

    fun updateWebViewLifecycle(phase: WebViewLifecyclePhase, reason: String = ""): LifecycleSnapshot {
        return synchronized(lifecycleLock) {
            val nextGoneCount = if (phase == WebViewLifecyclePhase.RENDER_GONE) {
                lifecycleSnapshot.renderGoneCount + 1
            } else {
                lifecycleSnapshot.renderGoneCount
            }
            lifecycleSnapshot = lifecycleSnapshot.copy(
                webViewPhase = phase,
                lastLifecycleReason = reason.ifBlank { lifecycleSnapshot.lastLifecycleReason },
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
        val appCtx = context.applicationContext
        val next = synchronized(lock) {
            hydratedFromPrefs = true
            val base = currentState
            val merged = UnifiedPlaybackState.fromJSObject(data, base)
            currentState = merged
            merged
        }
        maybePersistState(appCtx, next, reason)
        notifyObservers(next, reason)
        return next
    }

    fun updateState(
        context: Context,
        state: UnifiedPlaybackState,
        reason: String = "native_sync"
    ): UnifiedPlaybackState {
        val appCtx = context.applicationContext
        val next = synchronized(lock) {
            hydratedFromPrefs = true
            val stamped = state.copy(
                stateVersion = maxOf(currentState.stateVersion + 1L, state.stateVersion),
                updatedAt = System.currentTimeMillis(),
                updatedElapsedMs = SystemClock.elapsedRealtime()
            )
            currentState = stamped
            stamped
        }
        maybePersistState(appCtx, next, reason)
        notifyObservers(next, reason)
        return next
    }

    fun handleWebViewDestroyed(context: Context, reason: String = "webview_destroyed"): UnifiedPlaybackState {
        val appCtx = context.applicationContext
        clearPendingCommands()
        val isRenderGone = reason.contains("crash", ignoreCase = true) ||
            reason.contains("render", ignoreCase = true) ||
            reason.contains("reclaim", ignoreCase = true)
        updateWebViewLifecycle(
            if (isRenderGone) WebViewLifecyclePhase.RENDER_GONE else WebViewLifecyclePhase.DESTROYED,
            reason
        )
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
        if (normalized !in setOf("play", "pause", "toggle", "next", "prev", "seek", "stop")) {
            return false
        }

        if (normalized == "stop") {
            val stoppedState = handleUserStop(appCtx, "stop_command")
            val dispatcher = commandDispatcher
            if (dispatcher != null && isWebViewAlive()) {
                try {
                    dispatcher.onDispatchTransportCommand(source, "stop", null, stoppedState)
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

        val snapshot = synchronized(lock) {
            val cur = getState(appCtx)
            cur.copy(lastAction = normalized).also {
                currentState = it
            }
        }

        val dispatcher = commandDispatcher
        val delivered = if (dispatcher != null) {
            try {
                dispatcher.onDispatchTransportCommand(source, normalized, positionSec, snapshot)
            } catch (t: Throwable) {
                Logger.warn(TAG, "CommandDispatcher failed for '$normalized': ${t.message}")
                false
            }
        } else {
            false
        }

        if (!delivered && isWebViewAlive()) {
            val queuedCmd = if (normalized == "seek" && positionSec != null) "seek:$positionSec" else normalized
            enqueuePendingCommand(queuedCmd, source = source, positionSec = positionSec)
        }
        return delivered
    }

    fun enqueuePendingCommand(
        action: String,
        source: String = "native",
        positionSec: Double? = null,
        maxQueueSize: Int = 8
    ): PendingMediaCommand? {
        val normalized = action.lowercase().trim()
        if (!isWebViewAlive() && normalized in setOf("play", "toggle", "next", "prev")) {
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
                seq = nextCommandSeq++,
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
            UnifiedPlaybackState.fromJSObject(JSObject(raw), null).copy(isPlaying = false)
        } catch (_: Throwable) {
            UnifiedPlaybackState()
        }
    }

    private fun maybePersistState(context: Context, state: UnifiedPlaybackState, reason: String) {
        val metaSig = "${state.trackId}|${state.title}|${state.artist}|${state.durationMs}|${state.isPlaying}|${state.hasTrack}|${state.source}"
        val nowElapsed = SystemClock.elapsedRealtime()
        val isCritical = metaSig != lastPersistedMetaSig ||
            !state.isPlaying ||
            reason.contains("seek", ignoreCase = true) ||
            reason.contains("stop", ignoreCase = true) ||
            reason.contains("switch", ignoreCase = true) ||
            reason.contains("destroy", ignoreCase = true) ||
            (nowElapsed - lastPersistedElapsedMs) >= PERSIST_THROTTLE_MS
        if (!isCritical) return
        lastPersistedMetaSig = metaSig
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
