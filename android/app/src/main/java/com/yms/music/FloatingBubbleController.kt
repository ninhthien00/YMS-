package com.yms.music

import android.content.Context
import android.graphics.Rect
import com.getcapacitor.JSObject
import java.lang.ref.WeakReference

/**
 * Pure control & state module for the YMS Floating Bubble.
 * Decoupled from Android View hierarchy and WindowManager attachment details:
 * - Holds canonical FloatingState model (side + yRatio anchor + screen dimensions)
 * - Persists state in SharedPreferences (separate from YMS library/playlists)
 * - Computes safe screen-clamped coordinates across mode switches, drags, and rotations
 * - Routes Play/Pause, Next, Previous, Expand/Collapse, Restore, and Close actions
 *   to WeakReference-held ActionListener (zero AudioPlayer, zero Activity/View leaks).
 */
class FloatingBubbleController(context: Context) {

    companion object {
        private const val PREFS_NAME = "yms_overlay_state_prefs"
        private const val KEY_STATE_JSON = "overlay_state_json"

        const val BUBBLE_SIZE_DP = 56
        const val EXPANDED_WIDTH_DP = 292
        const val EXPANDED_MIN_HEIGHT_DP = 104
        const val EXPANDED_LYRICS_HEIGHT_DP = 166
        const val EDGE_MARGIN_DP = 8
        const val VERTICAL_SAFE_MARGIN_DP = 12
        const val LONG_PRESS_RESTORE_MS = 1500L
    }

    data class ScreenBounds(
        val left: Int,
        val top: Int,
        val right: Int,
        val bottom: Int,
        val screenWidth: Int,
        val screenHeight: Int
    ) {
        val usableWidth: Int get() = (right - left).coerceAtLeast(1)
        val usableHeight: Int get() = (bottom - top).coerceAtLeast(1)
    }

    data class ComputedPosition(
        val x: Int,
        val y: Int,
        val side: String,
        val yRatio: Float
    )

