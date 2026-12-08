package com.yms.music

import android.Manifest
import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import com.getcapacitor.Logger
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Coordinates the Android WindowManager overlay host independently of MainActivity.
 * - Guards against layout jitter & position jumps during periodic playback/lyric ticks
 * - Preserves canonical (side, yRatio) anchor across Bubble <-> Expanded toggles and rotations
 * - Uses API 30+ WindowMetrics & systemBars/displayCutout insets with safe API < 30 fallback
 * - Never owns an AudioPlayer and never clears app storage, queues, or playlists on close.
 */
object OverlayManager {

    private const val TAG = "YMSOverlayManager"

    data class OverlayOpResult(
        val success: Boolean,
        val code: String,
        val message: String,
        val active: Boolean = false
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val controllerLock = Any()

    @Volatile
    private var appContextRef: Context? = null

    @Volatile
    private var controllerRef: FloatingBubbleController? = null

    @Volatile
    private var pendingListener: FloatingBubbleController.ActionListener? = null

    @Volatile
    private var floatingView: FloatingWindowView? = null

    @Volatile
    private var layoutParams: WindowManager.LayoutParams? = null

    @Volatile
    private var isWindowAttached: Boolean = false

    @Volatile
    private var isUserDragging: Boolean = false

    @Volatile
    private var lastBoundExpanded: Boolean? = null

    @Volatile
    private var lastBoundShowLyrics: Boolean? = null

    @Volatile
    private var lastBoundLyricSig: String = ""

    @Volatile
    private var snapAnimator: ValueAnimator? = null

    @Volatile
    private var lastWindowError: String = ""

    @Volatile
    private var unifiedObserverRegistered: Boolean = false

    private val unifiedObserver = object : PlaybackStateStore.StateObserver {
        override fun onUnifiedStateChanged(state: PlaybackStateStore.UnifiedPlaybackState, reason: String) {
            val appCtx = appContextRef ?: return
            if (!isOverlayShowing() || PipManager.isInPipMode()) return
            val ctrl = getOrCreateController(appCtx)
            val merged = ctrl.getStateSnapshot().withUnifiedPlayback(state).copy(active = true)
            showOrUpdateOnMain(appCtx, ctrl, merged)
        }
    }

    private fun ensureUnifiedObserverRegistered() {
        if (!unifiedObserverRegistered) {
            unifiedObserverRegistered = true
            PlaybackStateStore.addObserver(unifiedObserver)
        }
    }

    private fun getOrCreateController(context: Context): FloatingBubbleController {
        ensureUnifiedObserverRegistered()
        controllerRef?.let { return it }
        return synchronized(controllerLock) {
            controllerRef ?: FloatingBubbleController(context.applicationContext).also { created ->
                created.setActionListener(pendingListener)
                controllerRef = created
            }
        }
    }

    fun setActionListener(listener: FloatingBubbleController.ActionListener?) {
        pendingListener = listener
        controllerRef?.setActionListener(listener)
    }

    fun isOverlayShowing(): Boolean = isWindowAttached && floatingView != null

    fun getLastWindowError(): String = lastWindowError

    fun getCurrentStateSnapshot(context: Context? = null): FloatingBubbleController.FloatingState {
        val ctx = context?.applicationContext ?: appContextRef
        return if (ctx != null) {
            getOrCreateController(ctx).getStateSnapshot().withUnifiedPlayback(PlaybackStateStore.getState(ctx))
        } else {
            FloatingBubbleController.FloatingState().withUnifiedPlayback(PlaybackStateStore.getState(null))
        }
    }

    fun hasOverlayPermission(context: Context): Boolean {
        val appCtx = context.applicationContext
        if (!hasManifestPermission(appCtx, Manifest.permission.SYSTEM_ALERT_WINDOW)) {
            return false
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                Settings.canDrawOverlays(appCtx)
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }
    }

    fun showOrUpdate(context: Context, state: FloatingBubbleController.FloatingState): OverlayOpResult {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val ctrl = getOrCreateController(appCtx)

        if (PipManager.isInPipMode() || PipManager.isTransitioningToPip()) {
            removeWindow(appCtx)
            return OverlayOpResult(
                success = false,
                code = "PIP_CURRENTLY_ACTIVE",
                message = "Android System PiP is active; Floating Overlay kept hidden to prevent duplicate windows.",
                active = false
            )
        }

        if (!hasOverlayPermission(appCtx)) {
            removeWindow(appCtx)
            return OverlayOpResult(
                success = false,
                code = "PERMISSION_DENIED",
                message = "SYSTEM_ALERT_WINDOW / Settings.canDrawOverlays() is not granted.",
                active = false
            )
        }

        return runOnMainBlocking(appCtx) {
            showOrUpdateOnMain(appCtx, ctrl, state)
        } ?: OverlayOpResult(
            success = false,
            code = "MAIN_THREAD_TIMEOUT",
            message = "Timed out while updating overlay on main thread.",
            active = isOverlayShowing()
        )
    }

    fun updateIfShowing(
        context: Context,
        mutator: (FloatingBubbleController.FloatingState) -> FloatingBubbleController.FloatingState
    ): OverlayOpResult {
        val appCtx = context.applicationContext
        val ctrl = getOrCreateController(appCtx)
        if (!isOverlayShowing()) {
            val next = mutator(ctrl.loadPersistedState(isWindowAttached = false))
            ctrl.savePersistedState(next)
            return OverlayOpResult(
                success = false,
                code = "OVERLAY_NOT_ACTIVE",
                message = "Overlay window is not currently attached.",
                active = false
            )
        }
        val nextState = ctrl.updateState({ prev ->
            mutator(prev).copy(active = true, updatedAt = System.currentTimeMillis())
        }, persist = false)
        return showOrUpdate(appCtx, nextState)
    }

    fun onScreenConfigurationChanged(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val runBlock = Runnable {
            if (!isOverlayShowing() || isUserDragging) return@Runnable
            val view = floatingView ?: return@Runnable
            val lp = layoutParams ?: return@Runnable
            val wm = appCtx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return@Runnable
            val ctrl = getOrCreateController(appCtx)

            snapAnimator?.cancel()
            snapAnimator = null

            val bounds = getScreenBounds(appCtx, wm)
            val density = appCtx.resources.displayMetrics.density
            val snapshot = ctrl.getStateSnapshot()
            val (w, h) = ctrl.estimateWindowDimensions(
                expanded = snapshot.expanded,
                showLyrics = snapshot.showLyrics,
                measuredWidth = view.width,
                measuredHeight = view.height,
                density = density
            )

            // Recompute clamped window coordinates from canonical (side, yRatio) without corrupting yRatio
            val pos = ctrl.computeAnchoredPosition(
                state = snapshot,
                bounds = bounds,
                winWidth = w,
                winHeight = h,
                useSavedCoordinatesIfMatchingScreen = false
            )

            if (lp.x != pos.x || lp.y != pos.y) {
                lp.x = pos.x
                lp.y = pos.y
                updateViewLayoutSafe(wm, view, lp)
            }

            val saved = ctrl.updateState({ prev ->
                prev.copy(
                    savedX = lp.x,
                    savedY = lp.y,
                    screenWidthPx = bounds.screenWidth,
                    screenHeightPx = bounds.screenHeight,
                    updatedAt = System.currentTimeMillis()
                )
            }, persist = true)
            ctrl.dispatchAction("resize", saved)
        }

        if (Looper.myLooper() == Looper.getMainLooper()) {
            runBlock.run()
        } else {
            mainHandler.post(runBlock)
        }
    }

    fun removeWindow(context: Context? = null): OverlayOpResult {
        val ctx = context?.applicationContext ?: appContextRef
        return if (Looper.myLooper() == Looper.getMainLooper()) {
            removeWindowOnMain(ctx)
        } else {
            runOnMainBlocking(ctx) {
                removeWindowOnMain(ctx)
            } ?: OverlayOpResult(
                success = false,
                code = "REMOVE_TIMEOUT",
                message = "Timed out removing overlay window.",
                active = isOverlayShowing()
            )
        }
    }

    fun loadPersistedState(context: Context): FloatingBubbleController.FloatingState {
        return getOrCreateController(context.applicationContext).loadPersistedState(isWindowAttached = isOverlayShowing())
    }

    fun savePersistedState(context: Context, state: FloatingBubbleController.FloatingState) {
        getOrCreateController(context.applicationContext).savePersistedState(state)
    }

    fun releaseLifecycleResources(context: Context? = null) {
        removeWindow(context)
        if (unifiedObserverRegistered) {
            PlaybackStateStore.removeObserver(unifiedObserver)
            unifiedObserverRegistered = false
        }
    }

    fun enqueuePendingMediaCommand(context: Context, action: String): PlaybackStateStore.PendingMediaCommand? {
        return PlaybackStateStore.enqueuePendingCommand(action, source = "floating_overlay")
    }

    fun drainPendingMediaCommands(context: Context, maxAgeMs: Long = 45_000L): List<PlaybackStateStore.PendingMediaCommand> {
        return PlaybackStateStore.drainPendingCommands(maxAgeMs)
    }

    fun getPendingMediaCommandCount(context: Context): Int {
        return PlaybackStateStore.getPendingCommandCount()
    }

    fun dispatchMediaCommand(context: Context, command: String): FloatingBubbleController.FloatingState? {
        val appCtx = context.applicationContext
        val ctrl = getOrCreateController(appCtx)
        val next = when (command.lowercase().trim()) {
            "play" -> ctrl.handlePlayClicked()
            "pause" -> ctrl.handlePauseClicked()
            "toggle" -> ctrl.handlePlayPauseClicked()
            "next" -> ctrl.handleNextClicked()
            "prev", "previous" -> ctrl.handlePreviousClicked()
            else -> return null
        }
        return next
    }

    fun bringAppToFront(context: Context) {
        val appCtx = context.applicationContext
        try {
            val intent = Intent(appCtx, MainActivity::class.java).apply {
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP
                )
            }
            appCtx.startActivity(intent)
        } catch (t: Throwable) {
            Logger.error(TAG, "Failed to bring MainActivity to front", t)
        }
    }

