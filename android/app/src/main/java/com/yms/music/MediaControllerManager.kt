package com.yms.music

import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.getcapacitor.JSObject
import com.getcapacitor.Logger
import com.google.common.util.concurrent.ListenableFuture

/**
 * Manages the AndroidX Media3 MediaController connection to YMSMediaService.
 * Routes transport commands through the official MediaController -> MediaSession pipeline
 * and observes playback/metadata state updates without owning any audio player.
 */
@OptIn(UnstableApi::class)
object MediaControllerManager {

    private const val TAG = "YMSMediaControllerMgr"

    interface ControllerListener {
        fun onControllerStateChanged(snapshot: JSObject)
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var appContextRef: Context? = null

    @Volatile
    private var controllerFuture: ListenableFuture<MediaController>? = null

    @Volatile
    private var mediaController: MediaController? = null

    @Volatile
    private var controllerListener: ControllerListener? = null

    @Volatile
    private var lastError: String = ""

    private val playerListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            notifyControllerState()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            notifyControllerState()
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            notifyControllerState()
        }

        override fun onMediaMetadataChanged(mediaMetadata: MediaMetadata) {
            notifyControllerState()
        }
    }

    fun setControllerListener(listener: ControllerListener?) {
        controllerListener = listener
    }

    fun isConnected(): Boolean {
        val ctrl = mediaController ?: return false
        return try {
            ctrl.isConnected
        } catch (_: Throwable) {
            false
        }
    }

    fun connect(context: Context) {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        runOnMain {
            if (isConnected() || controllerFuture != null) {
                return@runOnMain
            }
            try {
                val token = SessionToken(appCtx, ComponentName(appCtx, YMSMediaService::class.java))
                val future = MediaController.Builder(appCtx, token).buildAsync()
                controllerFuture = future
                future.addListener({
                    try {
                        val ctrl = future.get()
                        if (controllerFuture !== future) {
                            try { ctrl.release() } catch (_: Throwable) {}
                            return@addListener
                        }
                        mediaController = ctrl
                        ctrl.addListener(playerListener)
                        lastError = ""
                        notifyControllerState()
                    } catch (t: Throwable) {
                        lastError = t.message ?: "MediaController connection failed"
                        Logger.warn(TAG, "MediaController connect failed: $lastError")
                        if (controllerFuture === future) {
                            controllerFuture = null
                        }
                        mediaController = null
                    }
                }, ContextCompat.getMainExecutor(appCtx))
            } catch (t: Throwable) {
                lastError = t.message ?: "MediaController.Builder failed"
                Logger.warn(TAG, "MediaController init error: $lastError")
                controllerFuture = null
            }
        }
    }

    fun disconnect() {
        runOnMain {
            try {
                mediaController?.removeListener(playerListener)
            } catch (_: Throwable) {
            }
            mediaController = null
            val future = controllerFuture
            controllerFuture = null
            if (future != null) {
                try {
                    MediaController.releaseFuture(future)
                } catch (_: Throwable) {
                }
            }
        }
    }

    fun dispatchCommand(
        context: Context,
        rawCommand: String,
        seekPositionMs: Long? = null
    ): Boolean {
        val appCtx = context.applicationContext
        appContextRef = appCtx
        val normalized = when (rawCommand.lowercase().trim()) {
            "previous" -> "prev"
            "playpause" -> "toggle"
            else -> rawCommand.lowercase().trim()
        }

        if (normalized !in setOf("play", "pause", "toggle", "next", "prev", "seek", "stop")) {
            return false
        }

        val ctrl = mediaController
        if (ctrl != null && ctrl.isConnected) {
            runOnMain {
                try {
                    executeOnController(ctrl, normalized, seekPositionMs)
                } catch (t: Throwable) {
                    lastError = t.message ?: "MediaController execution failed"
                    Logger.warn(TAG, "executeOnController error: $lastError")
                    MediaSessionManager.dispatchDirectCommand(
                        appCtx,
                        normalized,
                        seekPositionMs?.let { it / 1000.0 }
                    )
                }
            }
            return true
        }

        // Ensure connection is initiated for subsequent calls while handling current action without dropping it
        if (YMSMediaService.isRunning || MediaSessionManager.isSessionActive()) {
            connect(appCtx)
        }
        MediaSessionManager.dispatchDirectCommand(
            appCtx,
            normalized,
            seekPositionMs?.let { it / 1000.0 }
        )
        return true
    }

    fun getSnapshot(): JSObject {
        val ctrl = mediaController
        val connected = try { ctrl != null && ctrl.isConnected } catch (_: Throwable) { false }
        val connecting = !connected && controllerFuture != null
        if (!connected || ctrl == null) {
            return JSObject().apply {
                put("connected", false)
                put("connecting", connecting)
                put("lastError", lastError)
            }
        }
        return try {
            val meta = ctrl.mediaMetadata
            JSObject().apply {
                put("connected", true)
                put("connecting", false)
                put("isPlaying", ctrl.isPlaying)
                put("playWhenReady", ctrl.playWhenReady)
                put("playbackState", ctrl.playbackState)
                put("mediaId", ctrl.currentMediaItem?.mediaId ?: "")
                put("title", meta.title?.toString() ?: "")
                put("artist", meta.artist?.toString() ?: "")
                put("positionMs", ctrl.currentPosition.coerceAtLeast(0L))
                put("durationMs", ctrl.duration.coerceAtLeast(0L))
                put("lastError", lastError)
            }
        } catch (_: Throwable) {
            JSObject().apply {
                put("connected", false)
                put("connecting", false)
                put("lastError", lastError)
            }
        }
    }

    private fun executeOnController(ctrl: MediaController, command: String, seekPositionMs: Long?) {
        when (command) {
            "play" -> ctrl.play()
            "pause" -> ctrl.pause()
            "toggle" -> if (ctrl.playWhenReady) ctrl.pause() else ctrl.play()
            "next" -> ctrl.seekToNext()
            "prev" -> ctrl.seekToPrevious()
            "seek" -> {
                val target = (seekPositionMs ?: 0L).coerceAtLeast(0L)
                ctrl.seekTo(target)
            }
            "stop" -> ctrl.stop()
        }
    }

    private fun notifyControllerState() {
        val listener = controllerListener ?: return
        listener.onControllerStateChanged(getSnapshot())
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }
}