    data class FloatingState(
        val trackId: String = "",
        val title: String = "YMS Music",
        val artist: String = "YMS",
        val album: String = "YMS Music",
        val coverUrl: String = "",
        val source: String = "local",
        val isPlaying: Boolean = false,
        val positionSec: Double = 0.0,
        val durationSec: Double = 0.0,
        val showLyrics: Boolean = true,
        val lyricsAnimation: Boolean = true,
        val animationStyle: String = "fade",
        val lyricStatus: String = "empty",
        val lyricCurrent: String = "",
        val lyricNext: String = "",
        val expanded: Boolean = false,
        val autoSnap: Boolean = true,
        val side: String = "left",
        val yRatio: Float = 0.22f,
        val savedX: Int = -1,
        val savedY: Int = -1,
        val screenWidthPx: Int = 0,
        val screenHeightPx: Int = 0,
        val active: Boolean = false,
        val lastAction: String = "",
        val updatedAt: Long = System.currentTimeMillis()
    ) {
        fun withUnifiedPlayback(unified: PlaybackStateStore.UnifiedPlaybackState): FloatingState {
            val switchedTrack = unified.trackId.isNotBlank() && trackId.isNotBlank() && unified.trackId != trackId
            val unifiedHasLyric = unified.lyricCurrent.isNotBlank() || unified.lyricStatus in listOf("loading", "ready", "empty")
            val nextLyricCurrent = when {
                !showLyrics -> ""
                unified.lyricCurrent.isNotBlank() -> unified.lyricCurrent
                unified.lyricStatus == "loading" || switchedTrack -> ""
                else -> lyricCurrent
            }
            val nextLyricNext = when {
                !showLyrics -> ""
                unified.lyricCurrent.isNotBlank() -> unified.lyricNext
                unified.lyricStatus == "loading" || switchedTrack -> ""
                else -> lyricNext
            }
            val nextLyricStatus = when {
                !showLyrics -> "hidden"
                unifiedHasLyric -> unified.lyricStatus
                switchedTrack -> "loading"
                else -> lyricStatus
            }
            return copy(
                trackId = unified.trackId,
                title = unified.title.ifBlank { "YMS Music" },
                artist = unified.artist.ifBlank { "YMS" },
                album = unified.album.ifBlank { "YMS Music" },
                coverUrl = unified.artworkUrl,
                source = unified.source,
                isPlaying = unified.isPlaying,
                positionSec = unified.positionSec,
                durationSec = unified.durationSec,
                lyricCurrent = nextLyricCurrent,
                lyricNext = nextLyricNext,
                lyricStatus = nextLyricStatus,
                updatedAt = unified.updatedAt
            )
        }

        fun toJSObject(): JSObject {
            return JSObject().apply {
                put("trackId", trackId)
                put("title", title)
                put("artist", artist)
                put("album", album)
                put("coverUrl", coverUrl)
                put("source", source)
                put("isPlaying", isPlaying)
                put("position", positionSec)
                put("duration", durationSec)
                put("showLyrics", showLyrics)
                put("lyricsAnimation", lyricsAnimation)
                put("animationStyle", animationStyle)
                put("lyricStatus", lyricStatus)
                put("lyricCurrent", lyricCurrent)
                put("lyricNext", lyricNext)
                put("expanded", expanded)
                put("autoSnap", autoSnap)
                put("side", side)
                put("yRatio", yRatio.toDouble())
                put("savedX", savedX)
                put("savedY", savedY)
                put("screenWidthPx", screenWidthPx)
                put("screenHeightPx", screenHeightPx)
                put("active", active)
                put("lastAction", lastAction)
                put("updatedAt", updatedAt)
            }
        }

        companion object {
            fun fromJSObject(data: JSObject?, previous: FloatingState? = null): FloatingState {
                val base = previous ?: FloatingState()
                if (data == null) return base

                val trackObj = data.getJSObject("track")
                val cfgObj = data.getJSObject("config")
                val lyricObj = data.getJSObject("lyricCue")

                val rawTrackId = trackObj?.optString("key", "")
                    ?.takeIf { it.isNotBlank() }
                    ?: trackObj?.optString("id", "")?.takeIf { it.isNotBlank() }
                    ?: data.optString("trackId", "").takeIf { it.isNotBlank() }
                val trackId = rawTrackId ?: base.trackId

                val unified = PlaybackStateStore.getState()
                val title = (trackObj?.getString("title") ?: data.getString("title"))
                    ?.takeIf { it.isNotBlank() } ?: unified.title.ifBlank { base.title }
                val artist = (trackObj?.getString("artist") ?: data.getString("artist"))
                    ?.takeIf { it.isNotBlank() } ?: unified.artist.ifBlank { base.artist }
                val album = (trackObj?.getString("album") ?: data.getString("album"))
                    ?.takeIf { it.isNotBlank() } ?: unified.album.ifBlank { base.album }
                val coverUrl = (trackObj?.getString("coverUrl") ?: data.getString("coverUrl"))
                    ?: unified.artworkUrl.ifBlank { base.coverUrl }
                val source = (trackObj?.getString("source") ?: data.getString("source")) ?: unified.source

                val trackChanged = (rawTrackId != null && base.trackId.isNotBlank() && rawTrackId != base.trackId) ||
                    (rawTrackId == null && trackObj != null && (title != base.title || artist != base.artist))

                val isPlaying = if (data.has("isPlaying")) {
                    data.optBoolean("isPlaying", unified.isPlaying)
                } else {
                    unified.isPlaying
                }
                val pos = if (data.has("position")) data.optDouble("position", unified.positionSec) else unified.positionSec
                val dur = if (data.has("duration")) data.optDouble("duration", unified.durationSec) else unified.durationSec

                val showLyrics = when {
                    cfgObj != null && cfgObj.has("showLyrics") -> cfgObj.optBoolean("showLyrics", base.showLyrics)
                    data.has("showLyrics") -> data.optBoolean("showLyrics", base.showLyrics)
                    else -> base.showLyrics
                }
                val lyricsAnimation = when {
                    cfgObj != null && cfgObj.has("lyricsAnimation") -> cfgObj.optBoolean("lyricsAnimation", base.lyricsAnimation)
                    data.has("lyricsAnimation") -> data.optBoolean("lyricsAnimation", base.lyricsAnimation)
                    else -> base.lyricsAnimation
                }
                val animationStyle = when {
                    cfgObj != null && cfgObj.has("animationStyle") -> cfgObj.optString("animationStyle", base.animationStyle)
                    data.has("animationStyle") -> data.optString("animationStyle", base.animationStyle)
                    else -> base.animationStyle
                }

                val hasExplicitLyricUpdate = lyricObj != null || data.has("lyricCurrent") || data.has("lyricStatus")
                val rawLyricStatus = when {
                    lyricObj != null && lyricObj.has("status") -> lyricObj.optString("status", "")
                    data.has("lyricStatus") -> data.optString("lyricStatus", "")
                    else -> ""
                }.lowercase()

                val lyricCurrent = when {
                    lyricObj != null && lyricObj.has("current") -> lyricObj.optString("current", "")
                    data.has("lyricCurrent") -> data.optString("lyricCurrent", "")
                    trackChanged -> ""
                    else -> base.lyricCurrent
                }

                val lyricNext = when {
                    lyricObj != null && lyricObj.has("nextLine") -> lyricObj.optString("nextLine", "")
                    lyricObj != null && lyricObj.has("next") -> {
                        val arr = lyricObj.optJSONArray("next")
                        if (arr != null && arr.length() > 0) arr.optString(0, "") else ""
                    }
                    data.has("lyricNext") -> data.optString("lyricNext", "")
                    lyricObj != null -> ""
                    trackChanged -> ""
                    else -> base.lyricNext
                }

                val lyricStatus = when {
                    !showLyrics -> "hidden"
                    rawLyricStatus in listOf("loading", "empty", "ready", "hidden") -> rawLyricStatus
                    lyricCurrent.isNotBlank() -> "ready"
                    trackChanged && !hasExplicitLyricUpdate -> "loading"
                    hasExplicitLyricUpdate -> "empty"
                    else -> base.lyricStatus
                }

                val expanded = when {
                    data.has("expanded") -> data.optBoolean("expanded", base.expanded)
                    data.optString("state", "") == "expanded" -> true
                    data.optString("state", "") == "bubble" -> false
                    else -> base.expanded
                }

                val autoSnap = when {
                    cfgObj != null && cfgObj.has("autoSnap") -> cfgObj.optBoolean("autoSnap", base.autoSnap)
                    data.has("autoSnap") -> data.optBoolean("autoSnap", base.autoSnap)
                    else -> base.autoSnap
                }
                val sideRaw = when {
                    cfgObj != null && cfgObj.has("side") -> cfgObj.optString("side", base.side)
                    data.has("side") -> data.optString("side", base.side)
                    else -> base.side
                }
                val side = if (sideRaw == "right") "right" else "left"
                val yRatio = when {
                    cfgObj != null && cfgObj.has("yRatio") -> cfgObj.optDouble("yRatio", base.yRatio.toDouble())
                    data.has("yRatio") -> data.optDouble("yRatio", base.yRatio.toDouble())
                    else -> base.yRatio.toDouble()
                }.toFloat().coerceIn(0.0f, 1.0f)

                return base.copy(
                    trackId = trackId,
                    title = title,
                    artist = artist,
                    album = album,
                    coverUrl = coverUrl,
                    source = source,
                    isPlaying = isPlaying,
                    positionSec = pos.coerceAtLeast(0.0),
                    durationSec = dur.coerceAtLeast(0.0),
                    showLyrics = showLyrics,
                    lyricsAnimation = lyricsAnimation,
                    animationStyle = animationStyle,
                    lyricStatus = lyricStatus,
                    lyricCurrent = lyricCurrent,
                    lyricNext = lyricNext,
                    expanded = expanded,
                    autoSnap = autoSnap,
                    side = side,
                    yRatio = yRatio,
                    updatedAt = System.currentTimeMillis()
                )
            }
        }
    }