    private fun showOrUpdateOnMain(
        appCtx: Context,
        ctrl: FloatingBubbleController,
        incomingState: FloatingBubbleController.FloatingState
    ): OverlayOpResult {
        val wm = appCtx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            ?: return OverlayOpResult(false, "WINDOW_MANAGER_UNAVAILABLE", "WindowManager system service is unavailable.", false)

        val existingView = floatingView
        val existingParams = layoutParams

        if (existingView != null && existingParams != null && isWindowAttached) {
            // Zero-jitter guard: while dragging or snapping, update content only and never touch WindowManager coordinates
            if (isUserDragging || snapAnimator?.isRunning == true) {
                val liveSnapshot = ctrl.getStateSnapshot()
                val contentOnlyState = incomingState.copy(
                    active = true,
                    expanded = liveSnapshot.expanded,
                    side = liveSnapshot.side,
                    yRatio = liveSnapshot.yRatio,
                    savedX = existingParams.x,
                    savedY = existingParams.y,
                    screenWidthPx = liveSnapshot.screenWidthPx,
                    screenHeightPx = liveSnapshot.screenHeightPx,
                    updatedAt = System.currentTimeMillis()
                )
                ctrl.savePersistedState(contentOnlyState)
                existingView.bindState(contentOnlyState)
                lastWindowError = ""
                return OverlayOpResult(true, "UPDATED_CONTENT_ONLY", "Overlay content updated without disturbing active gesture.", true)
            }

            return try {
                val prevSnapshot = ctrl.getStateSnapshot()
                val bounds = getScreenBounds(appCtx, wm)
                val density = appCtx.resources.displayMetrics.density
                val prevExpanded = lastBoundExpanded ?: prevSnapshot.expanded
                val prevShowLyrics = lastBoundShowLyrics ?: prevSnapshot.showLyrics
                val modeChanged = prevExpanded != incomingState.expanded || prevShowLyrics != incomingState.showLyrics
                val screenChanged = prevSnapshot.screenWidthPx != bounds.screenWidth || prevSnapshot.screenHeightPx != bounds.screenHeight

                val (estW, estH) = ctrl.estimateWindowDimensions(
                    expanded = incomingState.expanded,
                    showLyrics = incomingState.showLyrics,
                    measuredWidth = if (modeChanged) 0 else existingView.width,
                    measuredHeight = if (modeChanged) 0 else existingView.height,
                    density = density
                )

                val prevX = existingParams.x
                val prevY = existingParams.y

                if (modeChanged || screenChanged) {
                    val pos = ctrl.computeAnchoredPosition(
                        state = incomingState.copy(active = true),
                        bounds = bounds,
                        winWidth = estW,
                        winHeight = estH,
                        useSavedCoordinatesIfMatchingScreen = false
                    )
                    existingParams.x = pos.x
                    existingParams.y = pos.y
                } else {
                    val maxX = (bounds.right - estW).coerceAtLeast(bounds.left)
                    val maxY = (bounds.bottom - estH).coerceAtLeast(bounds.top)
                    existingParams.x = existingParams.x.coerceIn(bounds.left, maxX)
                    existingParams.y = existingParams.y.coerceIn(bounds.top, maxY)
                }

                val mergedState = incomingState.copy(
                    active = true,
                    savedX = existingParams.x,
                    savedY = existingParams.y,
                    screenWidthPx = bounds.screenWidth,
                    screenHeightPx = bounds.screenHeight,
                    updatedAt = System.currentTimeMillis()
                )

                val prevLyricSig = lastBoundLyricSig
                val nextLyricSig = "${incomingState.lyricStatus}|${incomingState.lyricCurrent}|${incomingState.lyricNext}"
                val lyricChanged = prevLyricSig != nextLyricSig

                ctrl.savePersistedState(mergedState)
                existingView.bindState(mergedState)
                lastBoundExpanded = mergedState.expanded
                lastBoundShowLyrics = mergedState.showLyrics
                lastBoundLyricSig = nextLyricSig

                val coordsChanged = existingParams.x != prevX || existingParams.y != prevY
                if (modeChanged || screenChanged || coordsChanged) {
                    updateViewLayoutSafe(wm, existingView, existingParams)
                }
                if ((modeChanged || lyricChanged) && mergedState.expanded) {
                    schedulePostMeasureClamp(appCtx, wm, ctrl, existingView, existingParams, mergedState)
                }

                lastWindowError = ""
                OverlayOpResult(true, "UPDATED", "Overlay window updated.", true)
            } catch (e: IllegalArgumentException) {
                Logger.warn(TAG, "Overlay view detached during update, recreating: ${e.message}")
                cleanupViewRefs()
                createAndAttachWindowOnMain(appCtx, ctrl, wm, incomingState.copy(active = true))
            } catch (t: Throwable) {
                lastWindowError = t.message ?: "WindowManager.updateViewLayout failed"
                Logger.error(TAG, "Failed to update overlay layout", t)
                OverlayOpResult(false, "WINDOW_UPDATE_ERROR", lastWindowError, isOverlayShowing())
            }
        }

        return createAndAttachWindowOnMain(appCtx, ctrl, wm, incomingState.copy(active = true))
    }

