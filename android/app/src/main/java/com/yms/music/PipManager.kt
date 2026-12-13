package com.yms.music

import android.app.Activity
import android.app.AppOpsManager
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Rational
import androidx.annotation.RequiresApi
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import java.lang.ref.WeakReference

/**
 * Coordinates Android Native Picture-in-Picture (Activity.enterPictureInPictureMode + PictureInPictureParams)
 * independently from Floating Overlay (WindowManager).
 * - Configures safe aspect ratios (16:9 YouTube, 4:3 Local card, or clamped custom ratio).
 * - Syncs song metadata (Android 13+ title/subtitle) and RemoteAction transport buttons (Prev, Play/Pause, Next).
 * - Supports Android 12–16 (API 31–36) seamless resize, auto-enter, and API 35+ transition state callbacks.
 * - Enforces mutual exclusion with MusicOverlayService / OverlayManager without replacing Overlay.
 * - Never creates or owns an AudioPlayer.
 */
object PipManager {

    private const val TAG = "YMSPipManager"

    const val ACTION_PIP_MEDIA_CONTROL = "com.yms.music.action.PIP_MEDIA_CONTROL"
    const val EXTRA_PIP_COMMAND = "extra_pip_command"

    private const val REQ_CODE_PREV = 301
    private const val REQ_CODE_PLAY_PAUSE = 302
    private const val REQ_CODE_NEXT = 303

    data class PipOpResult(
        val success: Boolean,
        val code: String,
        val message: String,
        val active: Boolean = false,
        val supported: Boolean = false
    )

    data class PipState(
        val trackId: String = "",
        val title: String = "YMS Music",
        val artist: String = "YMS",
        val album: String = "YMS Music",
        val coverUrl: String = "",
        val source: String = "local",
        val isPlaying: Boolean = false,
        val positionSec: Double = 0.0,
        val durationSec: Double = 0.0,
        val lyricStatus: String = "empty",
        val lyricCurrent: String = "",
        val lyricNext: String = "",
        val autoEnter: Boolean = false,
        val hasTrack: Boolean = false,
        val aspectWidth: Int = 0,
        val aspectHeight: Int = 0,
        val active: Boolean = false,
        val isTransitioningToPip: Boolean = false,
        val isStashed: Boolean = false,
        val lastAction: String = "",
        val updatedAt: Long = System.currentTimeMillis()
    ) {
        fun withUnifiedPlayback(unified: PlaybackStateStore.UnifiedPlaybackState): PipState {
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
                lyricStatus = if (unified.lyricStatus.isNotBlank()) unified.lyricStatus else lyricStatus,
                lyricCurrent = if (unified.lyricCurrent.isNotBlank() || unified.lyricStatus in listOf("loading", "empty", "hidden")) unified.lyricCurrent else lyricCurrent,
                lyricNext = if (unified.lyricCurrent.isNotBlank() || unified.lyricStatus in listOf("loading", "empty", "hidden")) unified.lyricNext else lyricNext,
                hasTrack = unified.hasTrack,
                updatedAt = unified.updatedAt
            )
        }