    interface ActionListener {
        fun onOverlayAction(action: String, state: FloatingState)
    }

    data class PendingMediaCommand(
        val seq: Long,
        val action: String,
        val timestamp: Long
    ) {
        fun toJSObject(): JSObject {
            return JSObject().apply {
                put("seq", seq)
                put("action", action)
                put("timestamp", timestamp)
            }
        }
    }

    private val appCtx: Context = context.applicationContext
    private val stateLock = Any()
    private val pendingCommandLock = Any()
    private val pendingCommands = mutableListOf<PendingMediaCommand>()
    private var nextCommandSeq = 1L

    @Volatile
    private var state: FloatingState = loadPersistedState()

    @Volatile
    private var actionListenerRef: WeakReference<ActionListener>? = null

    fun setActionListener(listener: ActionListener?) {
        actionListenerRef = if (listener != null) WeakReference(listener) else null
    }

    fun getStateSnapshot(): FloatingState {
        synchronized(stateLock) {
            return state
        }
    }

    fun updateState(mutator: (FloatingState) -> FloatingState, persist: Boolean = true): FloatingState {
        val next = synchronized(stateLock) {
            mutator(state)
        }
        if (persist) {
            savePersistedState(next)
        }
        return next
    }

    fun loadPersistedState(isWindowAttached: Boolean = false): FloatingState {
        return try {
            val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val raw = prefs.getString(KEY_STATE_JSON, null) ?: return synchronized(stateLock) { state }
            val json = JSObject(raw)
            val unified = PlaybackStateStore.getState(appCtx)
            val loaded = FloatingState(
                trackId = unified.trackId.ifBlank { json.optString("trackId", "") },
                title = unified.title.ifBlank { json.optString("title", "YMS Music") },
                artist = unified.artist.ifBlank { json.optString("artist", "YMS") },
                album = unified.album.ifBlank { json.optString("album", "YMS Music") },
                coverUrl = unified.artworkUrl.ifBlank { json.optString("coverUrl", "") },
                source = unified.source.ifBlank { json.optString("source", "local") },
                isPlaying = unified.isPlaying,
                positionSec = unified.positionSec,
                durationSec = unified.durationSec,
                showLyrics = json.optBoolean("showLyrics", true),
                lyricsAnimation = json.optBoolean("lyricsAnimation", true),
                animationStyle = json.optString("animationStyle", "fade"),
                lyricStatus = json.optString("lyricStatus", "empty"),
                lyricCurrent = json.optString("lyricCurrent", ""),
                lyricNext = json.optString("lyricNext", ""),
                expanded = json.optBoolean("expanded", false),
                autoSnap = json.optBoolean("autoSnap", true),
                side = if (json.optString("side", "left") == "right") "right" else "left",
                yRatio = json.optDouble("yRatio", 0.22).toFloat().coerceIn(0.0f, 1.0f),
                savedX = json.optInt("savedX", -1),
                savedY = json.optInt("savedY", -1),
                screenWidthPx = json.optInt("screenWidthPx", 0),
                screenHeightPx = json.optInt("screenHeightPx", 0),
                active = isWindowAttached,
                lastAction = json.optString("lastAction", ""),
                updatedAt = json.optLong("updatedAt", System.currentTimeMillis())
            )
            synchronized(stateLock) {
                state = loaded
            }
            loaded
        } catch (_: Throwable) {
            synchronized(stateLock) { state.withUnifiedPlayback(PlaybackStateStore.getState(appCtx)) }
        }
    }