    private fun createAndAttachWindowOnMain(
        appCtx: Context,
        ctrl: FloatingBubbleController,
        wm: WindowManager,
        state: FloatingBubbleController.FloatingState
    ): OverlayOpResult {
        cleanupViewRefs()

        val bounds = getScreenBounds(appCtx, wm)
        val density = appCtx.resources.displayMetrics.density
        val (estW, estH) = ctrl.estimateWindowDimensions(
            expanded = state.expanded,
            showLyrics = state.showLyrics,
            measuredWidth = 0,
            measuredHeight = 0,
            density = density
        )
        val initPos = ctrl.computeAnchoredPosition(
            state = state,
            bounds = bounds,
            winWidth = estW,
            winHeight = estH,
            useSavedCoordinatesIfMatchingScreen = true
        )

        val view = FloatingWindowView(appCtx)
        val params = createLayoutParams(initPos.x, initPos.y)

        view.setWindowPositionProvider {
            val lp = layoutParams
            if (lp != null) Pair(lp.x, lp.y) else Pair(0, 0)
        }
        view.setInteractionListener(object : FloatingWindowView.InteractionListener {
            override fun onDragStarted() {
                isUserDragging = true
                snapAnimator?.cancel()
                snapAnimator = null
            }

            override fun onDragMoved(rawDeltaX: Int, rawDeltaY: Int, startX: Int, startY: Int) {
                val lp = layoutParams ?: return
                val v = floatingView ?: return
                if (!isWindowAttached) return
                val curBounds = getScreenBounds(appCtx, wm)
                val curDensity = appCtx.resources.displayMetrics.density
                val st = ctrl.getStateSnapshot()
                val (w, h) = ctrl.estimateWindowDimensions(
                    expanded = st.expanded,
                    showLyrics = st.showLyrics,
                    measuredWidth = v.width,
                    measuredHeight = v.height,
                    density = curDensity
                )
                val maxX = (curBounds.right - w).coerceAtLeast(curBounds.left)
                val maxY = (curBounds.bottom - h).coerceAtLeast(curBounds.top)
                val nextX = (startX + rawDeltaX).coerceIn(curBounds.left, maxX)
                val nextY = (startY + rawDeltaY).coerceIn(curBounds.top, maxY)
                if (lp.x != nextX || lp.y != nextY) {
                    lp.x = nextX
                    lp.y = nextY
                    updateViewLayoutSafe(wm, v, lp)
                }
            }

            override fun onDragEnded() {
                isUserDragging = false
                val lp = layoutParams ?: return
                val v = floatingView ?: return
                if (!isWindowAttached) return
                val st = ctrl.getStateSnapshot()
                if (st.autoSnap) {
                    snapToNearestEdge(appCtx, ctrl, wm, v, lp)
                } else {
                    persistGeometry(appCtx, ctrl, wm, lp, v)
                }
            }

            override fun onToggleExpanded(expanded: Boolean) {
                if (isUserDragging) return
                val lp = layoutParams ?: return
                val v = floatingView ?: return
                if (!isWindowAttached) return

                snapAnimator?.cancel()
                snapAnimator = null

                val curBounds = getScreenBounds(appCtx, wm)
                val curDensity = appCtx.resources.displayMetrics.density
                val st = ctrl.getStateSnapshot()
                val (targetW, targetH) = ctrl.estimateWindowDimensions(
                    expanded = expanded,
                    showLyrics = st.showLyrics,
                    measuredWidth = 0,
                    measuredHeight = 0,
                    density = curDensity
                )

                val (nextState, computedPos) = ctrl.handleToggleExpanded(
                    expanded = expanded,
                    bounds = curBounds,
                    winWidth = targetW,
                    winHeight = targetH
                )

                v.bindState(nextState)
                lastBoundExpanded = nextState.expanded
                lastBoundShowLyrics = nextState.showLyrics

                if (lp.x != computedPos.x || lp.y != computedPos.y) {
                    lp.x = computedPos.x
                    lp.y = computedPos.y
                }
                updateViewLayoutSafe(wm, v, lp)
                if (expanded) {
                    schedulePostMeasureClamp(appCtx, wm, ctrl, v, lp, nextState)
                }
            }

            override fun onPlayPauseClicked() {
                val next = ctrl.handlePlayPauseClicked()
                floatingView?.bindState(next)
            }

            override fun onNextClicked() {
                ctrl.handleNextClicked()
            }

            override fun onPreviousClicked() {
                ctrl.handlePreviousClicked()
            }

            override fun onRestoreAppClicked() {
                ctrl.handleRestoreClicked()
                bringAppToFront(appCtx)
            }

            override fun onCloseClicked() {
                ctrl.handleCloseClicked()
                MusicOverlayService.stop(appCtx)
            }

            override fun onScreenConfigChanged() {
                onScreenConfigurationChanged(appCtx)
            }
        })

        val initialState = state.copy(
            active = true,
            side = initPos.side,
            yRatio = initPos.yRatio,
            savedX = params.x,
            savedY = params.y,
            screenWidthPx = bounds.screenWidth,
            screenHeightPx = bounds.screenHeight,
            updatedAt = System.currentTimeMillis()
        )
        view.bindState(initialState)

        return try {
            wm.addView(view, params)
            floatingView = view
            layoutParams = params
            isWindowAttached = true
            isUserDragging = false
            lastBoundExpanded = initialState.expanded
            lastBoundShowLyrics = initialState.showLyrics
            lastWindowError = ""
            ctrl.savePersistedState(initialState)
            OverlayOpResult(true, "ADDED", "Overlay window attached via WindowManager.", true)
        } catch (badToken: WindowManager.BadTokenException) {
            lastWindowError = badToken.message ?: "BadTokenException adding overlay window"
            Logger.error(TAG, "BadTokenException adding overlay window", badToken)
            view.dispose()
            cleanupViewRefs()
            OverlayOpResult(false, "WINDOW_BAD_TOKEN", lastWindowError, false)
        } catch (sec: SecurityException) {
            lastWindowError = sec.message ?: "SecurityException adding overlay window"
            Logger.error(TAG, "SecurityException adding overlay window", sec)
            view.dispose()
            cleanupViewRefs()
            OverlayOpResult(false, "PERMISSION_DENIED", lastWindowError, false)
        } catch (t: Throwable) {
            lastWindowError = t.message ?: "WindowManager.addView failed"
            Logger.error(TAG, "Error adding overlay window", t)
            view.dispose()
            cleanupViewRefs()
            OverlayOpResult(false, "WINDOW_ADD_ERROR", lastWindowError, false)
        }
    }