        fun toJSObject(): JSObject {
            val ratio = resolveSafeAspectRatio(this)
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
                put("lyricStatus", lyricStatus)
                put("lyricCurrent", lyricCurrent)
                put("lyricNext", lyricNext)
                put("autoEnter", autoEnter)
                put("hasTrack", hasTrack)
                put("aspectWidth", ratio.numerator)
                put("aspectHeight", ratio.denominator)
                put("active", active)
                put("isTransitioningToPip", isTransitioningToPip)
                put("isStashed", isStashed)
                put("lastAction", lastAction)
                put("updatedAt", updatedAt)
            }
        }

        companion object {
            fun fromJSObject(data: JSObject?, previous: PipState? = null): PipState {
                val unified = PlaybackStateStore.getState()
                val base = (previous ?: PipState()).withUnifiedPlayback(unified)
                if (data == null) return base

                val trackObj = data.getJSObject("track")
                val cfgObj = data.getJSObject("config")
                val lyricObj = data.getJSObject("lyricCue")
                val aspectObj = data.getJSObject("aspectRatio")

                val rawTrackId = trackObj?.optString("key", "")?.takeIf { it.isNotBlank() }
                    ?: trackObj?.optString("id", "")?.takeIf { it.isNotBlank() }
                    ?: data.optString("trackId", "").takeIf { it.isNotBlank() }
                val trackId = rawTrackId ?: base.trackId

                val title = (trackObj?.getString("title") ?: data.getString("title"))
                    ?.takeIf { it.isNotBlank() } ?: base.title
                val artist = (trackObj?.getString("artist") ?: data.getString("artist"))
                    ?.takeIf { it.isNotBlank() } ?: base.artist
                val album = (trackObj?.getString("album") ?: data.getString("album"))
                    ?.takeIf { it.isNotBlank() } ?: base.album
                val coverUrl = (trackObj?.getString("coverUrl") ?: data.getString("coverUrl")) ?: base.coverUrl
                val sourceRaw = (trackObj?.getString("source") ?: data.getString("source")) ?: base.source
                val source = if (sourceRaw.lowercase() == "youtube") "youtube" else "local"

                val isPlaying = if (data.has("isPlaying")) data.optBoolean("isPlaying", base.isPlaying) else base.isPlaying
                val pos = if (data.has("position")) data.optDouble("position", base.positionSec) else base.positionSec
                val dur = if (data.has("duration")) data.optDouble("duration", base.durationSec) else base.durationSec

                val lyricCurrent = when {
                    lyricObj != null && lyricObj.has("current") -> lyricObj.optString("current", "")
                    data.has("lyricCurrent") -> data.optString("lyricCurrent", "")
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
                    else -> base.lyricNext
                }
                val rawLyricStatus = when {
                    lyricObj != null && lyricObj.has("status") -> lyricObj.optString("status", "")
                    data.has("lyricStatus") -> data.optString("lyricStatus", "")
                    else -> ""
                }.lowercase()
                val lyricStatus = when {
                    rawLyricStatus in listOf("loading", "empty", "ready", "hidden") -> rawLyricStatus
                    lyricCurrent.isNotBlank() -> "ready"
                    else -> base.lyricStatus
                }

                val hasTrack = when {
                    data.has("hasTrack") -> data.optBoolean("hasTrack", base.hasTrack)
                    trackId.isNotBlank() || trackObj != null -> true
                    else -> base.hasTrack
                }

                val autoEnter = when {
                    data.has("autoEnter") -> data.optBoolean("autoEnter", base.autoEnter)
                    cfgObj != null && cfgObj.has("autoEnter") -> cfgObj.optBoolean("autoEnter", base.autoEnter)
                    else -> base.autoEnter
                }

                val aspectW = when {
                    aspectObj != null && aspectObj.has("width") -> aspectObj.optInt("width", base.aspectWidth)
                    data.has("aspectWidth") -> data.optInt("aspectWidth", base.aspectWidth)
                    else -> base.aspectWidth
                }
                val aspectH = when {
                    aspectObj != null && aspectObj.has("height") -> aspectObj.optInt("height", base.aspectHeight)
                    data.has("aspectHeight") -> data.optInt("aspectHeight", base.aspectHeight)
                    else -> base.aspectHeight
                }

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
                    lyricStatus = lyricStatus,
                    lyricCurrent = lyricCurrent,
                    lyricNext = lyricNext,
                    autoEnter = autoEnter,
                    hasTrack = hasTrack,
                    aspectWidth = aspectW,
                    aspectHeight = aspectH,
                    updatedAt = System.currentTimeMillis()
                )
            }
        }
    }

    interface PipListener {
        fun onPipModeChanged(isInPip: Boolean, reason: String, state: PipState)
        fun onPipUiStateChanged(isStashed: Boolean, isTransitioningToPip: Boolean, state: PipState)
        fun onPipMediaAction(command: String, state: PipState)
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val stateLock = Any()

    @Volatile
    private var currentState: PipState = PipState()

    @Volatile
    private var activityRef: WeakReference<MainActivity>? = null

    @Volatile
    private var listenerRef: WeakReference<PipListener>? = null

    @Volatile
    private var lastAppliedPipParamsSig: String = ""

    private fun computePipParamsSignature(act: Activity, state: PipState): String {
        val ratio = resolveSafeAspectRatio(state)
        val autoEnter = shouldAutoEnterNow(act, state)
        return "${state.trackId}|${state.title}|${state.artist}|${state.album}|${state.source}|${state.isPlaying}|$autoEnter|${state.hasTrack}|${ratio.numerator}x${ratio.denominator}"
    }

    private val unifiedObserver = object : PlaybackStateStore.StateObserver {
        override fun onUnifiedStateChanged(state: PlaybackStateStore.UnifiedPlaybackState, reason: String) {
            val next = synchronized(stateLock) {
                currentState.withUnifiedPlayback(state).also { currentState = it }
            }
            val act = activityRef?.get() ?: return
            if (!act.isFinishing && !act.isDestroyed && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    if (act.isInPictureInPictureMode || shouldAutoEnterNow(act, next)) {
                        val sig = computePipParamsSignature(act, next)
                        if (sig != lastAppliedPipParamsSig) {
                            lastAppliedPipParamsSig = sig
                            act.setPictureInPictureParams(buildPictureInPictureParams(act, next))
                        }
                    } else {
                        lastAppliedPipParamsSig = ""
                    }
                } catch (t: Throwable) {
                    Logger.warn(TAG, "Unified PiP params sync warning: ${t.message}")
                }
            }
        }
    }

    init {
        PlaybackStateStore.addObserver(unifiedObserver)
    }

    fun attachActivity(activity: MainActivity?) {
        activityRef = if (activity != null) WeakReference(activity) else null
    }

    fun setListener(listener: PipListener?) {
        listenerRef = if (listener != null) WeakReference(listener) else null
    }

    fun getStateSnapshot(): PipState = synchronized(stateLock) {
        currentState.withUnifiedPlayback(PlaybackStateStore.getState())
    }

    fun isInPipMode(): Boolean {
        val act = activityRef?.get()
        if (act != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            return try {
                act.isInPictureInPictureMode
            } catch (_: Throwable) {
                synchronized(stateLock) { currentState.active }
            }
        }
        return synchronized(stateLock) { currentState.active }
    }

    fun isTransitioningToPip(): Boolean = synchronized(stateLock) { currentState.isTransitioningToPip }

    fun isPipApiSupported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O

    fun hasPipSystemFeature(ctx: Context): Boolean {
        if (!isPipApiSupported()) return false
        return try {
            ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        } catch (_: Throwable) {
            false
        }
    }

    @Suppress("DEPRECATION")
    fun isPipAppOpsAllowed(ctx: Context): Boolean {
        if (!isPipApiSupported()) return false
        val featureOk = hasPipSystemFeature(ctx)
        if (!featureOk) return false
        return try {
            val appOps = ctx.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager ?: return true
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                appOps.unsafeCheckOpNoThrow(
                    AppOpsManager.OPSTR_PICTURE_IN_PICTURE,
                    Process.myUid(),
                    ctx.packageName
                )
            } else {
                appOps.checkOpNoThrow(
                    AppOpsManager.OPSTR_PICTURE_IN_PICTURE,
                    Process.myUid(),
                    ctx.packageName
                )
            }
            mode == AppOpsManager.MODE_ALLOWED
        } catch (_: Throwable) {
            featureOk
        }
    }

    fun canEnterPip(ctx: Context): Boolean = hasPipSystemFeature(ctx) && isPipAppOpsAllowed(ctx)

    /**
     * Android strictly rejects aspect ratios outside [1/2.39, 2.39/1].
     * Defaults: 16:9 for YouTube video source, 4:3 for Local Music card.
     */
    fun resolveSafeAspectRatio(state: PipState): Rational {
        if (state.aspectWidth > 0 && state.aspectHeight > 0) {
            val raw = state.aspectWidth.toDouble() / state.aspectHeight.toDouble()
            return when {
                raw < 0.45 -> Rational(9, 20)
                raw > 2.35 -> Rational(235, 100)
                else -> Rational(
                    state.aspectWidth.coerceIn(1, 1000),
                    state.aspectHeight.coerceIn(1, 1000)
                )
            }
        }
        return if (state.source == "youtube") {
            Rational(16, 9)
        } else {
            Rational(4, 3)
        }
    }

    fun shouldAutoEnterNow(ctx: Context, state: PipState = getStateSnapshot()): Boolean {
        if (!canEnterPip(ctx)) return false
        if (!state.autoEnter || !state.hasTrack) return false
        if (OverlayManager.isOverlayShowing() || MusicOverlayService.isRunning) return false
        return true
    }

    fun shouldAutoEnterOnUserLeaveHint(ctx: Context): Boolean {
        // API 31+ uses PictureInPictureParams.Builder.setAutoEnterEnabled() natively for smooth gesture transitions.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return false
        return shouldAutoEnterNow(ctx, getStateSnapshot())
    }

    @RequiresApi(Build.VERSION_CODES.O)
    fun buildRemoteActions(ctx: Context, state: PipState, maxActions: Int): List<RemoteAction> {
        val actions = mutableListOf<RemoteAction>()
        val limit = maxActions.coerceIn(1, 3)

        if (limit >= 3) {
            actions.add(
                createRemoteAction(
                    ctx = ctx,
                    requestCode = REQ_CODE_PREV,
                    command = "prev",
                    iconRes = R.drawable.ic_pip_prev,
                    title = "Bài trước",
                    contentDesc = "Phát bài trước"
                )
            )
        }

        val isPlaying = state.isPlaying
        actions.add(
            createRemoteAction(
                ctx = ctx,
                requestCode = REQ_CODE_PLAY_PAUSE,
                command = if (isPlaying) "pause" else "play",
                iconRes = if (isPlaying) R.drawable.ic_pip_pause else R.drawable.ic_pip_play,
                title = if (isPlaying) "Tạm dừng" else "Phát",
                contentDesc = if (isPlaying) "Tạm dừng nhạc" else "Phát nhạc"
            )
        )

        if (limit >= 2 && actions.size < limit) {
            actions.add(
                createRemoteAction(
                    ctx = ctx,
                    requestCode = REQ_CODE_NEXT,
                    command = "next",
                    iconRes = R.drawable.ic_pip_next,
                    title = "Bài tiếp",
                    contentDesc = "Chuyển bài tiếp theo"
                )
            )
        }

        return actions
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun createRemoteAction(
        ctx: Context,
        requestCode: Int,
        command: String,
        iconRes: Int,
        title: String,
        contentDesc: String
    ): RemoteAction {
        val intent = Intent(ACTION_PIP_MEDIA_CONTROL).apply {
            setPackage(ctx.packageName)
            putExtra(EXTRA_PIP_COMMAND, command)
        }
        val pendingIntent = PendingIntent.getBroadcast(
            ctx,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val icon = Icon.createWithResource(ctx, iconRes)
        return RemoteAction(icon, title, contentDesc, pendingIntent)
    }

    @RequiresApi(Build.VERSION_CODES.O)
    fun buildPictureInPictureParams(activity: Activity, state: PipState): PictureInPictureParams {
        val builder = PictureInPictureParams.Builder()
            .setAspectRatio(resolveSafeAspectRatio(state))

        val maxActions = try {
            activity.maxNumPictureInPictureActions
        } catch (_: Throwable) {
            3
        }
        builder.setActions(buildRemoteActions(activity, state, maxActions))

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setAutoEnterEnabled(shouldAutoEnterNow(activity, state))
            builder.setSeamlessResizeEnabled(true)
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val titleText = state.title.ifBlank { "YMS Music" }
            val artistText = state.artist.ifBlank { "YMS" }
            val sub = if (state.album.isNotBlank() && state.album != "YMS Music" && state.album != artistText) {
                "$artistText · ${state.album}"
            } else {
                artistText
            }
            builder.setTitle(titleText)
            builder.setSubtitle(sub)
        }

        return builder.build()
    }

    fun updateParams(context: Context, data: JSObject? = null): PipOpResult {
        val appCtx = context.applicationContext
        val next = synchronized(stateLock) {
            PipState.fromJSObject(data, currentState).also {
                currentState = it
            }
        }

        if (!isPipApiSupported()) {
            return PipOpResult(false, "UNSUPPORTED_ANDROID_VERSION", "Picture-in-Picture requires Android 8.0 (API 26)+.", false, false)
        }
        if (!hasPipSystemFeature(appCtx)) {
            return PipOpResult(false, "FEATURE_UNSUPPORTED", "Device does not support Picture-in-Picture.", false, false)
        }

        val act = activityRef?.get()
        if (act == null || act.isFinishing || act.isDestroyed) {
            return PipOpResult(true, "STATE_SAVED_NO_ACTIVITY", "PiP metadata synced; Activity not currently attached.", isInPipMode(), true)
        }

        mainHandler.post {
            try {
                if (!act.isFinishing && !act.isDestroyed && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    val snap = getStateSnapshot()
                    val params = buildPictureInPictureParams(act, snap)
                    lastAppliedPipParamsSig = computePipParamsSignature(act, snap)
                    act.setPictureInPictureParams(params)
                }
            } catch (t: Throwable) {
                Logger.warn(TAG, "setPictureInPictureParams warning: ${t.message}")
            }
        }

        return PipOpResult(
            success = true,
            code = "UPDATED",
            message = "Picture-in-Picture params and track metadata updated.",
            active = isInPipMode(),
            supported = canEnterPip(appCtx)
        )
    }

    fun enterPip(context: Context, data: JSObject? = null): PipOpResult {
        val appCtx = context.applicationContext
        if (!isPipApiSupported()) {
            return PipOpResult(false, "UNSUPPORTED_ANDROID_VERSION", "Android Picture-in-Picture requires Android 8.0 (API 26)+.", false, false)
        }
        if (!hasPipSystemFeature(appCtx)) {
            return PipOpResult(false, "FEATURE_UNSUPPORTED", "Thiết bị không hỗ trợ FEATURE_PICTURE_IN_PICTURE.", false, false)
        }
        if (!isPipAppOpsAllowed(appCtx)) {
            return PipOpResult(false, "PIP_PERMISSION_DENIED", "Quyền Picture-in-Picture (Ảnh trong ảnh) bị tắt trong App Info.", false, false)
        }

        val next = synchronized(stateLock) {
            PipState.fromJSObject(data, currentState).copy(
                lastAction = "enter_pip",
                updatedAt = System.currentTimeMillis()
            ).also {
                currentState = it
            }
        }

        val act = activityRef?.get()
        if (act == null || act.isFinishing || act.isDestroyed) {
            return PipOpResult(false, "ACTIVITY_UNAVAILABLE", "MainActivity is not active to enter PiP mode.", false, true)
        }

        // Strict mutual exclusion: stop Overlay before entering System PiP
        if (OverlayManager.isOverlayShowing() || MusicOverlayService.isRunning) {
            MusicOverlayService.stop(appCtx)
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && act.isInPictureInPictureMode) {
            updateParams(appCtx, null)
            return PipOpResult(true, "ALREADY_IN_PIP", "Activity is already in Picture-in-Picture mode.", true, true)
        }

        var entered = false
        var errorCode = "PIP_ENTER_FAILED"
        var errorMessage = "Unable to enter Picture-in-Picture mode."

        val enterTask = Runnable {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !act.isFinishing && !act.isDestroyed) {
                    val params = buildPictureInPictureParams(act, next)
                    entered = act.enterPictureInPictureMode(params)
                    if (!entered) {
                        errorMessage = "Activity.enterPictureInPictureMode() returned false."
                    }
                }
            } catch (t: Throwable) {
                entered = false
                errorCode = "PIP_ENTER_EXCEPTION"
                errorMessage = t.message ?: "enterPictureInPictureMode threw exception."
                Logger.error(TAG, errorMessage, t)
            }
        }

        if (Looper.myLooper() == Looper.getMainLooper()) {
            enterTask.run()
        } else {
            val latch = java.util.concurrent.CountDownLatch(1)
            mainHandler.post {
                try {
                    enterTask.run()
                } finally {
                    latch.countDown()
                }
            }
            try {
                latch.await(1500L, java.util.concurrent.TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }

        return if (entered) {
            val updated = synchronized(stateLock) {
                currentState.copy(active = true, updatedAt = System.currentTimeMillis()).also { currentState = it }
            }
            PipOpResult(true, "ENTERED_PIP", "Entered Android Picture-in-Picture mode.", updated.active, true)
        } else {
            PipOpResult(false, errorCode, errorMessage, isInPipMode(), true)
        }
    }

    fun onActivityPipModeChanged(context: Context, isInPip: Boolean, isAppVisibleAfterExit: Boolean) {
        val appCtx = context.applicationContext
        if (isInPip && (OverlayManager.isOverlayShowing() || MusicOverlayService.isRunning)) {
            MusicOverlayService.stop(appCtx)
        }
        val reason = when {
            isInPip -> "entered"
            isAppVisibleAfterExit -> "returned_to_app"
            else -> "exited"
        }
        val snapshot = synchronized(stateLock) {
            currentState.copy(
                active = isInPip,
                isTransitioningToPip = false,
                isStashed = if (isInPip) currentState.isStashed else false,
                lastAction = reason,
                updatedAt = System.currentTimeMillis()
            ).also { currentState = it }
        }
        listenerRef?.get()?.onPipModeChanged(isInPip, reason, snapshot)
        updateParams(appCtx, null)
    }

    fun onActivityPipUiStateChanged(context: Context, isStashed: Boolean, isTransitioningToPip: Boolean) {
        val appCtx = context.applicationContext
        if (isTransitioningToPip && (OverlayManager.isOverlayShowing() || MusicOverlayService.isRunning)) {
            MusicOverlayService.stop(appCtx)
        }
        val snapshot = synchronized(stateLock) {
            currentState.copy(
                isStashed = isStashed,
                isTransitioningToPip = isTransitioningToPip,
                updatedAt = System.currentTimeMillis()
            ).also { currentState = it }
        }
        listenerRef?.get()?.onPipUiStateChanged(isStashed, isTransitioningToPip, snapshot)
    }

    fun onActivityResumed(context: Context) {
        val act = activityRef?.get()
        val actuallyInPip = act != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && act.isInPictureInPictureMode
        val wasActive = synchronized(stateLock) { currentState.active }
        if (!actuallyInPip && wasActive) {
            val snapshot = synchronized(stateLock) {
                currentState.copy(
                    active = false,
                    isTransitioningToPip = false,
                    isStashed = false,
                    lastAction = "returned_to_app",
                    updatedAt = System.currentTimeMillis()
                ).also { currentState = it }
            }
            listenerRef?.get()?.onPipModeChanged(false, "returned_to_app", snapshot)
        }
        updateParams(context.applicationContext, null)
    }

    fun onActivityStopped(context: Context) {
        val act = activityRef?.get()
        val actuallyInPip = act != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && act.isInPictureInPictureMode
        if (!actuallyInPip && synchronized(stateLock) { currentState.active }) {
            val snapshot = synchronized(stateLock) {
                currentState.copy(
                    active = false,
                    isTransitioningToPip = false,
                    isStashed = false,
                    lastAction = "closed_by_user",
                    updatedAt = System.currentTimeMillis()
                ).also { currentState = it }
            }
            listenerRef?.get()?.onPipModeChanged(false, "closed_by_user", snapshot)
        }
        updateParams(context.applicationContext, null)
    }

    fun handlePipMediaAction(context: Context, rawCommand: String) {
        val norm = when (rawCommand.trim().lowercase()) {
            "previous", "prev" -> "prev"
            "play" -> "play"
            "pause" -> "pause"
            "toggle", "playpause" -> "toggle"
            "next" -> "next"
            else -> return
        }
        val appCtx = context.applicationContext
        val unified = PlaybackStateStore.getState(appCtx)
        synchronized(stateLock) {
            currentState = currentState.withUnifiedPlayback(unified).copy(
                lastAction = norm,
                updatedAt = System.currentTimeMillis()
            )
        }
        PlaybackStateStore.dispatchCommand(appCtx, "system_pip", norm)
    }
}