    fun savePersistedState(nextState: FloatingState) {
        synchronized(stateLock) {
            state = nextState
        }
        try {
            val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putString(KEY_STATE_JSON, nextState.toJSObject().toString()).apply()
        } catch (_: Throwable) {
            // Non-fatal persistence failure
        }
    }

    fun computeScreenBounds(
        screenWidth: Int,
        screenHeight: Int,
        insets: Rect?,
        density: Float
    ): ScreenBounds {
        val edgePad = (EDGE_MARGIN_DP * density).toInt()
        val vertPad = (VERTICAL_SAFE_MARGIN_DP * density).toInt()
        val left = (insets?.left ?: 0) + edgePad
        val top = (insets?.top ?: 0) + vertPad
        val right = (screenWidth - (insets?.right ?: 0) - edgePad).coerceAtLeast(left + 64)
        val bottom = (screenHeight - (insets?.bottom ?: 0) - vertPad).coerceAtLeast(top + 64)
        return ScreenBounds(
            left = left,
            top = top,
            right = right,
            bottom = bottom,
            screenWidth = screenWidth,
            screenHeight = screenHeight
        )
    }

    fun estimateWindowDimensions(
        expanded: Boolean,
        showLyrics: Boolean,
        measuredWidth: Int,
        measuredHeight: Int,
        density: Float
    ): Pair<Int, Int> {
        val expectedW = ((if (expanded) EXPANDED_WIDTH_DP else BUBBLE_SIZE_DP) * density).toInt()
        val expectedH = ((when {
            !expanded -> BUBBLE_SIZE_DP
            showLyrics -> EXPANDED_LYRICS_HEIGHT_DP
            else -> EXPANDED_MIN_HEIGHT_DP
        }) * density).toInt()

        val w = if (expanded) {
            if (measuredWidth > (BUBBLE_SIZE_DP * 2 * density)) measuredWidth else expectedW
        } else {
            if (measuredWidth in 1..expectedW) measuredWidth else expectedW
        }
        val h = if (expanded) {
            maxOf(measuredHeight, expectedH)
        } else {
            if (measuredHeight in 1..expectedH) measuredHeight else expectedH
        }
        return Pair(w, h)
    }