    private fun schedulePostMeasureClamp(
        appCtx: Context,
        wm: WindowManager,
        ctrl: FloatingBubbleController,
        view: FloatingWindowView,
        params: WindowManager.LayoutParams,
        expectedState: FloatingBubbleController.FloatingState
    ) {
        view.post {
            if (!isWindowAttached || floatingView !== view || isUserDragging) return@post
            val actualW = view.width
            val actualH = view.height
            if (actualW <= 0 || actualH <= 0) return@post

            val bounds = getScreenBounds(appCtx, wm)
            val maxX = (bounds.right - actualW).coerceAtLeast(bounds.left)
            val maxY = (bounds.bottom - actualH).coerceAtLeast(bounds.top)
            val clampedX = params.x.coerceIn(bounds.left, maxX)
            val clampedY = params.y.coerceIn(bounds.top, maxY)
            if (clampedX != params.x || clampedY != params.y) {
                params.x = clampedX
                params.y = clampedY
                updateViewLayoutSafe(wm, view, params)
                ctrl.updateState({ prev ->
                    prev.copy(
                        savedX = clampedX,
                        savedY = clampedY,
                        screenWidthPx = bounds.screenWidth,
                        screenHeightPx = bounds.screenHeight,
                        updatedAt = System.currentTimeMillis()
                    )
                }, persist = true)
            } else if (expectedState.savedX != params.x || expectedState.savedY != params.y) {
                ctrl.updateState({ prev ->
                    prev.copy(
                        savedX = params.x,
                        savedY = params.y,
                        screenWidthPx = bounds.screenWidth,
                        screenHeightPx = bounds.screenHeight,
                        updatedAt = System.currentTimeMillis()
                    )
                }, persist = true)
            }
        }
    }

