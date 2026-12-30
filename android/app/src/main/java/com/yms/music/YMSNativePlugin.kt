package com.yms.music

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.database.Cursor
import android.media.MediaMetadataRetriever
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

@CapacitorPlugin(
    name = "YMSNative",
    permissions = [
        Permission(strings = [Manifest.permission.READ_MEDIA_AUDIO], alias = "mediaAudio"),
        Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "legacyAudio"),
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")
    ]
)
class YMSNativePlugin : Plugin() {

    companion object {
        private const val TAG = "YMSNativePlugin"
        private const val PLUGIN_VERSION = "1.3.0"
        private const val CODE_UNSUPPORTED_ANDROID = "UNSUPPORTED_ANDROID_VERSION"

        private const val EVENT_OVERLAY_PERMISSION_CHANGED = "overlayPermissionChanged"
        private const val EVENT_FLOATING_OVERLAY_ACTION = "floatingOverlayAction"
        private const val EVENT_PIP_MODE_CHANGED = "pipModeChanged"
        private const val EVENT_OAUTH_CALLBACK = "oauthCallback"
        private const val EVENT_APP_STATE_CHANGE = "appStateChange"
        private const val EVENT_APP_URL_OPEN = "appUrlOpen"
        private const val EVENT_BACK_BUTTON = "backButtonPressed"
        private const val EVENT_NETWORK_STATUS = "networkStatusChanged"
        private const val EVENT_AUDIO_BECOMING_NOISY = "audioBecomingNoisy"
        private const val EVENT_NATIVE_PLAYBACK_STATE = "nativePlaybackStateChanged"
        private const val EVENT_NATIVE_PLAYBACK_ERROR = "nativePlaybackError"

        private const val OAUTH_CALLBACK_SCHEME = "com.yms.music"
        private const val OAUTH_REVERSE_CLIENT_SCHEME_PREFIX = "com.googleusercontent.apps."
        private const val OAUTH_CALLBACK_PATH = "/oauth2redirect"
        private const val MAX_LRC_BYTES = 512 * 1024
        private const val DEFAULT_SCAN_LIMIT = 200
        private const val MAX_SCAN_LIMIT = 500
        private const val MAX_SAF_DEPTH = 24

        private val AUDIO_EXTENSIONS = setOf(
            "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus",
            "wma", "alac", "aiff", "aif", "ape", "dsf", "dff",
            "webm", "3gp", "amr", "mid", "midi", "mka"
        )

        private val pendingOAuthCallbackUri = AtomicReference<String?>(null)

        @Volatile
        private var activePluginRef: WeakReference<YMSNativePlugin>? = null

        @JvmStatic
        fun handleIncomingIntent(intent: Intent?) {
            if (intent?.action != Intent.ACTION_VIEW) return
            val uri = intent.data ?: return
            val scheme = uri.scheme?.lowercase() ?: return
            val isAllowedScheme = scheme == OAUTH_CALLBACK_SCHEME ||
                scheme.startsWith(OAUTH_REVERSE_CLIENT_SCHEME_PREFIX)
            if (!isAllowedScheme) return
            val raw = uri.toString()
            if (raw.isEmpty() || raw.length > 4096) return

            try {
                activePluginRef?.get()?.dispatchAppUrlOpenToJs(raw)
            } catch (_: Throwable) {}

            val pathOk = uri.path == OAUTH_CALLBACK_PATH ||
                uri.host.equals("oauth2redirect", ignoreCase = true)
            if (!pathOk) return

            pendingOAuthCallbackUri.set(raw)
            try {
                activePluginRef?.get()?.dispatchOAuthCallbackToJs(raw)
            } catch (_: Throwable) {
                // JS will consume via consumePendingOAuthCallback() on load/resume
            }
        }

        @JvmStatic
        fun dispatchAppStateToJs(isActive: Boolean) {
            try {
                activePluginRef?.get()?.emitAppStateChange(isActive)
            } catch (_: Throwable) {}
        }

        @JvmStatic
        fun dispatchHardwareBackEvent() {
            try {
                activePluginRef?.get()?.emitHardwareBackEvent()
            } catch (_: Throwable) {}
        }

        @Volatile
        private var lastBecomingNoisyElapsedMs: Long = 0L

        @JvmStatic
        fun dispatchBecomingNoisyToJs() {
            val now = android.os.SystemClock.elapsedRealtime()
            if ((now - lastBecomingNoisyElapsedMs) < 500L) return
            lastBecomingNoisyElapsedMs = now
            try {
                activePluginRef?.get()?.emitAudioBecomingNoisy()
            } catch (_: Throwable) {}
        }

        @JvmStatic
        fun dispatchLowMemoryToJs() {
            try {
                activePluginRef?.get()?.emitLowMemoryToWebView()
            } catch (_: Throwable) {}
        }
    }

    private data class RawTrackDescriptor(
        val id: String,
        val uri: String,
        val key: String,
        val sourceType: String,
        val fileName: String,
        val displayName: String,
        val title: String,
        val artist: String,
        val album: String,
        val durationMs: Long,
        val size: Long,
        val lastModified: Long,
        val folder: String,
        val folderPath: String,
        val format: String,
        val trackNo: Int,
        val year: String,
        val lrcUri: String?,
        val hasLrc: Boolean,
        val albumId: Long = -1L,
        val coverUri: String? = null
    ) {
        fun toJSObject(): JSObject {
            return JSObject().apply {
                put("id", id)
                put("uri", uri)
                put("contentUri", uri)
                put("key", key)
                put("sourceType", sourceType)
                put("fileName", fileName)
                put("displayName", displayName)
                if (title.isNotBlank()) put("title", title)
                if (artist.isNotBlank()) put("artist", artist)
                if (album.isNotBlank()) put("album", album)
                if (durationMs > 0L) {
                    put("durationMs", durationMs)
                    put("duration", durationMs / 1000.0)
                }
                put("size", size)
                put("lastModified", lastModified)
                put("folder", folder)
                put("folderPath", folderPath)
                put("format", format)
                if (trackNo > 0) put("trackNo", trackNo)
                if (year.isNotBlank()) put("year", year)
                if (!lrcUri.isNullOrBlank()) put("lrcUri", lrcUri)
                put("hasLrc", hasLrc)
                if (albumId > 0L) put("albumId", albumId)
                if (!coverUri.isNullOrBlank()) put("coverUri", coverUri)
            }
        }
    }

    private data class ScanSessionCache(
        val cacheKey: String,
        val tracks: List<RawTrackDescriptor>,
        val treeCount: Int,
        val hasAudioPermission: Boolean,
        val cachedAtMs: Long
    )

    @Volatile
    private var lastScanCache: ScanSessionCache? = null

    private fun getCachedScanIfValid(cacheKey: String, forceRefresh: Boolean, offset: Int): ScanSessionCache? {
        if (forceRefresh || offset == 0) return null
        val cached = lastScanCache ?: return null
        if (cached.cacheKey != cacheKey) return null
        if ((System.currentTimeMillis() - cached.cachedAtMs) > 20_000L) return null
        return cached
    }