    fun computeAnchoredPosition(
        state: FloatingState,
        bounds: ScreenBounds,
        winWidth: Int,
        winHeight: Int,
        useSavedCoordinatesIfMatchingScreen: Boolean = false
    ): ComputedPosition {
        val maxX = (bounds.right - winWidth).coerceAtLeast(bounds.left)
        val maxY = (bounds.bottom - winHeight).coerceAtLeast(bounds.top)
        val vertRange = (maxY - bounds.top).coerceAtLeast(1)

        val sameScreen = useSavedCoordinatesIfMatchingScreen &&
            state.screenWidthPx == bounds.screenWidth &&
            state.screenHeightPx == bounds.screenHeight &&
            state.savedX >= 0 &&
            state.savedY >= 0

        val x = when {
            state.autoSnap -> if (state.side == "right") maxX else bounds.left
            sameScreen -> state.savedX.coerceIn(bounds.left, maxX)
            else -> if (state.side == "right") maxX else bounds.left
        }

        val clampedRatio = state.yRatio.coerceIn(0.0f, 1.0f)
        val yFromRatio = bounds.top + (vertRange * clampedRatio).toInt()
        val y = if (sameScreen && !state.expanded) {
            state.savedY.coerceIn(bounds.top, maxY)
        } else {
            yFromRatio.coerceIn(bounds.top, maxY)
        }

        return ComputedPosition(
            x = x,
            y = y,
            side = state.side,
            yRatio = clampedRatio
        )
    }

    fun computeEdgeSnapTarget(
        currentX: Int,
        currentY: Int,
        winWidth: Int,
        winHeight: Int,
        bounds: ScreenBounds
    ): ComputedPosition {
        val maxX = (bounds.right - winWidth).coerceAtLeast(bounds.left)
        val maxY = (bounds.bottom - winHeight).coerceAtLeast(bounds.top)
        val clampedY = currentY.coerceIn(bounds.top, maxY)

        val center = currentX + (winWidth / 2)
        val midScreen = (bounds.left + bounds.right) / 2
        val targetSide = if (center > midScreen) "right" else "left"
        val targetX = if (targetSide == "right") maxX else bounds.left

        val vertRange = (maxY - bounds.top).coerceAtLeast(1)
        val ratio = ((clampedY - bounds.top).toFloat() / vertRange.toFloat()).coerceIn(0.0f, 1.0f)

        return ComputedPosition(
            x = targetX,
            y = clampedY,
            side = targetSide,
            yRatio = ratio
        )
    }

    fun handleToggleExpanded(
        expanded: Boolean,
        bounds: ScreenBounds,
        winWidth: Int,
        winHeight: Int
    ): Pair<FloatingState, ComputedPosition> {
        val snapshot = getStateSnapshot()
        val candidateState = snapshot.copy(expanded = expanded)
        // Recompute layout coordinates from canonical (side, yRatio) anchor without mutating user yRatio on expansion!
        val pos = computeAnchoredPosition(
            state = candidateState,
            bounds = bounds,
            winWidth = winWidth,
            winHeight = winHeight,
            useSavedCoordinatesIfMatchingScreen = false
        )
        val next = updateState({ prev ->
            prev.copy(
                expanded = expanded,
                side = pos.side,
                savedX = pos.x,
                savedY = pos.y,
                screenWidthPx = bounds.screenWidth,
                screenHeightPx = bounds.screenHeight,
                lastAction = if (expanded) "expand" else "collapse",
                updatedAt = System.currentTimeMillis()
            )
        }, persist = true)
        dispatchAction(if (expanded) "expand" else "collapse", next)
        return Pair(next, pos)
    }