    private fun removeWindowOnMain(appCtx: Context?): OverlayOpResult {
        isUserDragging = false
        snapAnimator?.cancel()
        snapAnimator = null

        val view = floatingView
        if (view != null) {
            view.dispose()
            if (isWindowAttached && appCtx != null) {
                val wm = appCtx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
                if (wm != null) {
                    try {
                        wm.removeViewImmediate(view)
                    } catch (_: IllegalArgumentException) {
                        // Already detached
                    } catch (t: Throwable) {
                        try {
                            wm.removeView(view)
                        } catch (_: Throwable) {
                            Logger.warn(TAG, "removeView fallback ignored: ${t.message}")
                        }
                    }
                }
            }
        }

        cleanupViewRefs()

        if (appCtx != null) {
            val ctrl = getOrCreateController(appCtx)
            ctrl.updateState({ prev ->
                prev.copy(active = false, updatedAt = System.currentTimeMillis())
            }, persist = true)
        }

        return OverlayOpResult(true, "REMOVED", "Overlay window removed and resources released.", false)
    }

    private fun cleanupViewRefs() {
        isUserDragging = false
        snapAnimator?.cancel()
        snapAnimator = null
        floatingView?.dispose()
        floatingView = null
        layoutParams = null
        lastBoundExpanded = null
        lastBoundShowLyrics = null
        isWindowAttached = false
    }