    private val scanExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "YmsNativeScanWorker").apply { isDaemon = true }
    }

    private val coverExecutor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
        Thread(runnable, "YmsNativeCoverWorker").apply { isDaemon = true }
    }

    private val translateExecutor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
        Thread(runnable, "YmsNativeTranslateWorker").apply { isDaemon = true }
    }

    @Volatile
    private var awaitingOverlaySettingsResult = false

    @Volatile
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private var unifiedCommandDispatcher: PlaybackStateStore.CommandDispatcher? = null

    @Volatile
    private var nativeEngineEventListener: NativeLocalAudioEngine.EngineEventListener? = null

    override fun load() {
        super.load()
        activePluginRef = WeakReference(this)

        OverlayManager.setActionListener(object : FloatingBubbleController.ActionListener {
            override fun onOverlayAction(action: String, state: FloatingBubbleController.FloatingState) {
                try {
                    val payload = JSObject().apply {
                        put("action", action)
                        put("source", "floating_overlay")
                        put("state", state.toJSObject())
                        put("timestamp", System.currentTimeMillis())
                    }
                    notifyListeners(EVENT_FLOATING_OVERLAY_ACTION, payload, false)
                } catch (err: Throwable) {
                    Logger.warn(TAG, "Failed to emit floatingOverlayAction: ${err.message}")
                }
            }
        })

        PipManager.setListener(object : PipManager.PipListener {
            override fun onPipModeChanged(isInPip: Boolean, reason: String, state: PipManager.PipState) {
                try {
                    val payload = JSObject().apply {
                        put("isInPictureInPictureMode", isInPip)
                        put("active", isInPip)
                        put("reason", reason)
                        put("state", state.toJSObject())
                    }
                    notifyListeners(EVENT_PIP_MODE_CHANGED, payload, false)
                } catch (err: Throwable) {
                    Logger.warn(TAG, "Failed to emit pipModeChanged: ${err.message}")
                }
            }

            override fun onPipUiStateChanged(
                isStashed: Boolean,
                isTransitioningToPip: Boolean,
                state: PipManager.PipState
            ) {
                try {
                    val payload = JSObject().apply {
                        put("isInPictureInPictureMode", state.active)
                        put("active", state.active)
                        put("isStashed", isStashed)
                        put("isTransitioningToPip", isTransitioningToPip)
                        put("reason", "ui_state_changed")
                        put("state", state.toJSObject())
                    }
                    notifyListeners(EVENT_PIP_MODE_CHANGED, payload, false)
                } catch (err: Throwable) {
                    Logger.warn(TAG, "Failed to emit pipUiStateChanged: ${err.message}")
                }
            }

            override fun onPipMediaAction(command: String, state: PipManager.PipState) {
                PlaybackStateStore.dispatchCommand(context.applicationContext, "system_pip", command)
            }
        })

        val dispatcher = object : PlaybackStateStore.CommandDispatcher {
            override fun onDispatchTransportCommand(
                source: String,
                command: String,
                positionSec: Double?,
                state: PlaybackStateStore.UnifiedPlaybackState
            ): Boolean {
                val wvReady = PlaybackStateStore.isWebViewAlive() && bridge?.webView != null
                if (!wvReady || !hasListeners(EVENT_FLOATING_OVERLAY_ACTION)) {
                    return false
                }
                return try {
                    val payload = JSObject().apply {
                        put("action", command)
                        put("source", source)
                        if (state.commandSeq > 0L) {
                            put("seq", state.commandSeq)
                            put("commandSeq", state.commandSeq)
                        }
                        if (positionSec != null) put("position", positionSec)
                        put("state", state.toJSObject())
                        put("timestamp", System.currentTimeMillis())
                    }
                    notifyListeners(EVENT_FLOATING_OVERLAY_ACTION, payload, false)
                    true
                } catch (err: Throwable) {
                    Logger.warn(TAG, "Failed to emit unified command '$command' from $source: ${err.message}")
                    false
                }
            }
        }
        unifiedCommandDispatcher = dispatcher
        PlaybackStateStore.setCommandDispatcher(dispatcher)

        val engineListener = object : NativeLocalAudioEngine.EngineEventListener {
            override fun onNativePlaybackUpdated(snapshot: JSObject, reason: String) {
                try {
                    if (!PlaybackStateStore.isWebViewAlive() || !hasListeners(EVENT_NATIVE_PLAYBACK_STATE)) {
                        return
                    }
                    snapshot.put("available", true)
                    snapshot.put("reason", reason)
                    PlaybackStateStore.recordDiag(
                        phase = "native_plugin_emit",
                        event = reason,
                        detail = "playing=${snapshot.optBoolean("isPlaying", false)} posMs=${snapshot.optLong("positionMs", 0L)}",
                        trackId = snapshot.optString("trackId", ""),
                        trackGeneration = snapshot.optLong("trackGeneration", -1L),
                        queueIndex = snapshot.optInt("queueIndex", -1)
                    )
                    notifyListeners(EVENT_NATIVE_PLAYBACK_STATE, snapshot, false)
                } catch (err: Throwable) {
                    Logger.warn(TAG, "Failed to emit nativePlaybackStateChanged: ${err.message}")
                }
            }

            override fun onNativePlaybackError(errorPayload: JSObject) {
                try {
                    if (!PlaybackStateStore.isWebViewAlive() || !hasListeners(EVENT_NATIVE_PLAYBACK_ERROR)) {
                        return
                    }
                    notifyListeners(EVENT_NATIVE_PLAYBACK_ERROR, errorPayload, false)
                } catch (err: Throwable) {
                    Logger.warn(TAG, "Failed to emit nativePlaybackError: ${err.message}")
                }
            }
        }
        nativeEngineEventListener = engineListener
        NativeLocalAudioEngine.addEventListener(engineListener)

        val appCtx = context.applicationContext
        if (YMSMediaService.isRunning || MediaSessionManager.isSessionActive() || NativeLocalAudioEngine.hasLoadedQueue()) {
            MediaControllerManager.connect(appCtx)
        }

        registerNetworkObserver()
    }

    override fun handleOnResume() {
        super.handleOnResume()
        activePluginRef = WeakReference(this)
        val returningFromOverlay = awaitingOverlaySettingsResult
        awaitingOverlaySettingsResult = false

        try {
            val ctx = context.applicationContext
            if (YMSMediaService.isRunning || MediaSessionManager.isSessionActive() || NativeLocalAudioEngine.hasLoadedQueue()) {
                MediaControllerManager.connect(ctx)
            }
            PlaybackStateStore.recordDiag(
                phase = "native_lifecycle",
                event = "plugin_handle_on_resume",
                detail = "exoCreated=${NativeLocalAudioEngine.isPlayerCreated()} hasQueue=${NativeLocalAudioEngine.hasLoadedQueue()} pendingCmds=${PlaybackStateStore.getPendingCommandCount()}"
            )
            val statusPayload = buildPermissionsPayload(ctx).apply {
                put("overlayShowing", OverlayManager.isOverlayShowing())
                put("overlayStateSnapshot", OverlayManager.getCurrentStateSnapshot(ctx).toJSObject())
                put("pendingMediaCommandCount", PlaybackStateStore.getPendingCommandCount())
                put("returningFromOverlaySettings", returningFromOverlay)
            }
            notifyListeners(EVENT_OVERLAY_PERMISSION_CHANGED, statusPayload, false)
        } catch (err: Throwable) {
            Logger.warn(TAG, "handleOnResume overlay sync warning: ${err.message}")
        }
    }

    override fun handleOnDestroy() {
        unregisterNetworkObserver()
        nativeEngineEventListener?.let {
            NativeLocalAudioEngine.removeEventListener(it)
        }
        nativeEngineEventListener = null
        val isActiveOwner = activePluginRef?.get() === this
        if (isActiveOwner) {
            if (PlaybackStateStore.getLifecycleSnapshot().webViewPhase == PlaybackStateStore.WebViewLifecyclePhase.DESTROYED) {
                PlaybackStateStore.setCommandDispatcher(null)
            }
            unifiedCommandDispatcher = null
            OverlayManager.setActionListener(null)
            PipManager.setListener(null)
            activePluginRef = null
        } else {
            unifiedCommandDispatcher = null
        }
        try {
            scanExecutor.shutdownNow()
        } catch (_: Throwable) {}
        try {
            coverExecutor.shutdownNow()
        } catch (_: Throwable) {}
        try {
            translateExecutor.shutdownNow()
        } catch (_: Throwable) {}
        super.handleOnDestroy()
    }

    // -------------------------------------------------------------------------
    // Static Event Emitters (called from MainActivity / Intent handlers)
    // -------------------------------------------------------------------------

    private fun dispatchOAuthCallbackToJs(rawUrl: String) {
        val payload = JSObject().apply {
            put("hasCallback", true)
            put("url", rawUrl)
            put("timestamp", System.currentTimeMillis())
        }
        notifyListeners(EVENT_OAUTH_CALLBACK, payload, false)
    }

    private fun dispatchAppUrlOpenToJs(rawUrl: String) {
        notifyListeners(EVENT_APP_URL_OPEN, JSObject().apply {
            put("url", rawUrl)
        }, false)
    }

    private fun emitAppStateChange(isActive: Boolean) {
        PlaybackStateStore.recordDiag(
            phase = "native_lifecycle",
            event = "app_state_change",
            detail = "isActive=$isActive"
        )
        notifyListeners(EVENT_APP_STATE_CHANGE, JSObject().apply {
            put("isActive", isActive)
            put("timestamp", System.currentTimeMillis())
        }, false)
    }

    private fun emitHardwareBackEvent() {
        val canGoBack = try {
            bridge?.webView?.canGoBack() == true
        } catch (_: Throwable) {
            false
        }
        notifyListeners(EVENT_BACK_BUTTON, JSObject().apply {
            put("canGoBack", canGoBack)
            put("timestamp", System.currentTimeMillis())
        }, false)
    }

    private fun emitAudioBecomingNoisy() {
        val payload = JSObject().apply {
            put("reason", "AUDIO_BECOMING_NOISY")
            put("timestamp", System.currentTimeMillis())
        }
        notifyListeners(EVENT_AUDIO_BECOMING_NOISY, payload, false)
    }

    private fun emitLowMemoryToWebView() {
        val wv = bridge?.webView ?: return
        wv.post {
            try {
                wv.evaluateJavascript("(function(){try{if(typeof window.onWebViewLowMemory==='function')window.onWebViewLowMemory();}catch(e){}})();", null)
            } catch (_: Throwable) {}
        }
    }

    // -------------------------------------------------------------------------
    // Network Observer & Native Environment Status
    // -------------------------------------------------------------------------

    private fun registerNetworkObserver() {
        if (networkCallback != null) return
        val cm = try {
            context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        } catch (_: Throwable) {
            null
        } ?: return

        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                emitCurrentNetworkStatus(cm)
            }

            override fun onLost(network: Network) {
                emitCurrentNetworkStatus(cm)
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                emitCurrentNetworkStatus(cm)
            }
        }
        try {
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        } catch (t: Throwable) {
            Logger.warn(TAG, "ConnectivityManager.registerDefaultNetworkCallback warning: ${t.message}")
        }
    }

    private fun unregisterNetworkObserver() {
        val cb = networkCallback ?: return
        networkCallback = null
        try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            cm?.unregisterNetworkCallback(cb)
        } catch (_: Throwable) {}
    }

    private fun emitCurrentNetworkStatus(cm: ConnectivityManager) {
        try {
            val status = readNetworkStatusJSObject(cm)
            notifyListeners(EVENT_NETWORK_STATUS, status, false)
        } catch (_: Throwable) {}
    }

    @SuppressLint("MissingPermission")
    private fun readNetworkStatusJSObject(cm: ConnectivityManager?): JSObject {
        if (cm == null) {
            return JSObject().apply {
                put("available", true)
                put("success", true)
                put("connected", true)
                put("connectionType", "unknown")
            }
        }
        return try {
            val activeNet = cm.activeNetwork
            val caps = if (activeNet != null) cm.getNetworkCapabilities(activeNet) else null
            val hasInternet = caps != null && (
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                )
            val connType = when {
                caps == null || !hasInternet -> "none"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "wifi"
                else -> "unknown"
            }
            JSObject().apply {
                put("available", true)
                put("success", true)
                put("connected", hasInternet)
                put("connectionType", connType)
            }
        } catch (_: Throwable) {
            JSObject().apply {
                put("available", true)
                put("success", true)
                put("connected", true)
                put("connectionType", "unknown")
            }
        }
    }

    @PluginMethod
    fun getNetworkStatus(call: PluginCall) {
        val cm = try {
            context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        } catch (_: Throwable) {
            null
        }
        call.resolve(readNetworkStatusJSObject(cm))
    }

    @PluginMethod
    fun getNativeStatus(call: PluginCall) {
        val ctx = context.applicationContext
        val perms = buildPermissionsPayload(ctx)
        val treeCount = countPersistedSafTrees(ctx)
        val res = JSObject().apply {
            put("available", true)
            put("success", true)
            put("implemented", true)
            put("bridgeConnected", true)
            put("pluginVersion", PLUGIN_VERSION)
            put("platform", "android")
            put("packageName", ctx.packageName)
            put("androidSdk", Build.VERSION.SDK_INT)
            put("androidRelease", Build.VERSION.RELEASE ?: "")
            put("model", Build.MODEL ?: "")
            put("manufacturer", Build.MANUFACTURER ?: "")
            put("brand", Build.BRAND ?: "")
            put("isColorOs", perms.optBoolean("isColorOs", false))
            put("colorOsVersion", perms.optString("colorOsVersion", ""))
            put("oemFamily", perms.optString("oemFamily", "aosp"))
            put("hyperOsVersion", perms.optString("hyperOsVersion", ""))
            put("hasAudioPermission", hasAudioReadPermission(ctx))
            put("hasNotificationPermission", hasNotificationPermission(ctx))
            put("notificationChannelEnabled", YMSMediaService.isChannelNotificationEnabled(ctx))
            put("lockscreenVisibilityPublic", YMSMediaService.isLockscreenVisibilityPublic(ctx))
            put("hasOverlayPermission", OverlayManager.hasOverlayPermission(ctx))
            put("canEnterPip", PipManager.canEnterPip(ctx))
            put("overlayShowing", OverlayManager.isOverlayShowing())
            put("pipActive", PipManager.isInPipMode())
            put("mediaServiceRunning", YMSMediaService.isRunning)
            put("mediaSessionActive", MediaSessionManager.isSessionActive())
            put("dynamicIslandStrategy", "standard_media_session_mediastyle")
            put("nativeAudioAvailable", true)
            put("nativeEngineActive", NativeLocalAudioEngine.hasLoadedQueue() && PlaybackStateStore.getState(ctx).source == "local")
            put("nativeIsPlaying", NativeLocalAudioEngine.isPlaying())
            put("eqHardwareSupported", NativeLocalAudioEngine.isEqHardwareSupported())
            put("persistedTreeCount", treeCount)
            put("webViewAlive", PlaybackStateStore.isWebViewAlive())
            put("lifecycle", PlaybackStateStore.getLifecycleSnapshot().toJSObject())
            put("permissions", perms.getJSObject("permissions"))
        }
        call.resolve(res)
    }

    // -------------------------------------------------------------------------
    // Permissions & Android System Settings
    // -------------------------------------------------------------------------

    @PluginMethod
    override fun checkPermissions(call: PluginCall) {
        val ctx = context.applicationContext
        val payload = buildPermissionsPayload(ctx)
        val audioAlias = getAudioPermissionAlias()
        val audioState = if (hasAudioReadPermission(ctx)) PermissionState.GRANTED else PermissionState.PROMPT
        val notifState = if (hasNotificationPermission(ctx)) PermissionState.GRANTED else PermissionState.PROMPT
        payload.put("mediaAudio", if (hasAudioReadPermission(ctx)) PermissionState.GRANTED.toString() else PermissionState.PROMPT.toString())
        payload.put("legacyAudio", if (audioAlias == "legacyAudio") audioState.toString() else PermissionState.GRANTED.toString())
        payload.put("notifications", notifState.toString())
        call.resolve(payload)
    }

    @PluginMethod
    fun requestAudioStoragePermission(call: PluginCall) {
        val ctx = context.applicationContext
        if (hasAudioReadPermission(ctx)) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("granted", true)
                put("state", "granted")
                put("permission", getRequiredAudioPermissionName())
            })
            return
        }
        requestPermissionForAlias(getAudioPermissionAlias(), call, "audioPermissionCallback")
    }

    @PermissionCallback
    fun audioPermissionCallback(call: PluginCall) {
        val ctx = context.applicationContext
        val granted = hasAudioReadPermission(ctx)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", granted)
            put("granted", granted)
            put("state", if (granted) "granted" else "denied")
            put("permission", getRequiredAudioPermissionName())
        })
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        val ctx = context.applicationContext
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || hasNotificationPermission(ctx)) {
            val enabled = hasNotificationPermission(ctx)
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", enabled)
                put("granted", enabled)
                put("state", if (enabled) "granted" else "not_granted")
                put("permission", "POST_NOTIFICATIONS")
            })
            return
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback")
    }

    @PermissionCallback
    fun notificationPermissionCallback(call: PluginCall) {
        val ctx = context.applicationContext
        val granted = hasNotificationPermission(ctx)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", granted)
            put("granted", granted)
            put("state", if (granted) "granted" else "denied")
            put("permission", "POST_NOTIFICATIONS")
        })
    }

    @PluginMethod
    fun requestOverlayPermission(call: PluginCall) {
        val ctx = context.applicationContext
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("granted", true)
                put("state", "granted")
                put("openedSettings", false)
            })
            return
        }
        if (OverlayManager.hasOverlayPermission(ctx)) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("granted", true)
                put("state", "granted")
                put("openedSettings", false)
                put("permissions", buildPermissionsPayload(ctx).getJSObject("permissions"))
            })
            return
        }

        val intents = buildOverlaySettingsCandidates(ctx)
        for (intent in intents) {
            if (canResolveIntent(ctx, intent)) {
                try {
                    awaitingOverlaySettingsResult = true
                    startActivityForResult(call, intent, "overlaySettingsCallback")
                    return
                } catch (t: Throwable) {
                    Logger.warn(TAG, "Overlay settings candidate failed: ${t.message}")
                }
            }
        }
        awaitingOverlaySettingsResult = false
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", false)
            put("granted", false)
            put("state", "not_granted")
            put("openedSettings", false)
            put("code", "SETTINGS_UNAVAILABLE")
            put("message", "Không thể mở màn hình Cài đặt Hiển thị trên ứng dụng khác.")
        })
    }

    @ActivityCallback
    @Suppress("UNUSED_PARAMETER")
    fun overlaySettingsCallback(call: PluginCall, result: ActivityResult) {
        awaitingOverlaySettingsResult = false
        val ctx = context.applicationContext
        val granted = OverlayManager.hasOverlayPermission(ctx)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("granted", granted)
            put("state", if (granted) "granted" else "not_granted")
            put("openedSettings", true)
            put("permissions", buildPermissionsPayload(ctx).getJSObject("permissions"))
        })
    }

    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        val opened = launchFirstResolvableActivity(listOf(buildAppDetailsIntent(context.applicationContext)))
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", opened)
            put("opened", opened)
            if (!opened) put("code", "SETTINGS_UNAVAILABLE")
        })
    }

    @PluginMethod
    fun openBatterySettings(call: PluginCall) {
        val ctx = context.applicationContext
        val candidates = listOf(
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
            buildAppDetailsIntent(ctx)
        )
        val opened = launchFirstResolvableActivity(candidates)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", opened)
            put("opened", opened)
            if (!opened) put("code", "SETTINGS_UNAVAILABLE")
        })
    }

    @PluginMethod
    fun openBackgroundSettings(call: PluginCall) {
        val ctx = context.applicationContext
        val candidates = mutableListOf<Intent>()
        // ColorOS / OPPO / OnePlus OxygenOS background & battery settings
        candidates.add(Intent().apply {
            setClassName("com.oplus.battery", "com.oplus.powermanager.fuelgaue.PowerControlActivity")
        })
        candidates.add(Intent().apply {
            setClassName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity")
        })
        candidates.add(Intent().apply {
            setClassName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity")
        })
        candidates.add(Intent().apply {
            setClassName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity")
        })
        // Xiaomi / Redmi / POCO HyperOS / MIUI autostart settings
        candidates.add(Intent().apply {
            setClassName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")
        })
        // vivo / iQOO background power settings
        candidates.add(Intent().apply {
            setClassName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity")
        })
        // Standard Android App Details (works on Pixel AOSP, Samsung One UI, Motorola)
        candidates.add(buildAppDetailsIntent(ctx))

        val opened = launchFirstResolvableActivity(candidates)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", opened)
            put("opened", opened)
            if (!opened) put("code", "SETTINGS_UNAVAILABLE")
        })
    }

    // -------------------------------------------------------------------------
    // Floating Overlay
    // -------------------------------------------------------------------------

    @PluginMethod
    fun startFloating(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("code", CODE_UNSUPPORTED_ANDROID)
                put("message", "Floating Overlay requires Android 6.0+.")
            })
            return
        }
        val ctx = context.applicationContext
        PlaybackStateStore.updateFromJSObject(ctx, call.data, "start_floating")
        val prev = OverlayManager.loadPersistedState(ctx)
        val next = FloatingBubbleController.FloatingState.fromJSObject(call.data, prev).copy(
            active = true,
            lastAction = "start",
            updatedAt = System.currentTimeMillis()
        )
        val op = MusicOverlayService.startOrUpdate(ctx, next, MusicOverlayService.ACTION_START_OVERLAY)
        call.resolve(buildOverlayOpResponse(ctx, op))
    }

    @PluginMethod
    fun updateFloating(call: PluginCall) {
        val ctx = context.applicationContext
        PlaybackStateStore.updateFromJSObject(ctx, call.data, "update_floating")
        val prev = OverlayManager.loadPersistedState(ctx)
        val next = FloatingBubbleController.FloatingState.fromJSObject(call.data, prev).copy(
            active = OverlayManager.isOverlayShowing() || MusicOverlayService.isRunning,
            updatedAt = System.currentTimeMillis()
        )
        val op = if (MusicOverlayService.isRunning || OverlayManager.isOverlayShowing()) {
            MusicOverlayService.startOrUpdate(ctx, next, MusicOverlayService.ACTION_UPDATE_OVERLAY)
        } else {
            OverlayManager.savePersistedState(ctx, next)
            OverlayManager.OverlayOpResult(true, "STATE_SAVED", "Overlay state saved while inactive.", false)
        }
        call.resolve(buildOverlayOpResponse(ctx, op))
    }

    @PluginMethod
    fun stopFloating(call: PluginCall) {
        val ctx = context.applicationContext
        MusicOverlayService.stop(ctx)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("active", false)
            put("showing", false)
            put("code", "STOPPED")
            put("message", "Floating Overlay stopped.")
        })
    }

    @PluginMethod
    fun getOverlayState(call: PluginCall) {
        val ctx = context.applicationContext
        val snap = OverlayManager.getCurrentStateSnapshot(ctx)
        val res = snap.toJSObject().apply {
            put("available", true)
            put("success", true)
            put("showing", OverlayManager.isOverlayShowing())
            put("serviceRunning", MusicOverlayService.isRunning)
            put("permissionGranted", OverlayManager.hasOverlayPermission(ctx))
            put("lastError", OverlayManager.getLastWindowError())
        }
        call.resolve(res)
    }

    // -------------------------------------------------------------------------
    // Picture-in-Picture
    // -------------------------------------------------------------------------

    @PluginMethod
    fun enterPiP(call: PluginCall) {
        val ctx = context.applicationContext
        PlaybackStateStore.updateFromJSObject(ctx, call.data, "enter_pip")
        val op = PipManager.enterPip(ctx, call.data)
        val state = PipManager.getStateSnapshot()
        call.resolve(state.toJSObject().apply {
            put("available", true)
            put("success", op.success)
            put("code", op.code)
            put("message", op.message)
            put("active", op.active)
            put("isInPictureInPictureMode", op.active)
            put("supported", op.supported)
        })
    }

    @PluginMethod
    fun updatePiP(call: PluginCall) {
        val ctx = context.applicationContext
        PlaybackStateStore.updateFromJSObject(ctx, call.data, "update_pip")
        val op = PipManager.updateParams(ctx, call.data)
        val state = PipManager.getStateSnapshot()
        call.resolve(state.toJSObject().apply {
            put("available", true)
            put("success", op.success)
            put("code", op.code)
            put("message", op.message)
            put("active", op.active)
            put("isInPictureInPictureMode", op.active)
            put("supported", op.supported)
        })
    }

    @PluginMethod
    fun getPipState(call: PluginCall) {
        val ctx = context.applicationContext
        val state = PipManager.getStateSnapshot()
        val inPip = PipManager.isInPipMode()
        call.resolve(state.toJSObject().apply {
            put("available", true)
            put("success", true)
            put("supported", PipManager.hasPipSystemFeature(ctx))
            put("canEnterPip", PipManager.canEnterPip(ctx))
            put("active", inPip)
            put("isInPictureInPictureMode", inPip)
        })
    }

    // -------------------------------------------------------------------------
    // Unified Playback State, Foreground Media Service & MediaSession Controls
    // -------------------------------------------------------------------------

    @PluginMethod
    fun syncUnifiedPlaybackState(call: PluginCall) {
        val ctx = context.applicationContext
        val reason = call.getString("reason") ?: "js_unified_sync"
        val outcome = PlaybackStateStore.updateFromJSObjectWithStatus(ctx, call.data, reason)
        val next = outcome.state
        if (YMSMediaService.isRunning || MediaSessionManager.isSessionActive()) {
            MediaControllerManager.connect(ctx)
        }
        val payload = if (NativeLocalAudioEngine.hasLoadedQueue() && next.source == "local") {
            NativeLocalAudioEngine.getSnapshotJSObject(ctx)
        } else {
            next.toJSObject()
        }
        call.resolve(payload.apply {
            put("available", true)
            put("success", true)
            put("accepted", outcome.accepted)
            if (outcome.rejectedReason.isNotBlank()) put("rejectedReason", outcome.rejectedReason)
            put("mediaServiceRunning", YMSMediaService.isRunning)
            put("mediaSessionActive", MediaSessionManager.isSessionActive())
        })
    }

    @PluginMethod
    fun getUnifiedPlaybackState(call: PluginCall) {
        val ctx = context.applicationContext
        val state = PlaybackStateStore.getState(ctx)
        if (YMSMediaService.isRunning || MediaSessionManager.isSessionActive() || NativeLocalAudioEngine.hasLoadedQueue()) {
            MediaControllerManager.connect(ctx)
        }
        val basePayload = if (NativeLocalAudioEngine.hasLoadedQueue() && state.source == "local") {
            NativeLocalAudioEngine.getSnapshotJSObject(ctx, includeQueue = true)
        } else {
            state.toJSObject()
        }
        call.resolve(basePayload.apply {
            put("available", true)
            put("success", true)
            put("mediaServiceRunning", YMSMediaService.isRunning)
            put("mediaSessionActive", MediaSessionManager.isSessionActive())
            put("lifecycle", PlaybackStateStore.getLifecycleSnapshot().toJSObject())
            put("controller", MediaControllerManager.getSnapshot())
        })
    }

    @PluginMethod
    fun startMediaService(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("code", CODE_UNSUPPORTED_ANDROID)
                put("message", "Foreground MediaService requires Android 8.0+.")
                put("running", false)
            })
            return
        }
        val ctx = context.applicationContext
        val state = PlaybackStateStore.updateFromJSObject(ctx, call.data, "start_media_service")
        val op = YMSMediaService.startOrUpdate(ctx, state, YMSMediaService.ACTION_START_SERVICE)
        if (op.success) {
            MediaControllerManager.connect(ctx)
        }
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", op.success)
            put("code", op.code)
            put("message", op.message)
            put("running", op.running)
            put("state", PlaybackStateStore.getState(ctx).toJSObject())
        })
    }

    @PluginMethod
    fun updateMediaState(call: PluginCall) {
        val ctx = context.applicationContext
        val state = PlaybackStateStore.updateFromJSObject(ctx, call.data, "update_media_state")
        val op = when {
            YMSMediaService.isRunning -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    // Already running: YMSMediaService.startOrUpdate updates in-process without spawning an Intent.
                    YMSMediaService.startOrUpdate(ctx, state, YMSMediaService.ACTION_UPDATE_MEDIA)
                } else {
                    YMSMediaService.MediaServiceOpResult(false, CODE_UNSUPPORTED_ANDROID, "Requires Android 8.0+", false)
                }
            }
            state.isPlaying -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    YMSMediaService.startOrUpdate(ctx, state, YMSMediaService.ACTION_START_SERVICE).also {
                        if (it.success) MediaControllerManager.connect(ctx)
                    }
                } else {
                    YMSMediaService.MediaServiceOpResult(false, CODE_UNSUPPORTED_ANDROID, "Requires Android 8.0+", false)
                }
            }
            else -> {
                YMSMediaService.MediaServiceOpResult(true, "STATE_SYNCED", "Unified playback state synchronized.", false)
            }
        }
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", op.success)
            put("code", op.code)
            put("message", op.message)
            put("running", op.running)
            put("state", state.toJSObject())
        })
    }

    @PluginMethod
    fun stopMediaService(call: PluginCall) {
        val ctx = context.applicationContext
        MediaControllerManager.disconnect()
        YMSMediaService.stop(ctx)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("running", false)
            put("code", "STOPPED")
            put("message", "YMSMediaService stopped.")
        })
    }

    @PluginMethod
    fun getMediaServiceStatus(call: PluginCall) {
        val ctx = context.applicationContext
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("running", YMSMediaService.isRunning)
            put("sessionActive", MediaSessionManager.isSessionActive())
            put("lastError", YMSMediaService.lastServiceError)
            put("pendingCommandCount", PlaybackStateStore.getPendingCommandCount())
            put("controller", MediaControllerManager.getSnapshot())
            put("state", PlaybackStateStore.getState(ctx).toJSObject())
        })
    }

    @PluginMethod
    fun consumePendingMediaCommands(call: PluginCall) {
        val commands = PlaybackStateStore.drainPendingCommands()
        val arr = JSArray()
        for (cmd in commands) {
            arr.put(cmd.toJSObject())
        }
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("count", commands.size)
            put("commands", arr)
        })
    }

    @PluginMethod
    fun sendMediaCommand(call: PluginCall) {
        val rawCmd = call.getString("command") ?: call.getString("action") ?: ""
        if (rawCmd.isBlank()) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("code", "INVALID_COMMAND")
                put("message", "Missing media command.")
            })
            return
        }
        val seekMs: Long? = when {
            call.data.has("positionMs") -> call.data.optLong("positionMs", 0L).coerceAtLeast(0L)
            call.data.has("position") -> (call.data.optDouble("position", 0.0) * 1000.0).toLong().coerceAtLeast(0L)
            else -> null
        }
        val dispatched = MediaControllerManager.dispatchCommand(context.applicationContext, rawCmd, seekMs)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", dispatched)
            put("command", rawCmd)
            put("dispatched", dispatched)
        })
    }

    @PluginMethod
    fun nativeLoadQueueAndPlay(call: PluginCall) {
        val ctx = context.applicationContext
        val items = parseNativeTrackItems(call.data.optJSONArray("items"))
        if (items.isEmpty()) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("code", "EMPTY_QUEUE")
                put("message", "No valid native audio URIs in queue.")
            })
            return
        }
        val currentIndex = (call.getInt("currentIndex") ?: 0).coerceIn(0, items.lastIndex)
        val startPositionMs = when {
            call.data.has("startPositionMs") -> call.data.optLong("startPositionMs", 0L).coerceAtLeast(0L)
            call.data.has("startPosition") -> (call.data.optDouble("startPosition", 0.0) * 1000.0).toLong().coerceAtLeast(0L)
            else -> 0L
        }
        val playWhenReady = call.getBoolean("playWhenReady", true) ?: true
        val shuffleEnabled = call.getBoolean("shuffleEnabled", false) ?: false
        val repeatMode = (call.getInt("repeatMode") ?: 0).coerceIn(0, 2)
        val signature = call.getString("queueSignature") ?: ""
        val playlistId = call.getString("playlistId") ?: ""
        val queueTitle = call.getString("queueTitle") ?: ""
        val eqEnabledArg: Boolean? = if (call.data.has("eqEnabled")) call.data.optBoolean("eqEnabled", false) else null
        val eqGainsArg = parseEqGainsArray(call.data.optJSONArray("eqGains"))
        val sleepMode = call.getString("sleepTimerMode")

        val ok = NativeLocalAudioEngine.loadQueueAndPlay(
            context = ctx,
            items = items,
            startIndex = currentIndex,
            startPositionMs = startPositionMs,
            playWhenReady = playWhenReady,
            shuffle = shuffleEnabled,
            repeatMode = repeatMode,
            signature = signature,
            eqEnabled = eqEnabledArg,
            eqGainsDb = eqGainsArg,
            playlistId = playlistId,
            queueTitle = queueTitle
        )
        if (!sleepMode.isNullOrBlank()) {
            NativeLocalAudioEngine.setSleepTimer(ctx, sleepMode)
        }
        MediaControllerManager.connect(ctx)

        call.resolve(NativeLocalAudioEngine.getSnapshotJSObject(ctx, includeQueue = true).apply {
            put("available", true)
            put("success", ok)
        })
    }

    @PluginMethod
    fun nativePlayIndex(call: PluginCall) {
        val ctx = context.applicationContext
        val index = call.getInt("index") ?: -1
        val startPositionMs = when {
            call.data.has("startPositionMs") -> call.data.optLong("startPositionMs", 0L).coerceAtLeast(0L)
            call.data.has("startPosition") -> (call.data.optDouble("startPosition", 0.0) * 1000.0).toLong().coerceAtLeast(0L)
            else -> 0L
        }
        val playWhenReady = call.getBoolean("playWhenReady", true) ?: true
        val ok = NativeLocalAudioEngine.playIndex(ctx, index, startPositionMs, playWhenReady)
        if (ok) {
            MediaControllerManager.connect(ctx)
        }
        call.resolve(NativeLocalAudioEngine.getSnapshotJSObject(ctx, includeQueue = false).apply {
            put("available", true)
            put("success", ok)
        })
    }

    @PluginMethod
    fun nativeUpdateQueue(call: PluginCall) {
        val ctx = context.applicationContext
        val items = parseNativeTrackItems(call.data.optJSONArray("items"))
        val currentIndex = call.getInt("currentIndex") ?: 0
        val signature = call.getString("queueSignature") ?: ""
        NativeLocalAudioEngine.updateQueue(ctx, items, currentIndex, signature)
        call.resolve(NativeLocalAudioEngine.getSnapshotJSObject(ctx, includeQueue = true).apply {
            put("available", true)
            put("success", true)
        })
    }

    @PluginMethod
    fun nativeSetPlaybackModes(call: PluginCall) {
        val ctx = context.applicationContext
        val shuffleEnabled = call.getBoolean("shuffleEnabled", false) ?: false
        val repeatMode = (call.getInt("repeatMode") ?: 0).coerceIn(0, 2)
        NativeLocalAudioEngine.setPlaybackModes(ctx, shuffleEnabled, repeatMode)
        call.resolve(NativeLocalAudioEngine.getSnapshotJSObject(ctx, includeQueue = false).apply {
            put("available", true)
            put("success", true)
        })
    }

    @PluginMethod
    fun nativeSyncEqualizer(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        val gains = parseEqGainsArray(call.data.optJSONArray("gains"))
        NativeLocalAudioEngine.syncEqualizer(enabled, gains)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("eqHardwareSupported", NativeLocalAudioEngine.isEqHardwareSupported())
        })
    }

    @PluginMethod
    fun nativeSetSleepTimer(call: PluginCall) {
        val ctx = context.applicationContext
        val mode = call.getString("mode") ?: "off"
        NativeLocalAudioEngine.setSleepTimer(ctx, mode)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("sleepTimerMode", mode.trim().lowercase().ifBlank { "off" })
        })
    }

    @PluginMethod
    fun nativeSwitchToExternalSource(call: PluginCall) {
        val ctx = context.applicationContext
        val targetSource = call.getString("source") ?: "youtube"
        NativeLocalAudioEngine.pauseForExternalSourceSwitch(ctx, targetSource)
        call.resolve(NativeLocalAudioEngine.getSnapshotJSObject(ctx, includeQueue = false).apply {
            put("available", true)
            put("success", true)
            put("targetSource", targetSource)
        })
    }

    @PluginMethod
    fun nativeGetPlaybackSnapshot(call: PluginCall) {
        val ctx = context.applicationContext
        val correlationId = call.getString("correlationId") ?: ""
        val reason = call.getString("reason") ?: "snapshot_poll"
        if (YMSMediaService.isRunning || MediaSessionManager.isSessionActive() || NativeLocalAudioEngine.hasLoadedQueue()) {
            MediaControllerManager.connect(ctx)
        }
        val snap = NativeLocalAudioEngine.getSnapshotJSObject(ctx, includeQueue = true).apply {
            put("available", true)
            put("success", true)
            put("mediaServiceRunning", YMSMediaService.isRunning)
            put("mediaSessionActive", MediaSessionManager.isSessionActive())
            put("lifecycle", PlaybackStateStore.getLifecycleSnapshot().toJSObject())
            put("controller", MediaControllerManager.getSnapshot())
        }
        PlaybackStateStore.recordDiag(
            phase = "step_b_native_snapshot",
            event = reason,
            correlationId = correlationId,
            detail = "playing=${snap.optBoolean("isPlaying", false)} exoCreated=${snap.optBoolean("exoCreated", false)} posMs=${snap.optLong("positionMs", 0L)}",
            trackId = snap.optString("trackId", ""),
            trackGeneration = snap.optLong("trackGeneration", -1L),
            queueIndex = snap.optInt("queueIndex", -1)
        )
        call.resolve(snap)
    }

    @PluginMethod
    fun setDiagnosticsEnabled(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        PlaybackStateStore.setDiagnosticsEnabled(enabled)
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("enabled", PlaybackStateStore.isDiagnosticsEnabled())
        })
    }

    @PluginMethod
    fun getDiagnosticLogs(call: PluginCall) {
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("enabled", PlaybackStateStore.isDiagnosticsEnabled())
            put("logs", PlaybackStateStore.getDiagnosticLogsJSArray())
        })
    }

    @PluginMethod
    fun clearDiagnosticLogs(call: PluginCall) {
        PlaybackStateStore.clearDiagnosticLogs()
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
        })
    }

    private fun parseNativeTrackItems(arr: org.json.JSONArray?): List<NativeLocalAudioEngine.NativeTrackItem> {
        if (arr == null || arr.length() == 0) return emptyList()
        val list = ArrayList<NativeLocalAudioEngine.NativeTrackItem>(arr.length())
        for (i in 0 until arr.length()) {
            val rawObj = arr.optJSONObject(i) ?: continue
            val jsObj = try {
                JSObject.fromJSONObject(rawObj)
            } catch (_: Throwable) {
                null
            }
            val parsed = NativeLocalAudioEngine.NativeTrackItem.fromJSObject(jsObj)
            if (parsed != null) {
                list.add(parsed)
            }
        }
        return list
    }

    private fun parseEqGainsArray(arr: org.json.JSONArray?): FloatArray? {
        if (arr == null || arr.length() != 10) return null
        val out = FloatArray(10)
        for (i in 0 until 10) {
            val v = arr.optDouble(i, 0.0)
            out[i] = if (v.isFinite()) v.toFloat().coerceIn(-12f, 12f) else 0f
        }
        return out
    }

    // -------------------------------------------------------------------------
    // Local Music Library (MediaStore, SAF Folders/Files, Lazy Metadata/Cover/Lyrics)
    // -------------------------------------------------------------------------

    @PluginMethod
    fun hasPersistedMusicAccess(call: PluginCall) {
        val ctx = context.applicationContext
        val treeCount = countPersistedSafTrees(ctx)
        val hasAudio = hasAudioReadPermission(ctx)
        val hasSaf = treeCount > 0
        call.resolve(JSObject().apply {
            put("available", true)
            put("success", true)
            put("granted", hasSaf || hasAudio)
            put("hasSafAccess", hasSaf)
            put("treeCount", treeCount)
            put("hasAudioPermission", hasAudio)
        })
    }

    @PluginMethod
    fun scanMediaStore(call: PluginCall) {
        val ctx = context.applicationContext
        val offset = (call.getInt("offset") ?: 0).coerceAtLeast(0)
        val limit = (call.getInt("limit") ?: DEFAULT_SCAN_LIMIT).coerceIn(1, MAX_SCAN_LIMIT)
        if (!hasAudioReadPermission(ctx)) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("denied", true)
                put("hasAudioPermission", false)
                put("sourceType", "mediastore")
                put("durationUnit", "ms")
                put("tracks", JSArray())
                put("count", 0)
                put("total", 0)
                put("offset", offset)
                put("limit", limit)
                put("hasMore", false)
                put("nextOffset", offset)
            })
            return
        }

        val forceRefresh = call.getBoolean("refresh") ?: false
        val cacheKey = "mediastore:granted"
        scanExecutor.execute {
            try {
                val cached = getCachedScanIfValid(cacheKey, forceRefresh, offset)
                val allTracks = cached?.tracks ?: queryMediaStoreDescriptors(ctx)
                val treeCnt = cached?.treeCount ?: countPersistedSafTrees(ctx)
                if (cached == null) {
                    lastScanCache = ScanSessionCache(
                        cacheKey = cacheKey,
                        tracks = allTracks,
                        treeCount = treeCnt,
                        hasAudioPermission = true,
                        cachedAtMs = System.currentTimeMillis()
                    )
                }
                val page = buildPaginatedResponse(
                    allTracks = allTracks,
                    offset = offset,
                    limit = limit,
                    sourceType = "mediastore",
                    treeCount = treeCnt,
                    hasAudioPermission = true
                )
                call.resolve(page)
            } catch (t: Throwable) {
                Logger.error(TAG, "scanMediaStore failed", t)
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("code", "MEDIASTORE_SCAN_ERROR")
                    put("message", t.message ?: "MediaStore scan failed.")
                    put("tracks", JSArray())
                    put("count", 0)
                    put("total", 0)
                    put("offset", offset)
                    put("limit", limit)
                    put("hasMore", false)
                    put("nextOffset", offset)
                })
            }
        }
    }

    @PluginMethod
    fun scanSafLibraries(call: PluginCall) {
        val ctx = context.applicationContext
        val offset = (call.getInt("offset") ?: 0).coerceAtLeast(0)
        val limit = (call.getInt("limit") ?: DEFAULT_SCAN_LIMIT).coerceIn(1, MAX_SCAN_LIMIT)
        val filterTreeUri = call.getString("treeUri")?.trim()
        val forceRefresh = call.getBoolean("refresh") ?: false
        val cacheKey = "saf:${filterTreeUri ?: ""}"

        scanExecutor.execute {
            try {
                val cached = getCachedScanIfValid(cacheKey, forceRefresh, offset)
                val allTracks: List<RawTrackDescriptor>
                val activeTreeCount: Int
                val hasAudioPerm: Boolean

                if (cached != null) {
                    allTracks = cached.tracks
                    activeTreeCount = cached.treeCount
                    hasAudioPerm = cached.hasAudioPermission
                } else {
                    val persisted = ctx.contentResolver.persistedUriPermissions
                        .filter { it.isReadPermission }
                        .filter { perm ->
                            filterTreeUri.isNullOrBlank() || perm.uri.toString() == filterTreeUri
                        }

                    val collected = mutableListOf<RawTrackDescriptor>()
                    val seenKeys = HashSet<String>()
                    var treeCountTmp = 0

                    for (perm in persisted) {
                        val uriStr = perm.uri.toString()
                        if (!uriStr.startsWith("content://")) continue
                        if (isTreeUri(perm.uri)) {
                            treeCountTmp++
                            val treeTracks = walkSafTreeLightweight(ctx, perm.uri)
                            for (t in treeTracks) {
                                if (seenKeys.add(t.key)) collected.add(t)
                            }
                        } else {
                            val single = buildDescriptorFromSingleContentUri(ctx, perm.uri, "saf_file")
                            if (single != null && seenKeys.add(single.key)) {
                                collected.add(single)
                            }
                        }
                    }

                    collected.sortWith(compareBy({ it.folderPath.lowercase() }, { it.fileName.lowercase() }))
                    allTracks = collected
                    activeTreeCount = treeCountTmp
                    hasAudioPerm = hasAudioReadPermission(ctx)
                    lastScanCache = ScanSessionCache(
                        cacheKey = cacheKey,
                        tracks = allTracks,
                        treeCount = activeTreeCount,
                        hasAudioPermission = hasAudioPerm,
                        cachedAtMs = System.currentTimeMillis()
                    )
                }

                val page = buildPaginatedResponse(
                    allTracks = allTracks,
                    offset = offset,
                    limit = limit,
                    sourceType = "saf",
                    treeCount = activeTreeCount,
                    hasAudioPermission = hasAudioPerm
                )
                call.resolve(page)
            } catch (t: Throwable) {
                Logger.error(TAG, "scanSafLibraries failed", t)
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("code", "SAF_SCAN_ERROR")
                    put("message", t.message ?: "SAF scan failed.")
                    put("tracks", JSArray())
                    put("count", 0)
                    put("total", 0)
                    put("offset", offset)
                    put("limit", limit)
                    put("hasMore", false)
                    put("nextOffset", offset)
                })
            }
        }
    }

    @PluginMethod
    fun scanAllMusic(call: PluginCall) {
        val ctx = context.applicationContext
        val offset = (call.getInt("offset") ?: 0).coerceAtLeast(0)
        val limit = (call.getInt("limit") ?: DEFAULT_SCAN_LIMIT).coerceIn(1, MAX_SCAN_LIMIT)
        val hasAudioPerm = hasAudioReadPermission(ctx)
        val forceRefresh = call.getBoolean("refresh") ?: false
        val cacheKey = "all:$hasAudioPerm"

        scanExecutor.execute {
            try {
                val cached = getCachedScanIfValid(cacheKey, forceRefresh, offset)
                val allTracks: List<RawTrackDescriptor>
                val treeCount: Int

                if (cached != null) {
                    allTracks = cached.tracks
                    treeCount = cached.treeCount
                } else {
                    val combined = mutableListOf<RawTrackDescriptor>()
                    val seenKeys = HashSet<String>()
                    val seenPhysical = HashSet<String>()
                    var treeCountTmp = 0

                    // 1. Persisted SAF trees & files first (user explicitly granted folders/files)
                    val persisted = ctx.contentResolver.persistedUriPermissions.filter { it.isReadPermission }
                    for (perm in persisted) {
                        if (isTreeUri(perm.uri)) {
                            treeCountTmp++
                            for (t in walkSafTreeLightweight(ctx, perm.uri)) {
                                val sig = "${t.fileName.lowercase()}::${t.size}"
                                if (seenKeys.add(t.key) && (t.size <= 0L || seenPhysical.add(sig))) {
                                    combined.add(t)
                                }
                            }
                        } else {
                            val single = buildDescriptorFromSingleContentUri(ctx, perm.uri, "saf_file")
                            if (single != null) {
                                val sig = "${single.fileName.lowercase()}::${single.size}"
                                if (seenKeys.add(single.key) && (single.size <= 0L || seenPhysical.add(sig))) {
                                    combined.add(single)
                                }
                            }
                        }
                    }

                    // 2. MediaStore if READ_MEDIA_AUDIO / READ_EXTERNAL_STORAGE is granted
                    if (hasAudioPerm) {
                        for (t in queryMediaStoreDescriptors(ctx)) {
                            val sig = "${t.fileName.lowercase()}::${t.size}"
                            if (seenKeys.add(t.key) && (t.size <= 0L || seenPhysical.add(sig))) {
                                combined.add(t)
                            }
                        }
                    }

                    combined.sortWith(compareBy({ it.folder.lowercase() }, { it.fileName.lowercase() }))
                    allTracks = combined
                    treeCount = treeCountTmp
                    lastScanCache = ScanSessionCache(
                        cacheKey = cacheKey,
                        tracks = allTracks,
                        treeCount = treeCount,
                        hasAudioPermission = hasAudioPerm,
                        cachedAtMs = System.currentTimeMillis()
                    )
                }

                val page = buildPaginatedResponse(
                    allTracks = allTracks,
                    offset = offset,
                    limit = limit,
                    sourceType = "all",
                    treeCount = treeCount,
                    hasAudioPermission = hasAudioPerm
                )
                call.resolve(page)
            } catch (t: Throwable) {
                Logger.error(TAG, "scanAllMusic failed", t)
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("code", "ALL_SCAN_ERROR")
                    put("message", t.message ?: "Unified library scan failed.")
                    put("tracks", JSArray())
                    put("count", 0)
                    put("total", 0)
                    put("offset", offset)
                    put("limit", limit)
                    put("hasMore", false)
                    put("nextOffset", offset)
                })
            }
        }
    }

    @PluginMethod
    fun pickMusicFolder(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
            )
        }
        try {
            startActivityForResult(call, intent, "safFolderCallback")
        } catch (t: Throwable) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("cancelled", true)
                put("code", "SAF_PICKER_UNAVAILABLE")
                put("message", t.message ?: "Unable to launch SAF folder picker.")
            })
        }
    }

    @ActivityCallback
    fun safFolderCallback(call: PluginCall, result: ActivityResult) {
        val data = result.data
        val treeUri = data?.data
        if (result.resultCode != Activity.RESULT_OK || treeUri == null) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("cancelled", true)
                put("tracks", JSArray())
                put("count", 0)
            })
            return
        }

        val ctx = context.applicationContext
        val takeFlags = (data.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .let { if (it == 0) Intent.FLAG_GRANT_READ_URI_PERMISSION else it }
        try {
            ctx.contentResolver.takePersistableUriPermission(treeUri, takeFlags)
        } catch (t: Throwable) {
            Logger.warn(TAG, "takePersistableUriPermission warning for tree: ${t.message}")
        }

        val offset = (call.getInt("offset") ?: 0).coerceAtLeast(0)
        val limit = (call.getInt("limit") ?: DEFAULT_SCAN_LIMIT).coerceIn(1, MAX_SCAN_LIMIT)

        scanExecutor.execute {
            try {
                lastScanCache = null
                val tracks = walkSafTreeLightweight(ctx, treeUri)
                lastScanCache = ScanSessionCache(
                    cacheKey = "saf:${treeUri}",
                    tracks = tracks,
                    treeCount = countPersistedSafTrees(ctx),
                    hasAudioPermission = hasAudioReadPermission(ctx),
                    cachedAtMs = System.currentTimeMillis()
                )
                val page = buildPaginatedResponse(
                    allTracks = tracks,
                    offset = offset,
                    limit = limit,
                    sourceType = "saf",
                    treeCount = countPersistedSafTrees(ctx),
                    hasAudioPermission = hasAudioReadPermission(ctx)
                ).apply {
                    put("cancelled", false)
                    put("treeUri", treeUri.toString())
                }
                call.resolve(page)
            } catch (t: Throwable) {
                Logger.error(TAG, "safFolderCallback scan failed", t)
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("cancelled", false)
                    put("code", "SAF_FOLDER_SCAN_ERROR")
                    put("message", t.message ?: "Failed to index selected folder.")
                    put("tracks", JSArray())
                    put("count", 0)
                })
            }
        }
    }

    @PluginMethod
    fun pickMusicFiles(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "audio/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            putExtra(
                Intent.EXTRA_MIME_TYPES,
                arrayOf(
                    "audio/*",
                    "application/ogg",
                    "application/x-flac"
                )
            )
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
            )
        }
        try {
            startActivityForResult(call, intent, "safFilesCallback")
        } catch (t: Throwable) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("cancelled", true)
                put("code", "SAF_FILE_PICKER_UNAVAILABLE")
                put("message", t.message ?: "Unable to launch audio file picker.")
            })
        }
    }

    @ActivityCallback
    fun safFilesCallback(call: PluginCall, result: ActivityResult) {
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("cancelled", true)
                put("tracks", JSArray())
                put("count", 0)
            })
            return
        }

        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }

        if (uris.isEmpty()) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("cancelled", true)
                put("tracks", JSArray())
                put("count", 0)
            })
            return
        }

        val ctx = context.applicationContext
        val takeFlags = (data.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .let { if (it == 0) Intent.FLAG_GRANT_READ_URI_PERMISSION else it }

        scanExecutor.execute {
            lastScanCache = null
            val descriptors = mutableListOf<RawTrackDescriptor>()
            val seen = HashSet<String>()
            for (uri in uris) {
                try {
                    ctx.contentResolver.takePersistableUriPermission(uri, takeFlags)
                } catch (_: Throwable) {}
                val desc = buildDescriptorFromSingleContentUri(ctx, uri, "saf_file")
                if (desc != null && seen.add(desc.key)) {
                    descriptors.add(desc)
                }
            }
            val arr = JSArray()
            for (d in descriptors) arr.put(d.toJSObject())
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("cancelled", false)
                put("sourceType", "saf_file")
                put("durationUnit", "ms")
                put("tracks", arr)
                put("count", descriptors.size)
                put("total", descriptors.size)
                put("hasMore", false)
            })
        }
    }

    @PluginMethod
    fun getTrackCover(call: PluginCall) {
        val uriStr = call.getString("uri")?.trim() ?: ""
        val coverUriStr = call.getString("coverUri")?.trim() ?: ""
        val sourceType = call.getString("sourceType")?.trim() ?: ""
        val albumId = call.data.optLong("albumId", -1L)
        val maxDim = (call.getInt("maxDim") ?: 1024).coerceIn(64, 1440)

        val hasTrackUri = uriStr.startsWith("content://", ignoreCase = true) || uriStr.startsWith("file://", ignoreCase = true)
        val hasCoverUri = coverUriStr.startsWith("content://", ignoreCase = true) || coverUriStr.startsWith("file://", ignoreCase = true)
        if (!hasTrackUri && !hasCoverUri && albumId <= 0L) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("hasCover", false)
                put("dataUrl", "")
                put("code", "INVALID_URI")
            })
            return
        }

        val ctx = context.applicationContext
        coverExecutor.execute {
            try {
                val res = YmsArtworkExtractor.extractCoverResult(
                    ctx = ctx,
                    trackUriStr = uriStr,
                    coverUriStr = coverUriStr.ifBlank { null },
                    albumId = albumId,
                    sourceType = sourceType,
                    maxDim = maxDim
                )
                if (res == null || res.jpegBytes.isEmpty()) {
                    call.resolve(JSObject().apply {
                        put("available", true)
                        put("success", true)
                        put("hasCover", false)
                        put("dataUrl", "")
                    })
                    return@execute
                }
                val b64 = Base64.encodeToString(res.jpegBytes, Base64.NO_WRAP)
                val dataUrl = "data:image/jpeg;base64,$b64"
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", true)
                    put("hasCover", true)
                    put("coverSource", res.coverSource)
                    put("coverHash", res.coverHash)
                    put("mimeType", "image/jpeg")
                    put("dataUrl", dataUrl)
                })
            } catch (t: Throwable) {
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("hasCover", false)
                    put("dataUrl", "")
                    put("message", t.message ?: "Cover decode failed.")
                })
            }
        }
    }

    private fun sanitizeNativeMetaTag(raw: String?, kind: String = "text"): String {
        val cleaned = (raw ?: "")
            .replace('\u0000', ',')
            .replace(Regex("[\\r\\n\\t\\x00-\\x1F\\x7F]+"), " ")
            .replace(Regex("\\s{2,}"), " ")
            .trim()
            .trim(',')
            .trim()
        if (cleaned.isEmpty()) return ""
        val lower = cleaned.lowercase()
        val commonPlaceholders = setOf(
            "<unknown>", "[unknown]", "(unknown)", "null", "undefined", "n/a", "none"
        )
        if (lower in commonPlaceholders) return ""
        return when (kind) {
            "artist" -> {
                val artistPlaceholders = setOf(
                    "unknown", "unknown artist", "nghệ sĩ chưa biết", "nghe si chua biet",
                    "artist", "ca sĩ", "ca si", "nghệ sĩ", "nghe si", "various"
                )
                if (lower in artistPlaceholders) "" else cleaned
            }
            "album" -> {
                val albumPlaceholders = setOf(
                    "unknown", "unknown album", "album chưa biết", "album chua biet", "album"
                )
                if (lower in albumPlaceholders) "" else cleaned
            }
            "genre" -> {
                val genrePlaceholders = setOf(
                    "unknown", "chưa phân loại", "chua phan loai"
                )
                if (lower in genrePlaceholders) "" else cleaned
            }
            else -> if (lower == "unknown title") "" else cleaned
        }
    }

    private fun extractTrackMetadataJSObject(ctx: Context, uriStr: String): JSObject {
        if (!uriStr.startsWith("content://", ignoreCase = true)) {
            return JSObject().apply {
                put("available", true)
                put("success", false)
                put("uri", uriStr)
                put("code", "INVALID_URI")
            }
        }
        val uri = try { Uri.parse(uriStr) } catch (_: Throwable) { null }
        if (uri == null) {
            return JSObject().apply {
                put("available", true)
                put("success", false)
                put("uri", uriStr)
                put("code", "INVALID_URI")
            }
        }

        val mmr = MediaMetadataRetriever()
        return try {
            mmr.setDataSource(ctx, uri)
            val title = sanitizeNativeMetaTag(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE), "title")
            val primaryArtist = sanitizeNativeMetaTag(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST), "artist")
            val albumArtist = sanitizeNativeMetaTag(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST), "artist")
            val artist = primaryArtist.ifEmpty { albumArtist }
            val album = sanitizeNativeMetaTag(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM), "album")
            val genre = sanitizeNativeMetaTag(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_GENRE), "genre")
            val year = sanitizeNativeMetaTag(mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_YEAR), "text")
            val trackRaw = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_CD_TRACK_NUMBER)?.trim() ?: ""
            val trackNo = trackRaw.substringBefore('/').toIntOrNull()?.coerceAtLeast(0) ?: 0
            val durationMs = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
            val bitrateBps = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE)?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
            val bitrateKbps = if (bitrateBps > 0L) (bitrateBps / 1000L).toInt() else 0
            // METADATA_KEY_SAMPLERATE = 38, METADATA_KEY_BITS_PER_SAMPLE = 39 (Android 12+)
            val sampleRate = mmr.extractMetadata(38)?.toIntOrNull()?.coerceAtLeast(0) ?: 0
            val bitDepth = mmr.extractMetadata(39)?.toIntOrNull()?.coerceAtLeast(0) ?: 0

            JSObject().apply {
                put("available", true)
                put("success", true)
                put("uri", uriStr)
                if (title.isNotEmpty()) put("title", title)
                if (artist.isNotEmpty()) put("artist", artist)
                if (albumArtist.isNotEmpty()) put("albumArtist", albumArtist)
                if (album.isNotEmpty()) put("album", album)
                if (genre.isNotEmpty()) put("genre", genre)
                if (year.isNotEmpty()) put("year", year)
                if (trackNo > 0) put("trackNo", trackNo)
                if (durationMs > 0L) {
                    put("durationMs", durationMs)
                    put("duration", durationMs / 1000.0)
                }
                if (bitrateKbps > 0) put("bitrate", bitrateKbps)
                if (sampleRate > 0) put("sampleRate", sampleRate)
                if (bitDepth > 0) put("bitDepth", bitDepth)
            }
        } catch (t: Throwable) {
            JSObject().apply {
                put("available", true)
                put("success", false)
                put("uri", uriStr)
                put("code", "METADATA_READ_ERROR")
                put("message", t.message ?: "Failed to read track metadata.")
            }
        } finally {
            try { mmr.release() } catch (_: Throwable) {}
        }
    }

    @PluginMethod
    fun getTrackMetadata(call: PluginCall) {
        val uriStr = call.getString("uri")?.trim() ?: ""
        if (!uriStr.startsWith("content://", ignoreCase = true)) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("code", "INVALID_URI")
            })
            return
        }
        val ctx = context.applicationContext
        scanExecutor.execute {
            call.resolve(extractTrackMetadataJSObject(ctx, uriStr))
        }
    }

    @PluginMethod
    fun getTrackMetadataBatch(call: PluginCall) {
        val rawUris = call.getArray("uris")
        if (rawUris == null || rawUris.length() == 0) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("items", JSArray())
            })
            return
        }
        val uriList = mutableListOf<String>()
        val maxItems = minOf(rawUris.length(), 40)
        for (i in 0 until maxItems) {
            val u = rawUris.optString(i, "")?.trim() ?: ""
            if (u.startsWith("content://", ignoreCase = true)) {
                uriList.add(u)
            }
        }
        val ctx = context.applicationContext
        scanExecutor.execute {
            val items = JSArray()
            for (u in uriList) {
                items.put(extractTrackMetadataJSObject(ctx, u))
            }
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("items", items)
                put("count", items.length())
            })
        }
    }

    @PluginMethod
    fun getTrackLyrics(call: PluginCall) {
        val lrcUriStr = call.getString("lrcUri")?.trim() ?: ""
        if (!lrcUriStr.startsWith("content://", ignoreCase = true)) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("lrcText", "")
                put("code", "NO_LRC_URI")
            })
            return
        }
        val ctx = context.applicationContext
        scanExecutor.execute {
            val lrcUri = try { Uri.parse(lrcUriStr) } catch (_: Throwable) { null }
            if (lrcUri == null) {
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("lrcText", "")
                })
                return@execute
            }

            try {
                val text = readSmallTextFromContentUri(ctx, lrcUri, MAX_LRC_BYTES)
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", !text.isNullOrBlank())
                    put("lrcUri", lrcUriStr)
                    put("lrcText", text ?: "")
                })
            } catch (t: Throwable) {
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("lrcText", "")
                    put("message", t.message ?: "Failed to read LRC file.")
                })
            }
        }
    }

    // -------------------------------------------------------------------------
    // Google OAuth Authorization Code + PKCE (Chrome Custom Tabs)
    // -------------------------------------------------------------------------

    @PluginMethod
    fun openExternalAuthUrl(call: PluginCall) {
        val rawUrl = call.getString("url")?.trim() ?: ""
        if (rawUrl.isEmpty() || rawUrl.length > 4096) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("launched", false)
                put("code", "INVALID_AUTH_URL")
                put("message", "Empty or oversized OAuth URL.")
            })
            return
        }
        val uri = try { Uri.parse(rawUrl) } catch (_: Throwable) { null }
        val scheme = uri?.scheme?.lowercase() ?: ""
        val host = uri?.host?.lowercase() ?: ""
        val allowedHost = host == "accounts.google.com" || host.endsWith(".google.com")
        if (uri == null || scheme != "https" || !allowedHost) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("launched", false)
                put("code", "UNTRUSTED_AUTH_HOST")
                put("message", "OAuth URL must use https and a trusted Google domain.")
            })
            return
        }

        val act = activity
        if (act == null || act.isFinishing || act.isDestroyed) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("launched", false)
                put("code", "ACTIVITY_UNAVAILABLE")
                put("message", "MainActivity unavailable to launch external browser.")
            })
            return
        }

        act.runOnUiThread {
            try {
                val customTabPkg = findCustomTabsPackage(act)
                var launchedBackend = "external_browser"
                var launchedPkg = ""

                if (!customTabPkg.isNullOrBlank()) {
                    try {
                        val colorParams = CustomTabColorSchemeParams.Builder()
                            .setToolbarColor(0xFF140C1F.toInt())
                            .setNavigationBarColor(0xFF140C1F.toInt())
                            .build()
                        val customTabsIntent = CustomTabsIntent.Builder()
                            .setShowTitle(true)
                            .setUrlBarHidingEnabled(true)
                            .setDefaultColorSchemeParams(colorParams)
                            .build()
                        customTabsIntent.intent.apply {
                            setPackage(customTabPkg)
                            addCategory(Intent.CATEGORY_BROWSABLE)
                        }
                        customTabsIntent.launchUrl(act, uri)
                        launchedBackend = "custom_tabs"
                        launchedPkg = customTabPkg
                    } catch (ctErr: Throwable) {
                        Logger.warn(TAG, "CustomTabs launch failed ($customTabPkg), falling back to external browser: ${ctErr.message}")
                        val fallback = Intent(Intent.ACTION_VIEW, uri).apply {
                            addCategory(Intent.CATEGORY_BROWSABLE)
                        }
                        act.startActivity(fallback)
                        launchedBackend = "external_browser"
                        launchedPkg = ""
                    }
                } else {
                    val fallback = Intent(Intent.ACTION_VIEW, uri).apply {
                        addCategory(Intent.CATEGORY_BROWSABLE)
                    }
                    act.startActivity(fallback)
                    launchedBackend = "external_browser"
                }

                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", true)
                    put("launched", true)
                    put("backend", launchedBackend)
                    put("packageName", launchedPkg)
                })
            } catch (t: Throwable) {
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("launched", false)
                    put("code", "OAUTH_LAUNCH_ERROR")
                    put("message", t.message ?: "Unable to open Chrome Custom Tabs or external browser for OAuth.")
                })
            }
        }
    }

    @PluginMethod
    fun consumePendingOAuthCallback(call: PluginCall) {
        val raw = pendingOAuthCallbackUri.getAndSet(null)
        if (raw.isNullOrBlank()) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("hasCallback", false)
                put("url", "")
            })
        } else {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", true)
                put("hasCallback", true)
                put("url", raw)
            })
        }
    }

    @PluginMethod
    fun translateLyrics(call: PluginCall) {
        val rawLines = call.getArray("lines")
        val targetLangRaw = (call.getString("targetLang") ?: "vi").trim()
        val sourceLangRaw = (call.getString("sourceLang") ?: "auto").trim()
        val targetLang = if (targetLangRaw.matches(Regex("^[a-zA-Z]{2,3}(-[a-zA-Z]{2,4})?$"))) targetLangRaw else "vi"
        val sourceLang = if (sourceLangRaw.equals("auto", ignoreCase = true) || sourceLangRaw.matches(Regex("^[a-zA-Z]{2,3}(-[a-zA-Z]{2,4})?$"))) sourceLangRaw else "auto"

        if (rawLines == null || rawLines.length() == 0) {
            call.resolve(JSObject().apply {
                put("available", true)
                put("success", false)
                put("provider", "none")
                put("translations", JSArray())
                put("error", "Empty input lines")
            })
            return
        }

        val maxBatch = minOf(rawLines.length(), 24)
        val cleanLines = ArrayList<String>(maxBatch)
        for (i in 0 until maxBatch) {
            val cleaned = (rawLines.optString(i, "") ?: "")
                .replace('\r', ' ')
                .replace('\n', ' ')
                .replace(Regex("\\s+"), " ")
                .trim()
            cleanLines.add(cleaned)
        }

        translateExecutor.execute {
            try {
                val googleResult = requestGoogleTranslateBatch(cleanLines, sourceLang, targetLang)
                if (googleResult != null && googleResult.any { it.isNotBlank() }) {
                    val outArr = JSArray()
                    for (line in googleResult) outArr.put(line)
                    call.resolve(JSObject().apply {
                        put("available", true)
                        put("success", true)
                        put("provider", "google")
                        put("translations", outArr)
                    })
                    return@execute
                }

                val myMemoryResult = requestMyMemoryTranslateBatch(cleanLines, sourceLang, targetLang)
                if (myMemoryResult != null && myMemoryResult.any { it.isNotBlank() }) {
                    val outArr = JSArray()
                    for (line in myMemoryResult) outArr.put(line)
                    call.resolve(JSObject().apply {
                        put("available", true)
                        put("success", true)
                        put("provider", "mymemory")
                        put("translations", outArr)
                    })
                    return@execute
                }

                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("provider", "none")
                    put("translations", JSArray())
                    put("error", "All translation providers failed")
                })
            } catch (t: Throwable) {
                Logger.warn(TAG, "translateLyrics failed: ${t.message}")
                call.resolve(JSObject().apply {
                    put("available", true)
                    put("success", false)
                    put("provider", "none")
                    put("translations", JSArray())
                    put("error", t.message ?: "Translation error")
                })
            }
        }
    }

    private fun readHttpStream(stream: java.io.InputStream?): String {
        if (stream == null) return ""
        BufferedReader(InputStreamReader(stream, StandardCharsets.UTF_8)).use { reader ->
            val sb = StringBuilder()
            val buf = CharArray(2048)
            var n: Int
            while (reader.read(buf).also { n = it } != -1) {
                sb.append(buf, 0, n)
                if (sb.length > 262144) break
            }
            return sb.toString()
        }
    }

    private fun parseGoogleTranslateJson(rawJson: String, expectedCount: Int): List<String>? {
        val root = JSONArray(rawJson)
        val segs = root.optJSONArray(0) ?: return null
        val combined = StringBuilder()
        for (i in 0 until segs.length()) {
            val seg = segs.optJSONArray(i) ?: continue
            combined.append(seg.optString(0, ""))
        }
        val split = combined.toString().replace("\r\n", "\n").split("\n")
        if (split.isEmpty()) return null
        val out = ArrayList<String>(expectedCount)
        for (i in 0 until expectedCount) {
            out.add(if (i < split.size) split[i].trim() else "")
        }
        return if (out.any { it.isNotBlank() }) out else null
    }

    private fun requestGoogleTranslateBatch(
        lines: List<String>,
        sourceLang: String,
        targetLang: String
    ): List<String>? {
        val joined = lines.joinToString("\n")
        if (joined.isBlank()) return null

        val endpoint = "https://translate.googleapis.com/translate_a/single" +
            "?client=gtx&sl=${URLEncoder.encode(sourceLang, "UTF-8")}" +
            "&tl=${URLEncoder.encode(targetLang, "UTF-8")}&dt=t"
        val bodyBytes = ("q=" + URLEncoder.encode(joined, "UTF-8")).toByteArray(StandardCharsets.UTF_8)

        var conn: HttpURLConnection? = null
        try {
            conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 8000
                readTimeout = 8000
                setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
                setRequestProperty("Accept", "application/json,text/plain,*/*")
                setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")
                setFixedLengthStreamingMode(bodyBytes.size)
            }
            conn.outputStream.use { it.write(bodyBytes) }
            val code = conn.responseCode
            if (code in 200..299) {
                val body = readHttpStream(conn.inputStream)
                if (body.startsWith("[")) {
                    val parsed = parseGoogleTranslateJson(body, lines.size)
                    if (parsed != null) return parsed
                }
            }
        } catch (t: Throwable) {
            Logger.warn(TAG, "Google POST translate error: ${t.message}")
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) {}
        }

        // Secondary Google GET attempt in case POST is rejected by proxy/network
        if (joined.length <= 1400) {
            var getConn: HttpURLConnection? = null
            try {
                val getUrl = "$endpoint&q=${URLEncoder.encode(joined, "UTF-8")}"
                getConn = (URL(getUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 7000
                    readTimeout = 7000
                    setRequestProperty("Accept", "application/json,text/plain,*/*")
                    setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")
                }
                val code = getConn.responseCode
                if (code in 200..299) {
                    val body = readHttpStream(getConn.inputStream)
                    if (body.startsWith("[")) {
                        return parseGoogleTranslateJson(body, lines.size)
                    }
                }
            } catch (t: Throwable) {
                Logger.warn(TAG, "Google GET translate error: ${t.message}")
            } finally {
                try { getConn?.disconnect() } catch (_: Throwable) {}
            }
        }

        return null
    }

    private fun requestMyMemorySingleLine(text: String, langPair: String): String {
        val clean = text.trim()
        if (clean.isEmpty()) return ""
        val url = "https://api.mymemory.translated.net/get?q=${URLEncoder.encode(clean, "UTF-8")}&langpair=${URLEncoder.encode(langPair, "UTF-8")}"
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 6000
                readTimeout = 6000
                setRequestProperty("Accept", "application/json")
            }
            if (conn.responseCode in 200..299) {
                val raw = readHttpStream(conn.inputStream)
                val obj = JSONObject(raw)
                val dataObj = obj.optJSONObject("responseData")
                val translated = (dataObj?.optString("translatedText", "") ?: "").trim()
                if (translated.isNotEmpty() && !translated.contains("MYMEMORY WARNING", ignoreCase = true)) {
                    translated
                } else ""
            } else ""
        } catch (_: Throwable) {
            ""
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) {}
        }
    }

    private fun requestMyMemoryTranslateBatch(
        lines: List<String>,
        sourceLang: String,
        targetLang: String
    ): List<String>? {
        val src = if (sourceLang.equals("auto", ignoreCase = true) || sourceLang.isBlank()) "en" else sourceLang
        val langPair = "$src|$targetLang"
        val out = ArrayList<String>(lines.size)
        var anyTranslated = false
        for (line in lines) {
            if (line.isBlank()) {
                out.add("")
                continue
            }
            val translated = requestMyMemorySingleLine(line, langPair)
            if (translated.isNotBlank()) anyTranslated = true
            out.add(translated)
        }
        return if (anyTranslated) out else null
    }

    // -------------------------------------------------------------------------
    // Internal Helpers: Library Scanning (Zero-Copy, Non-Blocking, No Eager MMR)
    // -------------------------------------------------------------------------

    private fun buildPaginatedResponse(
        allTracks: List<RawTrackDescriptor>,
        offset: Int,
        limit: Int,
        sourceType: String,
        treeCount: Int,
        hasAudioPermission: Boolean
    ): JSObject {
        val total = allTracks.size
        val safeOffset = offset.coerceIn(0, total)
        val end = (safeOffset + limit).coerceAtMost(total)
        val arr = JSArray()
        for (i in safeOffset until end) {
            arr.put(allTracks[i].toJSObject())
        }
        val hasMore = end < total
        return JSObject().apply {
            put("available", true)
            put("success", true)
            put("denied", false)
            put("sourceType", sourceType)
            put("durationUnit", "ms")
            put("tracks", arr)
            put("count", end - safeOffset)
            put("total", total)
            put("offset", safeOffset)
            put("limit", limit)
            put("hasMore", hasMore)
            put("nextOffset", end)
            put("treeCount", treeCount)
            put("hasAudioPermission", hasAudioPermission)
        }
    }

    private fun queryMediaStoreDescriptors(ctx: Context): List<RawTrackDescriptor> {
        val out = mutableListOf<RawTrackDescriptor>()
        val projection = mutableListOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.TITLE,
            MediaStore.Audio.Media.ARTIST,
            MediaStore.Audio.Media.ALBUM,
            MediaStore.Audio.Media.ALBUM_ID,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.TRACK,
            MediaStore.Audio.Media.YEAR
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            projection.add(MediaStore.Audio.Media.RELATIVE_PATH)
        } else {
            @Suppress("DEPRECATION")
            projection.add(MediaStore.Audio.Media.DATA)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            projection.add("album_artist")
        }

        val selection = "(${MediaStore.Audio.Media.IS_MUSIC} != 0 OR ${MediaStore.Audio.Media.DURATION} >= 1000)"
        val sortOrder = "${MediaStore.Audio.Media.TITLE} ASC, ${MediaStore.Audio.Media._ID} ASC"

        var cursor: Cursor? = null
        try {
            cursor = ctx.contentResolver.query(
                MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                projection.toTypedArray(),
                selection,
                null,
                sortOrder
            )
            if (cursor == null) return out

            val idxId = cursor.getColumnIndex(MediaStore.Audio.Media._ID)
            val idxName = cursor.getColumnIndex(MediaStore.Audio.Media.DISPLAY_NAME)
            val idxTitle = cursor.getColumnIndex(MediaStore.Audio.Media.TITLE)
            val idxArtist = cursor.getColumnIndex(MediaStore.Audio.Media.ARTIST)
            val idxAlbumArtist = cursor.getColumnIndex("album_artist")
            val idxAlbum = cursor.getColumnIndex(MediaStore.Audio.Media.ALBUM)
            val idxAlbumId = cursor.getColumnIndex(MediaStore.Audio.Media.ALBUM_ID)
            val idxDur = cursor.getColumnIndex(MediaStore.Audio.Media.DURATION)
            val idxSize = cursor.getColumnIndex(MediaStore.Audio.Media.SIZE)
            val idxMod = cursor.getColumnIndex(MediaStore.Audio.Media.DATE_MODIFIED)
            val idxTrack = cursor.getColumnIndex(MediaStore.Audio.Media.TRACK)
            val idxYear = cursor.getColumnIndex(MediaStore.Audio.Media.YEAR)
            val idxRelPath = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cursor.getColumnIndex(MediaStore.Audio.Media.RELATIVE_PATH)
            } else {
                @Suppress("DEPRECATION")
                cursor.getColumnIndex(MediaStore.Audio.Media.DATA)
            }

            while (cursor.moveToNext()) {
                if (idxId < 0) continue
                val id = cursor.getLong(idxId)
                val uri = Uri.withAppendedPath(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id.toString()).toString()
                val rawName = if (idxName >= 0) cursor.getString(idxName) ?: "" else ""
                val title = if (idxTitle >= 0) sanitizeNativeMetaTag(cursor.getString(idxTitle), "title") else ""
                val artistPrimary = if (idxArtist >= 0) sanitizeNativeMetaTag(cursor.getString(idxArtist), "artist") else ""
                val albumArtist = if (idxAlbumArtist >= 0) sanitizeNativeMetaTag(cursor.getString(idxAlbumArtist), "artist") else ""
                val artist = artistPrimary.ifEmpty { albumArtist }
                val album = if (idxAlbum >= 0) sanitizeNativeMetaTag(cursor.getString(idxAlbum), "album") else ""
                val albumId = if (idxAlbumId >= 0) cursor.getLong(idxAlbumId).coerceAtLeast(-1L) else -1L
                val durationMs = if (idxDur >= 0) cursor.getLong(idxDur).coerceAtLeast(0L) else 0L
                val size = if (idxSize >= 0) cursor.getLong(idxSize).coerceAtLeast(0L) else 0L
                val modSec = if (idxMod >= 0) cursor.getLong(idxMod).coerceAtLeast(0L) else 0L
                val trackRaw = if (idxTrack >= 0) cursor.getInt(idxTrack) else 0
                val trackNo = if (trackRaw > 1000) trackRaw % 1000 else trackRaw.coerceAtLeast(0)
                val yearInt = if (idxYear >= 0) cursor.getInt(idxYear) else 0
                val year = if (yearInt > 0) yearInt.toString() else ""
                val rawPath = if (idxRelPath >= 0) (cursor.getString(idxRelPath) ?: "") else ""

                val fileName = rawName.ifBlank {
                    title.ifBlank { "track_$id" } + ".mp3"
                }
                val folderPath = normalizeMediaFolderPath(rawPath)
                val folderName = folderPath.trimEnd('/').substringAfterLast('/', "MediaStore").ifBlank { "MediaStore" }
                val ext = fileName.substringAfterLast('.', "AUDIO").uppercase()

                out.add(
                    RawTrackDescriptor(
                        id = id.toString(),
                        uri = uri,
                        key = uri,
                        sourceType = "mediastore",
                        fileName = fileName,
                        displayName = fileName,
                        title = title,
                        artist = artist,
                        album = album,
                        durationMs = durationMs,
                        size = size,
                        lastModified = modSec * 1000L,
                        folder = folderName,
                        folderPath = folderPath.ifBlank { folderName },
                        format = ext,
                        trackNo = trackNo,
                        year = year,
                        lrcUri = null,
                        hasLrc = false,
                        albumId = albumId,
                        coverUri = null
                    )
                )
            }
        } finally {
            try { cursor?.close() } catch (_: Throwable) {}
        }
        return out
    }

    private fun normalizeMediaFolderPath(rawPath: String): String {
        val clean = rawPath.replace('\\', '/').trim()
        if (clean.isEmpty()) return "MediaStore"
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            clean.trimEnd('/').ifBlank { "MediaStore" }
        } else {
            val slash = clean.lastIndexOf('/')
            if (slash > 0) clean.substring(0, slash) else "MediaStore"
        }
    }

    private fun walkSafTreeLightweight(ctx: Context, treeUri: Uri): List<RawTrackDescriptor> {
        val rootDocId = try {
            DocumentsContract.getTreeDocumentId(treeUri)
        } catch (_: Throwable) {
            return emptyList()
        }
        val rootFolderName = resolveTreeDisplayName(ctx, treeUri, rootDocId)
        val audioDocs = mutableListOf<PendingSafAudioEntry>()
        val lrcMap = HashMap<String, String>()
        val folderCoverMap = HashMap<String, Pair<Int, String>>()
        val visitedDirs = HashSet<String>()

        walkSafDirRecursive(
            ctx = ctx,
            treeUri = treeUri,
            parentDocId = rootDocId,
            folderName = rootFolderName,
            folderPath = rootFolderName,
            depth = 0,
            visitedDirs = visitedDirs,
            audioOut = audioDocs,
            lrcMap = lrcMap,
            folderCoverMap = folderCoverMap
        )

        val descriptors = ArrayList<RawTrackDescriptor>(audioDocs.size)
        for (entry in audioDocs) {
            val lrcKey = "${entry.dirDocId}|${entry.baseNameLower}"
            val matchedLrc = lrcMap[lrcKey]
            val matchedFolderCover = folderCoverMap[entry.dirDocId]?.second
            val ext = entry.fileName.substringAfterLast('.', "AUDIO").uppercase()
            descriptors.add(
                RawTrackDescriptor(
                    id = entry.docUri,
                    uri = entry.docUri,
                    key = entry.docUri,
                    sourceType = "saf",
                    fileName = entry.fileName,
                    displayName = entry.fileName,
                    title = "",
                    artist = "",
                    album = "",
                    durationMs = 0L,
                    size = entry.size,
                    lastModified = entry.lastModified,
                    folder = entry.folderName,
                    folderPath = entry.folderPath,
                    format = ext,
                    trackNo = 0,
                    year = "",
                    lrcUri = matchedLrc,
                    hasLrc = !matchedLrc.isNullOrBlank(),
                    albumId = -1L,
                    coverUri = matchedFolderCover
                )
            )
        }
        descriptors.sortWith(compareBy({ it.folderPath.lowercase() }, { it.fileName.lowercase() }))
        return descriptors
    }

    private data class PendingSafAudioEntry(
        val docUri: String,
        val dirDocId: String,
        val fileName: String,
        val baseNameLower: String,
        val size: Long,
        val lastModified: Long,
        val folderName: String,
        val folderPath: String
    )

    private data class SafChildItem(
        val docId: String,
        val name: String,
        val mime: String,
        val size: Long,
        val lastMod: Long
    )

    private fun walkSafDirRecursive(
        ctx: Context,
        treeUri: Uri,
        parentDocId: String,
        folderName: String,
        folderPath: String,
        depth: Int,
        visitedDirs: MutableSet<String>,
        audioOut: MutableList<PendingSafAudioEntry>,
        lrcMap: MutableMap<String, String>,
        folderCoverMap: MutableMap<String, Pair<Int, String>>
    ) {
        if (depth > MAX_SAF_DEPTH || !visitedDirs.add(parentDocId)) return

        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        )

        val children = mutableListOf<SafChildItem>()
        var cursor: Cursor? = null
        try {
            cursor = ctx.contentResolver.query(childrenUri, projection, null, null, null)
            if (cursor == null) return
            val idxId = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val idxName = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val idxMime = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
            val idxSize = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
            val idxMod = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)

            while (cursor.moveToNext()) {
                if (idxId < 0) continue
                val docId = cursor.getString(idxId) ?: continue
                val name = if (idxName >= 0) (cursor.getString(idxName) ?: "") else ""
                if (name.isBlank() || name.startsWith(".")) continue
                val mime = if (idxMime >= 0) (cursor.getString(idxMime) ?: "") else ""
                val size = if (idxSize >= 0) cursor.getLong(idxSize).coerceAtLeast(0L) else 0L
                val lastMod = if (idxMod >= 0) cursor.getLong(idxMod).coerceAtLeast(0L) else 0L
                children.add(SafChildItem(docId, name, mime, size, lastMod))
            }
        } catch (t: Throwable) {
            Logger.warn(TAG, "SAF directory query warning ($parentDocId): ${t.message}")
            return
        } finally {
            try { cursor?.close() } catch (_: Throwable) {}
        }

        children.sortBy { it.name.lowercase() }

        for (child in children) {
            if (child.mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                walkSafDirRecursive(
                    ctx = ctx,
                    treeUri = treeUri,
                    parentDocId = child.docId,
                    folderName = child.name,
                    folderPath = "$folderPath/${child.name}",
                    depth = depth + 1,
                    visitedDirs = visitedDirs,
                    audioOut = audioOut,
                    lrcMap = lrcMap,
                    folderCoverMap = folderCoverMap
                )
                continue
            }

            val lowerName = child.name.lowercase()
            val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, child.docId).toString()
            if (lowerName.endsWith(".lrc")) {
                val base = child.name.substringBeforeLast('.', child.name).trim().lowercase()
                if (base.isNotEmpty()) {
                    lrcMap["$parentDocId|$base"] = docUri
                }
            } else {
                val coverPriority = YmsArtworkExtractor.getFolderCoverPriority(child.name)
                if (coverPriority >= 0 && child.size > 0L) {
                    val prevBest = folderCoverMap[parentDocId]
                    if (prevBest == null || coverPriority < prevBest.first) {
                        folderCoverMap[parentDocId] = coverPriority to docUri
                    }
                } else if (isSupportedAudioFile(child.name, child.mime)) {
                    val base = child.name.substringBeforeLast('.', child.name).trim().lowercase()
                    audioOut.add(
                        PendingSafAudioEntry(
                            docUri = docUri,
                            dirDocId = parentDocId,
                            fileName = child.name,
                            baseNameLower = base,
                            size = child.size,
                            lastModified = child.lastMod,
                            folderName = folderName,
                            folderPath = folderPath
                        )
                    )
                }
            }
        }
    }

    private fun resolveTreeDisplayName(ctx: Context, treeUri: Uri, rootDocId: String): String {
        var cursor: Cursor? = null
        try {
            val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId)
            cursor = ctx.contentResolver.query(
                docUri,
                arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME),
                null,
                null,
                null
            )
            if (cursor != null && cursor.moveToFirst()) {
                val name = cursor.getString(0)?.trim()
                if (!name.isNullOrBlank()) return name
            }
        } catch (_: Throwable) {
        } finally {
            try { cursor?.close() } catch (_: Throwable) {}
        }
        return rootDocId.substringAfterLast(':', rootDocId)
            .substringAfterLast('/')
            .ifBlank { "Thư mục SAF" }
    }

    private fun buildDescriptorFromSingleContentUri(
        ctx: Context,
        uri: Uri,
        sourceType: String
    ): RawTrackDescriptor? {
        val uriStr = uri.toString()
        if (!uriStr.startsWith("content://", ignoreCase = true)) return null

        var displayName = ""
        var size = 0L
        var lastMod = System.currentTimeMillis()
        val mime = try { ctx.contentResolver.getType(uri) ?: "" } catch (_: Throwable) { "" }

        var cursor: Cursor? = null
        try {
            cursor = ctx.contentResolver.query(uri, null, null, null, null)
            if (cursor != null && cursor.moveToFirst()) {
                val idxName = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val idxSize = cursor.getColumnIndex(OpenableColumns.SIZE)
                val idxMod = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
                if (idxName >= 0) displayName = cursor.getString(idxName)?.trim() ?: ""
                if (idxSize >= 0) size = cursor.getLong(idxSize).coerceAtLeast(0L)
                if (idxMod >= 0) {
                    val m = cursor.getLong(idxMod)
                    if (m > 0L) lastMod = m
                }
            }
        } catch (_: Throwable) {
            return null
        } finally {
            try { cursor?.close() } catch (_: Throwable) {}
        }

        if (displayName.isBlank()) {
            displayName = uri.lastPathSegment?.substringAfterLast('/')?.substringAfterLast(':') ?: "track.mp3"
        }
        if (!isSupportedAudioFile(displayName, mime)) return null

        val ext = displayName.substringAfterLast('.', "AUDIO").uppercase()
        return RawTrackDescriptor(
            id = uriStr,
            uri = uriStr,
            key = uriStr,
            sourceType = sourceType,
            fileName = displayName,
            displayName = displayName,
            title = "",
            artist = "",
            album = "",
            durationMs = 0L,
            size = size,
            lastModified = lastMod,
            folder = "Tệp SAF",
            folderPath = "Tệp SAF",
            format = ext,
            trackNo = 0,
            year = "",
            lrcUri = null,
            hasLrc = false
        )
    }

    private fun isSupportedAudioFile(fileName: String, mimeType: String): Boolean {
        val mime = mimeType.lowercase()
        if (mime.startsWith("audio/") || mime == "application/ogg" || mime == "application/x-flac") {
            return true
        }
        val ext = fileName.substringAfterLast('.', "").lowercase()
        return ext in AUDIO_EXTENSIONS
    }

    private fun isTreeUri(uri: Uri): Boolean {
        return try {
            DocumentsContract.isTreeUri(uri)
        } catch (_: Throwable) {
            uri.toString().contains("/tree/")
        }
    }

    private fun countPersistedSafTrees(ctx: Context): Int {
        return try {
            ctx.contentResolver.persistedUriPermissions.count { it.isReadPermission && isTreeUri(it.uri) }
        } catch (_: Throwable) {
            0
        }
    }

    // -------------------------------------------------------------------------
    // Internal Helpers: Text Decoding
    // -------------------------------------------------------------------------

    private fun readSmallTextFromContentUri(ctx: Context, uri: Uri, maxBytes: Int): String? {
        val stream = ctx.contentResolver.openInputStream(uri) ?: return null
        return stream.use { input ->
            val buf = ByteArray(8192)
            val out = ByteArrayOutputStream()
            var total = 0
            while (total < maxBytes) {
                val read = input.read(buf, 0, minOf(buf.size, maxBytes - total))
                if (read <= 0) break
                out.write(buf, 0, read)
                total += read
            }
            val bytes = out.toByteArray()
            if (bytes.isEmpty()) return@use ""
            when {
                bytes.size >= 2 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xFE.toByte() ->
                    String(bytes, 2, bytes.size - 2, StandardCharsets.UTF_16LE)
                bytes.size >= 2 && bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte() ->
                    String(bytes, 2, bytes.size - 2, StandardCharsets.UTF_16BE)
                bytes.size >= 3 && bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() && bytes[2] == 0xBF.toByte() ->
                    String(bytes, 3, bytes.size - 3, StandardCharsets.UTF_8)
                else ->
                    String(bytes, StandardCharsets.UTF_8)
            }
        }
    }

    // -------------------------------------------------------------------------
    // Internal Helpers: Permissions, ColorOS Detection, Intents & Custom Tabs
    // -------------------------------------------------------------------------

    private fun getAudioPermissionAlias(): String {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) "mediaAudio" else "legacyAudio"
    }

    private fun getRequiredAudioPermissionName(): String {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_AUDIO
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
    }

    private fun hasAudioReadPermission(ctx: Context): Boolean {
        val perm = getRequiredAudioPermissionName()
        return ContextCompat.checkSelfPermission(ctx, perm) == PackageManager.PERMISSION_GRANTED
    }

    private fun hasNotificationPermission(ctx: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                return false
            }
        }
        return try {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.areNotificationsEnabled() ?: true
        } catch (_: Throwable) {
            true
        }
    }

    private fun buildPermissionsPayload(ctx: Context): JSObject {
        val colorOsVersion = readSystemProperty("ro.build.version.oplusrom")
            .ifBlank { readSystemProperty("ro.build.version.opporom") }
        val hyperOsVersion = readSystemProperty("ro.mi.os.version.name")
            .ifBlank { readSystemProperty("ro.miui.ui.version.name") }
        val manufacturer = Build.MANUFACTURER ?: ""
        val brand = Build.BRAND ?: ""
        val mfgLower = manufacturer.lowercase()
        val brandLower = brand.lowercase()
        val isColorOs = colorOsVersion.isNotBlank() ||
            mfgLower == "oneplus" ||
            mfgLower == "oppo" ||
            mfgLower == "realme" ||
            brandLower == "oneplus" ||
            brandLower == "oppo" ||
            brandLower == "realme"
        val oemFamily = when {
            mfgLower.contains("google") || brandLower.contains("google") -> "pixel"
            mfgLower.contains("samsung") || brandLower.contains("samsung") -> "samsung"
            mfgLower == "oneplus" || brandLower == "oneplus" -> "oneplus_oxygenos"
            mfgLower == "oppo" || mfgLower == "realme" || brandLower == "oppo" || brandLower == "realme" -> "oppo_coloros"
            mfgLower.contains("xiaomi") || brandLower.contains("redmi") || brandLower.contains("poco") || hyperOsVersion.isNotBlank() -> "xiaomi_hyperos"
            mfgLower.contains("vivo") || brandLower.contains("iqoo") || brandLower.contains("vivo") -> "vivo"
            mfgLower.contains("motorola") || brandLower.contains("motorola") -> "motorola"
            else -> "aosp"
        }

        // Overlay permission details
        val overlayManifestDeclared = hasManifestPermission(ctx, Manifest.permission.SYSTEM_ALERT_WINDOW)
        val overlayApiSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
        val overlayGranted = OverlayManager.hasOverlayPermission(ctx)
        val overlayCandidates = buildOverlaySettingsCandidates(ctx)
        val stdOverlayIntent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${ctx.packageName}"))
        val stdResolvable = canResolveIntent(ctx, stdOverlayIntent)
        val anyOverlayResolvable = overlayCandidates.any { canResolveIntent(ctx, it) }
        val overlayState = when {
            !overlayApiSupported || !overlayManifestDeclared -> "unavailable"
            overlayGranted -> "granted"
            else -> "not_granted"
        }
        val overlayObj = JSObject().apply {
            put("state", overlayState)
            put("granted", overlayGranted)
            put("supported", overlayApiSupported && overlayManifestDeclared)
            put("manifestDeclared", overlayManifestDeclared)
            put("apiSupported", overlayApiSupported)
            put("settingsIntentResolvable", anyOverlayResolvable)
            put("preferredIntentType", if (stdResolvable) "android_standard_package_overlay" else "app_details_fallback")
            put("hasColorOsFallback", isColorOs)
            put("appOpsAllowed", overlayGranted)
            put(
                "reason",
                when (overlayState) {
                    "granted" -> "Settings.canDrawOverlays() trả về true: quyền Hiển thị trên ứng dụng khác đã được cấp."
                    "not_granted" -> "Settings.canDrawOverlays() trả về false: cần bật quyền Hiển thị trên ứng dụng khác trong Cài đặt."
                    else -> "Thiết bị hoặc AndroidManifest chưa hỗ trợ SYSTEM_ALERT_WINDOW."
                }
            )
        }

        // System PiP details
        val pipApi = PipManager.isPipApiSupported()
        val pipFeature = PipManager.hasPipSystemFeature(ctx)
        val pipAllowed = PipManager.canEnterPip(ctx)
        val pipState = when {
            !pipApi || !pipFeature -> "unavailable"
            pipAllowed -> "granted"
            else -> "not_granted"
        }
        val pipObj = JSObject().apply {
            put("state", pipState)
            put("granted", pipAllowed)
            put("supported", pipApi && pipFeature)
            put("deviceSupported", pipApi && pipFeature)
            put("manifestDeclared", true)
            put("canEnterPip", pipAllowed)
            put("apiAvailable", pipApi)
            put("sdkInt", Build.VERSION.SDK_INT)
            put("implemented", true)
            put(
                "reason",
                when (pipState) {
                    "granted" -> "Android API ${Build.VERSION.SDK_INT}: Thiết bị hỗ trợ PiP và đã sẵn sàng enterPictureInPictureMode()."
                    "not_granted" -> "Ảnh trong ảnh (Picture-in-Picture) đang bị tắt trong App Info."
                    else -> "Thiết bị không hỗ trợ FEATURE_PICTURE_IN_PICTURE."
                }
            )
        }

        // Background activity restriction (API 28+)
        val isBgRestricted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                am?.isBackgroundRestricted == true
            } catch (_: Throwable) {
                false
            }
        } else {
            false
        }
        val bgState = if (isBgRestricted) "not_granted" else "granted"
        val bgObj = JSObject().apply {
            put("state", bgState)
            put("granted", !isBgRestricted)
            put("supported", true)
            put(
                "reason",
                if (!isBgRestricted) {
                    "Hệ thống không hạn chế hoạt động nền của YMS (isBackgroundRestricted = false)."
                } else {
                    "Android / ColorOS đang hạn chế hoạt động nền của YMS (isBackgroundRestricted = true)."
                }
            )
        }

        // Battery optimization (PowerManager.isIgnoringBatteryOptimizations)
        val ignoringBattery = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
                pm?.isIgnoringBatteryOptimizations(ctx.packageName) == true
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }
        val batState = if (ignoringBattery) "granted" else "not_granted"
        val batObj = JSObject().apply {
            put("state", batState)
            put("granted", ignoringBattery)
            put("ignored", ignoringBattery)
            put("supported", true)
            put(
                "reason",
                if (ignoringBattery) {
                    "PowerManager.isIgnoringBatteryOptimizations() = true: YMS đã ở chế độ Không hạn chế pin."
                } else {
                    "YMS đang chịu tối ưu hóa pin; nên chuyển sang Không hạn chế để tránh tắt nhạc nền."
                }
            )
        }

        // Media Audio permission
        val audioGranted = hasAudioReadPermission(ctx)
        val mediaAudioObj = JSObject().apply {
            put("state", if (audioGranted) "granted" else "not_granted")
            put("granted", audioGranted)
            put("supported", true)
            put("permission", getRequiredAudioPermissionName())
            put(
                "reason",
                if (audioGranted) {
                    "Đã cấp quyền đọc tệp âm thanh từ MediaStore."
                } else {
                    "Chưa cấp quyền đọc tệp âm thanh (${getRequiredAudioPermissionName()})."
                }
            )
        }

        // Notification permission (Android 13+)
        val notifGranted = hasNotificationPermission(ctx)
        val notifObj = JSObject().apply {
            put("state", if (notifGranted) "granted" else "not_granted")
            put("granted", notifGranted)
            put("supported", true)
            put(
                "reason",
                if (notifGranted) {
                    "Thông báo điều khiển phát nhạc đang được bật."
                } else {
                    "Chưa cấp quyền Thông báo (POST_NOTIFICATIONS) để hiển thị trình điều khiển phát nền."
                }
            )
        }

        val permsContainer = JSObject().apply {
            put("overlay", overlayObj)
            put("pip", pipObj)
            put("backgroundActivity", bgObj)
            put("batteryOptimization", batObj)
            put("mediaAudio", mediaAudioObj)
            put("notifications", notifObj)
        }

        return JSObject().apply {
            put("available", true)
            put("success", true)
            put("androidSdk", Build.VERSION.SDK_INT)
            put("androidRelease", Build.VERSION.RELEASE ?: "")
            put("model", Build.MODEL ?: "")
            put("manufacturer", manufacturer)
            put("brand", brand)
            put("oemFamily", oemFamily)
            put("isColorOs", isColorOs)
            put("colorOsVersion", colorOsVersion)
            put("hyperOsVersion", hyperOsVersion)
            put("permissions", permsContainer)
        }
    }

    private fun buildOverlayOpResponse(ctx: Context, op: OverlayManager.OverlayOpResult): JSObject {
        val snap = OverlayManager.getCurrentStateSnapshot(ctx)
        return snap.toJSObject().apply {
            put("available", true)
            put("success", op.success)
            put("code", op.code)
            put("message", op.message)
            put("active", op.active)
            put("showing", OverlayManager.isOverlayShowing())
        }
    }

    private fun buildOverlaySettingsCandidates(ctx: Context): List<Intent> {
        val pkgUri = Uri.parse("package:${ctx.packageName}")
        return listOf(
            Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, pkgUri),
            Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION),
            buildAppDetailsIntent(ctx)
        )
    }

    private fun buildAppDetailsIntent(ctx: Context): Intent {
        return Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:${ctx.packageName}")
        )
    }

    private fun canResolveIntent(ctx: Context, intent: Intent): Boolean {
        return try {
            val pm = ctx.packageManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.resolveActivity(intent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong())) != null
            } else {
                @Suppress("DEPRECATION")
                pm.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun launchFirstResolvableActivity(candidates: List<Intent>): Boolean {
        val act = activity ?: return false
        if (act.isFinishing || act.isDestroyed) return false
        val appCtx = act.applicationContext
        for (candidate in candidates) {
            if (canResolveIntent(appCtx, candidate)) {
                try {
                    act.startActivity(candidate)
                    return true
                } catch (_: Throwable) {
                    // Try next candidate
                }
            }
        }
        return false
    }

    private fun findCustomTabsPackage(ctx: Context): String? {
        return try {
            val preferredPackages = listOf(
                "com.android.chrome",
                "com.chrome.beta",
                "com.chrome.dev",
                "com.sec.android.app.sbrowser",
                "com.microsoft.emmx",
                "com.brave.browser",
                "com.opera.browser",
                "org.mozilla.firefox",
                "com.heytap.browser",
                "com.coloros.browser"
            )
            val sdkResolved = try {
                CustomTabsClient.getPackageName(ctx, preferredPackages, false)
            } catch (_: Throwable) {
                null
            }
            if (!sdkResolved.isNullOrBlank()) {
                return sdkResolved
            }

            val pm = ctx.packageManager
            val activityIntent = Intent(Intent.ACTION_VIEW, Uri.parse("https://accounts.google.com")).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            val defaultHandler = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.resolveActivity(activityIntent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()))
            } else {
                @Suppress("DEPRECATION")
                pm.resolveActivity(activityIntent, PackageManager.MATCH_DEFAULT_ONLY)
            }?.activityInfo?.packageName

            val resolvedBrowsers: List<ResolveInfo> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(activityIntent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_ALL.toLong()))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(activityIntent, 0)
            }

            val customTabPackages = mutableListOf<String>()
            for (info in resolvedBrowsers) {
                val pkg = info.activityInfo?.packageName ?: continue
                val serviceIntent = Intent("android.support.customtabs.action.CustomTabsService").apply {
                    setPackage(pkg)
                }
                val hasService = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    pm.resolveService(serviceIntent, PackageManager.ResolveInfoFlags.of(0L)) != null
                } else {
                    @Suppress("DEPRECATION")
                    pm.resolveService(serviceIntent, 0) != null
                }
                if (hasService) {
                    customTabPackages.add(pkg)
                }
            }

            when {
                !defaultHandler.isNullOrBlank() && defaultHandler in customTabPackages -> defaultHandler
                customTabPackages.isNotEmpty() -> customTabPackages.first()
                else -> null
            }
        } catch (_: Throwable) {
            null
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

    @SuppressLint("PrivateApi")
    private fun readSystemProperty(key: String): String {
        return try {
            val cls = Class.forName("android.os.SystemProperties")
            val method = cls.getMethod("get", String::class.java, String::class.java)
            (method.invoke(null, key, "") as? String)?.trim() ?: ""
        } catch (_: Throwable) {
            ""
        }
    }
}