    fun handlePlayClicked(): FloatingState {
        val next = updateState({ prev ->
            prev.withUnifiedPlayback(PlaybackStateStore.getState(appCtx)).copy(
                lastAction = "play",
                updatedAt = System.currentTimeMillis()
            )
        })
        PlaybackStateStore.dispatchCommand(appCtx, "floating_overlay", "play")
        return next
    }

    fun handlePauseClicked(): FloatingState {
        val next = updateState({ prev ->
            prev.withUnifiedPlayback(PlaybackStateStore.getState(appCtx)).copy(
                lastAction = "pause",
                updatedAt = System.currentTimeMillis()
            )
        })
        PlaybackStateStore.dispatchCommand(appCtx, "floating_overlay", "pause")
        return next
    }

    fun handlePlayPauseClicked(): FloatingState {
        val unified = PlaybackStateStore.getState(appCtx)
        val emittedAction = if (unified.isPlaying) "pause" else "play"
        val next = updateState({ prev ->
            prev.withUnifiedPlayback(unified).copy(
                lastAction = emittedAction,
                updatedAt = System.currentTimeMillis()
            )
        })
        PlaybackStateStore.dispatchCommand(appCtx, "floating_overlay", emittedAction)
        return next
    }

    fun handleNextClicked(): FloatingState {
        val next = updateState({ prev ->
            prev.withUnifiedPlayback(PlaybackStateStore.getState(appCtx)).copy(
                lastAction = "next",
                updatedAt = System.currentTimeMillis()
            )
        })
        PlaybackStateStore.dispatchCommand(appCtx, "floating_overlay", "next")
        return next
    }

    fun handlePreviousClicked(): FloatingState {
        val next = updateState({ prev ->
            prev.withUnifiedPlayback(PlaybackStateStore.getState(appCtx)).copy(
                lastAction = "prev",
                updatedAt = System.currentTimeMillis()
            )
        })
        PlaybackStateStore.dispatchCommand(appCtx, "floating_overlay", "prev")
        return next
    }

    fun handleRestoreClicked(): FloatingState {
        val next = updateState({ prev ->
            prev.withUnifiedPlayback(PlaybackStateStore.getState(appCtx)).copy(
                lastAction = "restore",
                updatedAt = System.currentTimeMillis()
            )
        })
        dispatchAction("restore", next)
        return next
    }

    fun handleCloseClicked(): FloatingState {
        clearPendingCommands()
        val next = updateState({ prev ->
            prev.withUnifiedPlayback(PlaybackStateStore.getState(appCtx)).copy(
                active = false,
                lastAction = "close",
                updatedAt = System.currentTimeMillis()
            )
        })
        dispatchAction("close", next)
        return next
    }

    fun enqueuePendingCommand(action: String, maxQueueSize: Int = 8): PlaybackStateStore.PendingMediaCommand? {
        return PlaybackStateStore.enqueuePendingCommand(action, source = "floating_overlay", maxQueueSize = maxQueueSize)
    }

    fun drainPendingCommands(maxAgeMs: Long = 45_000L): List<PlaybackStateStore.PendingMediaCommand> {
        return PlaybackStateStore.drainPendingCommands(maxAgeMs)
    }

    fun getPendingCommandCount(maxAgeMs: Long = 45_000L): Int {
        return PlaybackStateStore.getPendingCommandCount(maxAgeMs)
    }

    fun clearPendingCommands() {
        PlaybackStateStore.clearPendingCommands()
    }

    fun dispatchAction(action: String, stateSnapshot: FloatingState) {
        actionListenerRef?.get()?.onOverlayAction(action, stateSnapshot)
    }
}