    private fun updateViewLayoutSafe(wm: WindowManager, view: View, params: WindowManager.LayoutParams) {
        if (!isWindowAttached) return
        try {
            if (view.isAttachedToWindow) {
                wm.updateViewLayout(view, params)
            }
        } catch (t: Throwable) {
            Logger.warn(TAG, "updateViewLayoutSafe ignored: ${t.message}")
        }
    }

    private fun snapToNearestEdge(
        appCtx: Context,
        ctrl: FloatingBubbleController,
        wm: WindowManager,
        view: FloatingWindowView,
        params: WindowManager.LayoutParams
    ) {
        val bounds = getScreenBounds(appCtx, wm)
        val density = appCtx.resources.displayMetrics.density
        val st = ctrl.getStateSnapshot()
        val (w, h) = ctrl.estimateWindowDimensions(
            expanded = st.expanded,
            showLyrics = st.showLyrics,
            measuredWidth = view.width,
            measuredHeight = view.height,
            density = density
        )
        val snap = ctrl.computeEdgeSnapTarget(
            currentX = params.x,
            currentY = params.y,
            winWidth = w,
            winHeight = h,
            bounds = bounds
        )

        if (params.y != snap.y) {
            params.y = snap.y
        }

        val updated = ctrl.updateState({ prev ->
            prev.copy(
                side = snap.side,
                yRatio = snap.yRatio,
                savedX = snap.x,
                savedY = snap.y,
                screenWidthPx = bounds.screenWidth,
                screenHeightPx = bounds.screenHeight,
                updatedAt = System.currentTimeMillis()
            )
        }, persist = true)
        ctrl.dispatchAction("snap", updated)

        snapAnimator?.cancel()
        val startX = params.x
        if (startX == snap.x) {
            updateViewLayoutSafe(wm, view, params)
            return
        }

        snapAnimator = ValueAnimator.ofInt(startX, snap.x).apply {
            duration = 190L
            interpolator = DecelerateInterpolator()
            addUpdateListener { anim ->
                if (!isWindowAttached || floatingView !== view || isUserDragging) {
                    anim.cancel()
                    return@addUpdateListener
                }
                params.x = anim.animatedValue as Int
                updateViewLayoutSafe(wm, view, params)
            }
            addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                    if (snapAnimator === animation) {
                        snapAnimator = null
                    }
                }

                override fun onAnimationCancel(animation: Animator) {
                    if (snapAnimator === animation) {
                        snapAnimator = null
                    }
                }
            })
            start()
        }
    }

    private fun persistGeometry(
        appCtx: Context,
        ctrl: FloatingBubbleController,
        wm: WindowManager,
        params: WindowManager.LayoutParams,
        view: FloatingWindowView
    ) {
        val bounds = getScreenBounds(appCtx, wm)
        val density = appCtx.resources.displayMetrics.density
        val st = ctrl.getStateSnapshot()
        val (w, h) = ctrl.estimateWindowDimensions(
            expanded = st.expanded,
            showLyrics = st.showLyrics,
            measuredWidth = view.width,
            measuredHeight = view.height,
            density = density
        )
        val snap = ctrl.computeEdgeSnapTarget(
            currentX = params.x,
            currentY = params.y,
            winWidth = w,
            winHeight = h,
            bounds = bounds
        )
        val updated = ctrl.updateState({ prev ->
            prev.copy(
                side = snap.side,
                yRatio = snap.yRatio,
                savedX = params.x,
                savedY = snap.y,
                screenWidthPx = bounds.screenWidth,
                screenHeightPx = bounds.screenHeight,
                updatedAt = System.currentTimeMillis()
            )
        }, persist = true)
        ctrl.dispatchAction("snap", updated)
    }

    private fun createLayoutParams(initX: Int, initY: Int): WindowManager.LayoutParams {
        val windowType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        return WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            windowType,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = initX
            y = initY
        }
    }

    fun getScreenBounds(ctx: Context, wm: WindowManager): FloatingBubbleController.ScreenBounds {
        val density = ctx.resources.displayMetrics.density
        val ctrl = getOrCreateController(ctx)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val metrics = wm.currentWindowMetrics
                val rect = metrics.bounds
                val wi = metrics.windowInsets.getInsetsIgnoringVisibility(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
                )
                val insets = Rect(wi.left, wi.top, wi.right, wi.bottom)
                ctrl.computeScreenBounds(
                    screenWidth = rect.width().coerceAtLeast(320),
                    screenHeight = rect.height().coerceAtLeast(480),
                    insets = insets,
                    density = density
                )
            } else {
                val metrics = DisplayMetrics()
                @Suppress("DEPRECATION")
                wm.defaultDisplay?.getMetrics(metrics)
                val statusTop = getStatusBarHeightPx(ctx)
                val insets = Rect(0, statusTop, 0, dp(ctx, 16))
                ctrl.computeScreenBounds(
                    screenWidth = metrics.widthPixels.coerceAtLeast(320),
                    screenHeight = metrics.heightPixels.coerceAtLeast(480),
                    insets = insets,
                    density = density
                )
            }
        } catch (_: Throwable) {
            val dm = ctx.resources.displayMetrics
            ctrl.computeScreenBounds(
                screenWidth = dm.widthPixels.coerceAtLeast(320),
                screenHeight = dm.heightPixels.coerceAtLeast(480),
                insets = Rect(0, dp(ctx, 24), 0, dp(ctx, 16)),
                density = density
            )
        }
    }

    private fun getStatusBarHeightPx(ctx: Context): Int {
        return try {
            val resId = ctx.resources.getIdentifier("status_bar_height", "dimen", "android")
            if (resId > 0) ctx.resources.getDimensionPixelSize(resId) else dp(ctx, 24)
        } catch (_: Throwable) {
            dp(ctx, 24)
        }
    }

    private fun hasManifestPermission(ctx: Context, permission: String): Boolean {
        return try {
            val pm = ctx.packageManager
            val info: PackageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(ctx.packageName, PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong()))
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(ctx.packageName, PackageManager.GET_PERMISSIONS)
            }
            val perms = info.requestedPermissions ?: return false
            perms.any { it == permission }
        } catch (_: Throwable) {
            false
        }
    }

    private fun <T> runOnMainBlocking(ctx: Context?, block: () -> T): T? {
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
        if (error != null && ctx != null) {
            lastWindowError = error?.message ?: "Main thread overlay error"
            Logger.error(TAG, lastWindowError, error)
        }
        return result
    }

    private fun dp(ctx: Context, value: Int): Int {
        return (value * ctx.resources.displayMetrics.density).toInt()
    }
}
