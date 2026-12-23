package com.yms.music

import android.app.PictureInPictureUiState
import android.content.BroadcastReceiver
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import com.getcapacitor.BridgeActivity
import com.getcapacitor.Logger
import com.getcapacitor.WebViewListener

class MainActivity : BridgeActivity() {

    companion object {
        private const val TAG = "YMSMainActivity"
        private const val RENDER_RECOVERY_COOLDOWN_MS = 30_000L
        private const val BACKGROUND_SUSPEND_DELAY_MS = 350L

        @Volatile
        private var lastRenderRecoveryElapsedMs: Long = 0L

        @Volatile
        private var renderRecoveryAttemptsInWindow: Int = 0
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var pipReceiverRegistered = false
    private var screenReceiverRegistered = false
    private var noisyReceiverRegistered = false
    private var webViewListenerAttached = false
    private var observerRegistered = false
    private var wakeListenerRegistered = false
    private var idleSuspendRunnable: Runnable? = null
    private var suspendGeneration: Long = 0L
    private var pageLoaded: Boolean = false
    private var jsConfirmedReady: Boolean = false
    @Volatile
    private var webViewTimersSuspended: Boolean = false
    @Volatile
    private var webViewPaused: Boolean = false
    @Volatile
    private var pendingMediaWakeUntilMs: Long = 0L
    private var lastObservedPlayingState: Boolean? = null
    private var lastObservedSource: String? = null
    private var lastSyncedPipMode: Boolean? = null
    private lateinit var backPressedCallback: OnBackPressedCallback

    private val pipMediaReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != PipManager.ACTION_PIP_MEDIA_CONTROL) return
            val cmd = intent.getStringExtra(PipManager.EXTRA_PIP_COMMAND) ?: return
            PipManager.handlePipMediaAction(applicationContext, cmd)
        }
    }

    private val screenStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    PlaybackStateStore.updateScreenInteractive(false)
                    // Avoid holding an overlay window behind the lockscreen; YMSMediaService owns lockscreen playback.
                    if (OverlayManager.isOverlayShowing()) {
                        MusicOverlayService.stop(applicationContext)
                    }
                    syncWebViewBackgroundTimersForState("screen_off")
                }
                Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
                    PlaybackStateStore.updateScreenInteractive(isDeviceScreenInteractive())
                    syncWebViewBackgroundTimersForState(if (intent.action == Intent.ACTION_USER_PRESENT) "user_present" else "screen_on")
                }
            }
        }
    }

    private val audioBecomingNoisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != AudioManager.ACTION_AUDIO_BECOMING_NOISY) return
            if (YMSMediaService.isRunning) return
            val isPlayingNow = PlaybackStateStore.getState(applicationContext).isPlaying
            if (isPlayingNow) {
                PlaybackStateStore.dispatchCommand(applicationContext, "becoming_noisy", "pause")
            }
            YMSNativePlugin.dispatchBecomingNoisyToJs()
        }
    }

    private val activityPlaybackObserver = object : PlaybackStateStore.StateObserver {
        override fun onUnifiedStateChanged(state: PlaybackStateStore.UnifiedPlaybackState, reason: String) {
            val stateChanged = lastObservedPlayingState != state.isPlaying || lastObservedSource != state.source
            lastObservedPlayingState = state.isPlaying
            lastObservedSource = state.source
            if (reason == "native_exo_tick" && !stateChanged) {
                return
            }
            syncWebViewBackgroundTimersForState("playback_state:$reason")
        }
    }

    private val activityCommandWakeListener = object : PlaybackStateStore.CommandWakeListener {
        override fun onMediaCommandReceived(command: String, source: String) {
            wakeWebViewForMediaCommand(command)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(YMSNativePlugin::class.java)
        super.onCreate(savedInstanceState)
        YMSNativePlugin.handleIncomingIntent(intent)

        PlaybackStateStore.updateActivityLifecycle(
            PlaybackStateStore.ActivityLifecyclePhase.CREATED,
            "activity_created"
        )
        PlaybackStateStore.updateWebViewLifecycle(
            PlaybackStateStore.WebViewLifecyclePhase.INITIALIZING,
            "webview_initializing"
        )
        PlaybackStateStore.updateScreenInteractive(isDeviceScreenInteractive())

        PipManager.attachActivity(this)
        registerPipActionReceiver()
        registerScreenStateReceiver()
        registerBecomingNoisyReceiver()
        setupHardwareBackDispatcher()
        if (!observerRegistered) {
            PlaybackStateStore.addObserver(activityPlaybackObserver)
            observerRegistered = true
        }
        if (!wakeListenerRegistered) {
            PlaybackStateStore.addCommandWakeListener(activityCommandWakeListener)
            wakeListenerRegistered = true
        }
        volumeControlStream = AudioManager.STREAM_MUSIC

        configureWebView()
    }

    private fun setupHardwareBackDispatcher() {
        backPressedCallback = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                YMSNativePlugin.dispatchHardwareBackEvent()
                val wv = try { bridge?.webView } catch (_: Throwable) { null }
                if (wv == null) {
                    handleFallbackHardwareBack()
                    return
                }
                try {
                    wv.evaluateJavascript(
                        "(function(){try{return (typeof window.handleAndroidBack==='function')?!!window.handleAndroidBack():false;}catch(e){return false;}})();"
                    ) { result ->
                        val handled = result?.trim()?.equals("true", ignoreCase = true) == true
                        if (!handled) {
                            mainHandler.post { handleFallbackHardwareBack() }
                        }
                    }
                } catch (_: Throwable) {
                    handleFallbackHardwareBack()
                }
            }
        }
        onBackPressedDispatcher.addCallback(this, backPressedCallback)
    }

    private fun handleFallbackHardwareBack() {
        val wv = try { bridge?.webView } catch (_: Throwable) { null }
        if (wv != null && wv.canGoBack()) {
            wv.goBack()
            return
        }
        if (isBackgroundAudioOrPipActive()) {
            moveTaskToBack(true)
        } else {
            finish()
        }
    }

    private fun configureWebView() {
        val bridgeRef = this.bridge ?: return
        val webView = bridgeRef.webView ?: return
        val settings = webView.settings
        settings.databaseEnabled = true
        settings.allowContentAccess = true
        settings.mediaPlaybackRequiresUserGesture = false
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        if (!webViewListenerAttached) {
            webViewListenerAttached = true
            bridgeRef.addWebViewListener(object : WebViewListener() {
                override fun onPageStarted(view: WebView) {
                    runOnMainThread {
                        if (isFinishing || isDestroyed || view !== bridge?.webView) return@runOnMainThread
                        pageLoaded = false
                        jsConfirmedReady = false
                        webViewTimersSuspended = false
                        webViewPaused = false
                        PlaybackStateStore.updateWebViewLifecycle(
                            PlaybackStateStore.WebViewLifecyclePhase.INITIALIZING,
                            "page_started"
                        )
                    }
                }

                override fun onPageLoaded(view: WebView) {
                    runOnMainThread {
                        if (isFinishing || isDestroyed || view !== bridge?.webView) return@runOnMainThread
                        pageLoaded = true
                        renderRecoveryAttemptsInWindow = 0
                        val actPhase = PlaybackStateStore.getLifecycleSnapshot().activityPhase
                        val isForeground = actPhase == PlaybackStateStore.ActivityLifecyclePhase.RESUMED ||
                            actPhase == PlaybackStateStore.ActivityLifecyclePhase.STARTED
                        val nextPhase = when {
                            webViewTimersSuspended || webViewPaused -> PlaybackStateStore.WebViewLifecyclePhase.SUSPENDED
                            !isForeground && shouldKeepWebViewTimersAliveInBackground() -> PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE
                            jsConfirmedReady && isForeground -> PlaybackStateStore.WebViewLifecyclePhase.READY
                            else -> PlaybackStateStore.WebViewLifecyclePhase.PAGE_LOADED
                        }
                        PlaybackStateStore.updateWebViewLifecycle(nextPhase, "page_loaded")
                        syncWebViewBackgroundTimersForState("page_loaded")
                    }
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    handleWebViewRenderProcessGone(view, detail)
                    return true
                }
            })
        }
    }

    private fun handleWebViewRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail?) {
        val crashed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            detail?.didCrash() == true
        } else {
            false
        }
        val reason = if (crashed) "webview_render_crashed" else "webview_render_reclaimed"
        val cur = PlaybackStateStore.getState(applicationContext)
        val pausedLocalReclaimed = !crashed &&
            cur.source == "local" &&
            NativeLocalAudioEngine.hasLoadedQueue() &&
            YMSMediaService.isRunning
        val keepNativeLocalAlive = (cur.source == "local" &&
            NativeLocalAudioEngine.hasLoadedQueue() &&
            NativeLocalAudioEngine.isPlaying()) || pausedLocalReclaimed

        Logger.warn(TAG, "WebView render process gone ($reason); preserveNativeLocal=$keepNativeLocalAlive")

        cancelIdleSuspend()
        pageLoaded = false
        jsConfirmedReady = false
        webViewTimersSuspended = false
        webViewPaused = false
        PlaybackStateStore.handleWebViewDestroyed(applicationContext, reason)
        MediaControllerManager.disconnect()
        if (!keepNativeLocalAlive) {
            YMSMediaService.stop(applicationContext)
        }
        MusicOverlayService.stop(applicationContext)

        try {
            (view.parent as? ViewGroup)?.removeView(view)
            view.stopLoading()
            view.destroy()
        } catch (_: Throwable) {
            // Keep safe if already detached
        }

        val isForeground = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) && !isFinishing && !isDestroyed
        if (!isForeground) {
            // Never restart WebView silently in background; close stale Activity cleanly for next user launch.
            try {
                finish()
            } catch (_: Throwable) {}
            return
        }

        val nowElapsed = SystemClock.elapsedRealtime()
        if ((nowElapsed - lastRenderRecoveryElapsedMs) > RENDER_RECOVERY_COOLDOWN_MS) {
            renderRecoveryAttemptsInWindow = 0
        }
        if (renderRecoveryAttemptsInWindow < 1) {
            lastRenderRecoveryElapsedMs = nowElapsed
            renderRecoveryAttemptsInWindow += 1
            mainHandler.post {
                if (!isFinishing && !isDestroyed) {
                    recreate()
                }
            }
        } else {
            // Guard against infinite WebView restart loop on repeated crashes
            Logger.error(TAG, "Suppressed repeated WebView recreate to prevent infinite restart loop.", null)
            try {
                finish()
            } catch (_: Throwable) {}
        }
    }

    private fun isDeviceScreenInteractive(): Boolean {
        return try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isInteractive ?: true
        } catch (_: Throwable) {
            true
        }
    }

    private fun runOnMainThread(action: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action()
        } else {
            mainHandler.post {
                if (!isFinishing && !isDestroyed) {
                    action()
                }
            }
        }
    }

    private fun hasValidLoadedWebViewUrl(): Boolean {
        val url = try { this.bridge?.webView?.url } catch (_: Throwable) { null }
        return !url.isNullOrBlank() && !url.equals("about:blank", ignoreCase = true)
    }

    fun confirmWebViewJsReady(reason: String = "js_confirmed_ready"): Boolean {
        var markedReady = false
        val confirmTask = {
            if (!isFinishing && !isDestroyed) {
                val wv = try { this.bridge?.webView } catch (_: Throwable) { null }
                val snap = PlaybackStateStore.getLifecycleSnapshot()
                val isTerminal = snap.webViewPhase == PlaybackStateStore.WebViewLifecyclePhase.DESTROYED ||
                    snap.webViewPhase == PlaybackStateStore.WebViewLifecyclePhase.RENDER_GONE
                val hasPage = pageLoaded || hasValidLoadedWebViewUrl()
                if (wv != null && !isTerminal && hasPage && !webViewTimersSuspended && !webViewPaused) {
                    pageLoaded = true
                    jsConfirmedReady = true
                    val isForeground = snap.activityPhase == PlaybackStateStore.ActivityLifecyclePhase.RESUMED ||
                        snap.activityPhase == PlaybackStateStore.ActivityLifecyclePhase.STARTED
                    if (isForeground) {
                        if (snap.webViewPhase != PlaybackStateStore.WebViewLifecyclePhase.READY) {
                            PlaybackStateStore.updateWebViewLifecycle(
                                PlaybackStateStore.WebViewLifecyclePhase.READY,
                                reason
                            )
                        }
                        markedReady = true
                    } else if (shouldKeepWebViewTimersAliveInBackground()) {
                        if (snap.webViewPhase != PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE) {
                            PlaybackStateStore.updateWebViewLifecycle(
                                PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE,
                                reason
                            )
                        }
                    }
                }
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            confirmTask()
        } else {
            mainHandler.post(confirmTask)
        }
        return markedReady
    }

    fun wakeWebViewForMediaCommand(command: String) {
        val norm = command.lowercase().trim()
        if (norm !in setOf("play", "toggle", "next", "prev", "seek")) return
        pendingMediaWakeUntilMs = SystemClock.elapsedRealtime() + 3500L
        runOnMainThread {
            if (isFinishing || isDestroyed || !PlaybackStateStore.isWebViewAlive()) return@runOnMainThread
            cancelIdleSuspend()
            keepWebViewAlive("media_command:$norm")
            val actPhase = PlaybackStateStore.getLifecycleSnapshot().activityPhase
            val isForeground = actPhase == PlaybackStateStore.ActivityLifecyclePhase.RESUMED ||
                actPhase == PlaybackStateStore.ActivityLifecyclePhase.STARTED
            if (!isForeground && PlaybackStateStore.getLifecycleSnapshot().webViewPhase != PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE) {
                PlaybackStateStore.updateWebViewLifecycle(
                    PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE,
                    "media_command:$norm"
                )
            }
        }
    }

    private fun isBackgroundAudioOrPipActive(): Boolean {
        val inPip = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode
        val cur = PlaybackStateStore.getState(applicationContext)
        val nativeLocalPlaying = cur.source == "local" && NativeLocalAudioEngine.hasLoadedQueue() && NativeLocalAudioEngine.isPlaying()
        val isPlaying = cur.isPlaying || nativeLocalPlaying
        val withinWakeWindow = SystemClock.elapsedRealtime() < pendingMediaWakeUntilMs
        return ((isPlaying || withinWakeWindow) && (PlaybackStateStore.isWebViewAlive() || nativeLocalPlaying)) || inPip
    }

    private fun shouldKeepWebViewTimersAliveInBackground(): Boolean {
        val inPip = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode
        if (inPip) return true
        if (!PlaybackStateStore.isWebViewAlive()) return false
        val cur = PlaybackStateStore.getState(applicationContext)
        val withinWakeWindow = SystemClock.elapsedRealtime() < pendingMediaWakeUntilMs
        // Native ExoPlayer handles local playback independently; only YouTube IFrame needs active WebView timers in background.
        return (cur.source == "youtube" && cur.isPlaying) || withinWakeWindow
    }

    private fun cancelIdleSuspend() {
        suspendGeneration += 1L
        idleSuspendRunnable?.let { mainHandler.removeCallbacks(it) }
        idleSuspendRunnable = null
    }

    private fun syncWebViewBackgroundTimersForState(reason: String = "state_sync") {
        runOnMainThread {
            if (isFinishing || isDestroyed || !PlaybackStateStore.isWebViewAlive()) {
                cancelIdleSuspend()
                return@runOnMainThread
            }
            val snap = PlaybackStateStore.getLifecycleSnapshot()
            val actPhase = snap.activityPhase
            val isActivityInForeground = actPhase == PlaybackStateStore.ActivityLifecyclePhase.RESUMED ||
                actPhase == PlaybackStateStore.ActivityLifecyclePhase.STARTED

            if (isActivityInForeground) {
                cancelIdleSuspend()
                val didResume = keepWebViewAlive(reason)
                val curWvPhase = snap.webViewPhase
                val hasLoadedPage = pageLoaded || hasValidLoadedWebViewUrl()
                val targetPhase = when {
                    !hasLoadedPage -> PlaybackStateStore.WebViewLifecyclePhase.INITIALIZING
                    didResume -> PlaybackStateStore.WebViewLifecyclePhase.RESUMING
                    curWvPhase == PlaybackStateStore.WebViewLifecyclePhase.SUSPENDED ||
                        curWvPhase == PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE ||
                        curWvPhase == PlaybackStateStore.WebViewLifecyclePhase.RESUMING ->
                        if (jsConfirmedReady) PlaybackStateStore.WebViewLifecyclePhase.READY
                        else PlaybackStateStore.WebViewLifecyclePhase.RESUMING
                    curWvPhase == PlaybackStateStore.WebViewLifecyclePhase.READY && jsConfirmedReady ->
                        PlaybackStateStore.WebViewLifecyclePhase.READY
                    else -> PlaybackStateStore.WebViewLifecyclePhase.PAGE_LOADED
                }
                if (curWvPhase != targetPhase) {
                    PlaybackStateStore.updateWebViewLifecycle(targetPhase, reason)
                }
                return@runOnMainThread
            }

            if (shouldKeepWebViewTimersAliveInBackground()) {
                cancelIdleSuspend()
                keepWebViewAlive("background_media_active:$reason")
                if (snap.webViewPhase != PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE) {
                    PlaybackStateStore.updateWebViewLifecycle(
                        PlaybackStateStore.WebViewLifecyclePhase.BACKGROUND_ACTIVE,
                        reason
                    )
                }
                return@runOnMainThread
            }

            // Delay idle timer suspension slightly so JS pause/stop handlers finish persisting state cleanly.
            if (idleSuspendRunnable == null && !(webViewTimersSuspended && webViewPaused)) {
                val scheduledToken = ++suspendGeneration
                val task = Runnable {
                    if (scheduledToken != suspendGeneration) return@Runnable
                    idleSuspendRunnable = null
                    suspendWebViewTimersIfIdle("background_idle_suspended")
                }
                idleSuspendRunnable = task
                mainHandler.postDelayed(task, BACKGROUND_SUSPEND_DELAY_MS)
            }
        }
    }

    private fun registerPipActionReceiver() {
        if (pipReceiverRegistered) return
        try {
            val filter = IntentFilter(PipManager.ACTION_PIP_MEDIA_CONTROL)
            ContextCompat.registerReceiver(
                this,
                pipMediaReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            pipReceiverRegistered = true
        } catch (t: Throwable) {
            Logger.warn(TAG, "Failed to register PiP receiver: ${t.message}")
        }
    }

    private fun unregisterPipActionReceiver() {
        if (!pipReceiverRegistered) return
        try {
            unregisterReceiver(pipMediaReceiver)
        } catch (_: Throwable) {
            // Receiver may already be unregistered
        } finally {
            pipReceiverRegistered = false
        }
    }

    private fun registerScreenStateReceiver() {
        if (screenReceiverRegistered) return
        try {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            ContextCompat.registerReceiver(
                this,
                screenStateReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            screenReceiverRegistered = true
        } catch (t: Throwable) {
            Logger.warn(TAG, "Failed to register screen receiver: ${t.message}")
        }
    }

    private fun unregisterScreenStateReceiver() {
        if (!screenReceiverRegistered) return
        try {
            unregisterReceiver(screenStateReceiver)
        } catch (_: Throwable) {
            // Receiver may already be unregistered
        } finally {
            screenReceiverRegistered = false
        }
    }

    private fun registerBecomingNoisyReceiver() {
        if (noisyReceiverRegistered) return
        try {
            val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
            ContextCompat.registerReceiver(
                this,
                audioBecomingNoisyReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            noisyReceiverRegistered = true
        } catch (t: Throwable) {
            Logger.warn(TAG, "Failed to register ACTION_AUDIO_BECOMING_NOISY receiver: ${t.message}")
        }
    }

    private fun unregisterBecomingNoisyReceiver() {
        if (!noisyReceiverRegistered) return
        try {
            unregisterReceiver(audioBecomingNoisyReceiver)
        } catch (_: Throwable) {
            // Receiver may already be unregistered
        } finally {
            noisyReceiverRegistered = false
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        YMSNativePlugin.handleIncomingIntent(intent)
        PipManager.attachActivity(this)
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            PipManager.shouldAutoEnterOnUserLeaveHint(applicationContext) &&
            !isInPictureInPictureMode
        ) {
            PipManager.enterPip(applicationContext, null)
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        val appVisibleAfterExit = !isInPictureInPictureMode &&
            lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)

        if (isInPictureInPictureMode) {
            cancelIdleSuspend()
            keepWebViewAlive("pip_mode")
        } else if (appVisibleAfterExit) {
            cancelIdleSuspend()
            jsConfirmedReady = false
        }
        syncWebViewPipPresentation(isInPictureInPictureMode)
        PipManager.onActivityPipModeChanged(applicationContext, isInPictureInPictureMode, appVisibleAfterExit)
        syncWebViewBackgroundTimersForState(if (isInPictureInPictureMode) "pip_entered" else "pip_exited")
        if (appVisibleAfterExit) {
            YMSNativePlugin.dispatchAppStateToJs(true)
        }
    }

    override fun onPictureInPictureUiStateChanged(pipState: PictureInPictureUiState) {
        super.onPictureInPictureUiStateChanged(pipState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val stashed = try {
                pipState.isStashed
            } catch (_: Throwable) {
                false
            }
            val transitioning = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                try {
                    pipState.isTransitioningToPip
                } catch (_: Throwable) {
                    false
                }
            } else {
                false
            }
            if (transitioning) {
                cancelIdleSuspend()
                keepWebViewAlive("pip_transition")
                syncWebViewPipPresentation(true)
            }
            PipManager.onActivityPipUiStateChanged(applicationContext, stashed, transitioning)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !isInPictureInPictureMode) {
            PipManager.updateParams(applicationContext, null)
        }
    }

    override fun onStart() {
        super.onStart()
        cancelIdleSuspend()
        PlaybackStateStore.updateActivityLifecycle(
            PlaybackStateStore.ActivityLifecyclePhase.STARTED,
            "activity_started"
        )
        syncWebViewBackgroundTimersForState("activity_started")
    }

    override fun onResume() {
        super.onResume()
        cancelIdleSuspend()
        PlaybackStateStore.updateScreenInteractive(isDeviceScreenInteractive())
        PlaybackStateStore.updateActivityLifecycle(
            PlaybackStateStore.ActivityLifecyclePhase.RESUMED,
            "activity_resumed"
        )
        // Resume WebView only if it was actually suspended, and never mark READY
        // before the page exists and JavaScript confirms UI readiness.
        syncWebViewBackgroundTimersForState("activity_resumed")
        PipManager.attachActivity(this)
        if (PlaybackStateStore.isWebViewAlive()) {
            val inPip = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode
            if (inPip || lastSyncedPipMode == true) {
                syncWebViewPipPresentation(inPip)
            }
        }
        PipManager.onActivityResumed(applicationContext)
        YMSNativePlugin.dispatchAppStateToJs(true)
    }

    override fun onPause() {
        super.onPause()
        jsConfirmedReady = false
        PlaybackStateStore.updateActivityLifecycle(
            PlaybackStateStore.ActivityLifecyclePhase.PAUSED,
            "activity_paused"
        )
        // Keep WebView alive ONLY while YouTube background playback or System PiP requires it.
        syncWebViewBackgroundTimersForState("activity_paused")
    }

    override fun onStop() {
        super.onStop()
        jsConfirmedReady = false
        PlaybackStateStore.updateActivityLifecycle(
            PlaybackStateStore.ActivityLifecyclePhase.STOPPED,
            "activity_stopped"
        )
        syncWebViewBackgroundTimersForState("activity_stopped")
        PipManager.onActivityStopped(applicationContext)
        YMSNativePlugin.dispatchAppStateToJs(false)
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        NativeLocalAudioEngine.trimMemoryCaches(level)
        MediaSessionManager.trimMemoryCaches(level)
        val isGenuinePressure = level in ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW..ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND
        if (isGenuinePressure) {
            YMSNativePlugin.dispatchLowMemoryToJs()
        }
    }

    @Suppress("DEPRECATION")
    override fun onLowMemory() {
        super.onLowMemory()
        NativeLocalAudioEngine.trimMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
        MediaSessionManager.trimMemoryCaches(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
        YMSNativePlugin.dispatchLowMemoryToJs()
    }

    override fun onDestroy() {
        cancelIdleSuspend()
        unregisterPipActionReceiver()
        unregisterScreenStateReceiver()
        unregisterBecomingNoisyReceiver()
        if (observerRegistered) {
            PlaybackStateStore.removeObserver(activityPlaybackObserver)
            observerRegistered = false
        }
        if (wakeListenerRegistered) {
            PlaybackStateStore.removeCommandWakeListener(activityCommandWakeListener)
            wakeListenerRegistered = false
        }
        PipManager.attachActivity(null)

        if (!isChangingConfigurations) {
            val cur = PlaybackStateStore.getState(applicationContext)
            val pausedLocalReclaimed = !isFinishing &&
                cur.source == "local" &&
                NativeLocalAudioEngine.hasLoadedQueue() &&
                YMSMediaService.isRunning
            val keepNativeLocalAlive = (cur.source == "local" &&
                NativeLocalAudioEngine.hasLoadedQueue() &&
                NativeLocalAudioEngine.isPlaying()) || pausedLocalReclaimed

            pageLoaded = false
            jsConfirmedReady = false
            webViewTimersSuspended = false
            webViewPaused = false
            PlaybackStateStore.updateActivityLifecycle(
                PlaybackStateStore.ActivityLifecyclePhase.DESTROYED,
                "activity_destroyed"
            )
            PlaybackStateStore.handleWebViewDestroyed(applicationContext, "activity_destroyed")
            MediaControllerManager.disconnect()
            if (!keepNativeLocalAlive) {
                YMSMediaService.stop(applicationContext)
            }
            MusicOverlayService.stop(applicationContext)
            OverlayManager.releaseLifecycleResources(applicationContext)
        }
        super.onDestroy()
    }

    private fun keepWebViewAlive(reason: String): Boolean {
        if (isFinishing || isDestroyed) return false
        val wv = try { this.bridge?.webView } catch (_: Throwable) { null } ?: return false
        var resumedAny = false
        if (webViewPaused) {
            try {
                wv.onResume()
                webViewPaused = false
                resumedAny = true
            } catch (_: Throwable) {
                Logger.warn(TAG, "keepWebViewAlive onResume warning ($reason)")
            }
        }
        if (webViewTimersSuspended) {
            try {
                wv.resumeTimers()
                webViewTimersSuspended = false
                resumedAny = true
            } catch (_: Throwable) {
                Logger.warn(TAG, "keepWebViewAlive resumeTimers warning ($reason)")
            }
        }
        if (resumedAny) {
            PlaybackStateStore.recordDiag(
                phase = "native_lifecycle",
                event = "webview_resumed_from_suspend",
                detail = "reason=$reason"
            )
        }
        return resumedAny
    }

    private fun suspendWebViewTimersIfIdle(reason: String = "background_idle_suspended") {
        if (isFinishing || isDestroyed) return
        val actPhase = PlaybackStateStore.getLifecycleSnapshot().activityPhase
        val stillBackground = actPhase == PlaybackStateStore.ActivityLifecyclePhase.PAUSED ||
            actPhase == PlaybackStateStore.ActivityLifecyclePhase.STOPPED
        if (!stillBackground || !PlaybackStateStore.isWebViewAlive() || shouldKeepWebViewTimersAliveInBackground()) {
            return
        }
        if (webViewTimersSuspended && webViewPaused) {
            if (PlaybackStateStore.getLifecycleSnapshot().webViewPhase != PlaybackStateStore.WebViewLifecyclePhase.SUSPENDED) {
                PlaybackStateStore.updateWebViewLifecycle(
                    PlaybackStateStore.WebViewLifecyclePhase.SUSPENDED,
                    reason
                )
            }
            return
        }
        try {
            val wv = this.bridge?.webView ?: return
            if (!webViewTimersSuspended) {
                wv.pauseTimers()
                webViewTimersSuspended = true
            }
            if (!webViewPaused) {
                wv.onPause()
                webViewPaused = true
            }
            jsConfirmedReady = false
            PlaybackStateStore.updateWebViewLifecycle(
                PlaybackStateStore.WebViewLifecyclePhase.SUSPENDED,
                reason
            )
            PlaybackStateStore.recordDiag(
                phase = "native_lifecycle",
                event = "webview_suspended_idle",
                detail = "reason=$reason"
            )
        } catch (_: Throwable) {
            // Keep safe on WebView lifecycle edge cases
        }
    }

    private fun syncWebViewPipPresentation(inPip: Boolean) {
        lastSyncedPipMode = inPip
        try {
            val wv = this.bridge?.webView ?: return
            val jsFlag = if (inPip) "true" else "false"
            val script = "(function(){try{if(document&&document.body){document.body.classList.toggle('yms-in-pip',$jsFlag);}if(window.YMSFloatingPiP&&typeof window.YMSFloatingPiP.onNativePipModeChanged==='function'){window.YMSFloatingPiP.onNativePipModeChanged($jsFlag);}}catch(e){}})();"
            wv.post {
                try {
                    wv.evaluateJavascript(script, null)
                } catch (_: Throwable) {}
            }
        } catch (_: Throwable) {}
    }
}
