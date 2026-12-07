package com.yms.music

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.LinearGradient
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.Base64
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewOutlineProvider
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import kotlin.math.abs

/**
 * Pure UI presentation & gesture surface for the YMS Floating Bubble.
 * - Matches YMS dark minimalist theme (#0B090E surface, #D0BCFF lavender primary, crisp hairline border).
 * - Zero heavy continuous blur effects.
 * - Compact bounds so underlying apps remain visible and touchable outside the floating card.
 * - Always bound to Application Context and releases all handlers, animators, executors, and bitmaps in dispose().
 */
class FloatingWindowView(appContext: Context) : FrameLayout(appContext.applicationContext) {

    interface InteractionListener {
        fun onDragStarted()
        fun onDragMoved(rawDeltaX: Int, rawDeltaY: Int, startX: Int, startY: Int)
        fun onDragEnded()
        fun onToggleExpanded(expanded: Boolean)
        fun onPlayPauseClicked()
        fun onNextClicked()
        fun onPreviousClicked()
        fun onRestoreAppClicked()
        fun onCloseClicked()
        fun onScreenConfigChanged()
    }

    private enum class Glyph {
        PLAY, PAUSE, NEXT, PREV, COLLAPSE, RESTORE, CLOSE
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private val dragSlopPx = maxOf(touchSlop, dp(8))
    private val holdCancelSlopPx = maxOf((touchSlop * 0.6f).toInt(), dp(6))
    private var listenerRef: WeakReference<InteractionListener>? = null

    @Volatile
    private var disposed = false

    private var currentExpanded: Boolean? = null
    private var currentIsPlaying: Boolean? = null
    private var currentTrackId = ""
    private var currentTitle = ""
    private var currentArtist = ""
    private var currentProgressPct = -1
    private var currentCoverUrl = ""
    private var currentShowLyrics: Boolean? = null
    private var currentLyricStatus = ""
    private var currentLyricSig = ""

    // Touch / drag / 1.5s long-press tracking (disambiguated, zero-jump)
    private var activePointerId = MotionEvent.INVALID_POINTER_ID
    private var downRawX = 0f
    private var downRawY = 0f
    private var dragOriginRawX = 0f
    private var dragOriginRawY = 0f
    private var isDragging = false
    private var holdCancelledByMove = false
    private var longPressTriggered = false
    private var windowPosProvider: (() -> Pair<Int, Int>)? = null
    private var dragStartWinX = 0
    private var dragStartWinY = 0

    private val holdCueRunnable = Runnable {
        if (!disposed && !isDragging && !holdCancelledByMove && activePointerId != MotionEvent.INVALID_POINTER_ID) {
            bubbleContainer.animate().cancel()
            bubbleContainer.animate()
                .scaleX(1.06f)
                .scaleY(1.06f)
                .alpha(0.92f)
                .setDuration(140L)
                .setInterpolator(DecelerateInterpolator())
                .start()
        }
    }

    private val longPressRunnable = Runnable {
        if (!disposed && !isDragging && !holdCancelledByMove && activePointerId != MotionEvent.INVALID_POINTER_ID) {
            longPressTriggered = true
            resetHoldCueVisual()
            try {
                performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
            } catch (_: Throwable) {}
            listenerRef?.get()?.onRestoreAppClicked()
        }
    }

    private val configChangeNotifyRunnable = Runnable {
        if (!disposed) {
            listenerRef?.get()?.onScreenConfigChanged()
        }
    }

    // Collapsed Bubble Views
    private val bubbleContainer: FrameLayout
    private val bubbleBgDrawable: GradientDrawable
    private val bubbleArtView: ImageView
    private val bubblePlayDot: View

    // Expanded Card Views
    private val expandedContainer: LinearLayout
    private val expandedBgDrawable: GradientDrawable
    private val collapseHandleZone: FrameLayout
    private val cardArtView: ImageView
    private val titleView: TextView
    private val artistView: TextView
    private val progressBar: ProgressBar
    private val collapseBtn: ImageView
    private val restoreBtn: ImageView
    private val closeBtn: ImageView

    private val lyricsBox: LinearLayout
    private val lyricCurrentView: TextView
    private val lyricNextView: TextView

    private val prevBtn: ImageView
    private val playPauseBtn: ImageView
    private val nextBtn: ImageView

    // Lightweight async cover image loader (cancelled immediately on dispose)
    private var coverExecutor: ExecutorService? = Executors.newSingleThreadExecutor()
    private var activeCoverTask: Future<*>? = null
    private var loadedCoverBitmap: Bitmap? = null

    private val fallbackLogoDrawable = YmsBrandLogoDrawable()

    init {
        clipToPadding = false
        clipChildren = false

        // ------------------------------------------------------------------
        // 1. COLLAPSED STATE: Compact 56dp circular bubble
        // ------------------------------------------------------------------
        val bubbleSize = dp(FloatingBubbleController.BUBBLE_SIZE_DP)
        bubbleBgDrawable = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#EC15121E"))
            setStroke(dp(1), Color.parseColor("#45FFFFFF"))
        }
        bubbleContainer = FrameLayout(context).apply {
            layoutParams = LayoutParams(bubbleSize, bubbleSize)
            background = bubbleBgDrawable
            elevation = dp(6).toFloat()
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setOval(0, 0, view.width, view.height)
                }
            }
        }

        val artInset = dp(4)
        bubbleArtView = ImageView(context).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT).apply {
                setMargins(artInset, artInset, artInset, artInset)
            }
            scaleType = ImageView.ScaleType.CENTER_CROP
            setImageDrawable(fallbackLogoDrawable)
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setOval(0, 0, view.width, view.height)
                }
            }
        }
        bubbleContainer.addView(bubbleArtView)

        val dotSize = dp(11)
        bubblePlayDot = View(context).apply {
            layoutParams = LayoutParams(dotSize, dotSize, Gravity.BOTTOM or Gravity.END).apply {
                setMargins(0, 0, dp(2), dp(2))
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#D0BCFF"))
                setStroke(dp(2), Color.parseColor("#FF15121E"))
            }
            visibility = View.GONE
        }
        bubbleContainer.addView(bubblePlayDot)

        // ------------------------------------------------------------------
        // 2. EXPANDED STATE: Compact dark-glass floating player card
        // ------------------------------------------------------------------
        expandedBgDrawable = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(22).toFloat()
            setColor(Color.parseColor("#EE15121E"))
            setStroke(dp(1), Color.parseColor("#2EFFFFFF"))
        }
        expandedContainer = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LayoutParams(dp(FloatingBubbleController.EXPANDED_WIDTH_DP), LayoutParams.WRAP_CONTENT)
            setPadding(dp(11), dp(4), dp(10), dp(9))
            background = expandedBgDrawable
            elevation = dp(8).toFloat()
            visibility = View.GONE
        }

        // Top Collapse / Drag Zone (tap to collapse, drag to reposition)
        collapseHandleZone = FrameLayout(context).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(14))
            contentDescription = "Vùng thu gọn"
        }
        val handlePill = View(context).apply {
            layoutParams = LayoutParams(dp(34), dp(3.5f.toInt().coerceAtLeast(1)).let { dp(3) }, Gravity.CENTER)
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(2).toFloat()
                setColor(Color.parseColor("#44FFFFFF"))
            }
        }
        collapseHandleZone.addView(handlePill)
        expandedContainer.addView(collapseHandleZone)

        // Top Row: Album Art + Track Meta/Progress + Collapse/Restore/Close
        val topRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(2)
            }
        }

        val cardArtSize = dp(44)
        cardArtView = ImageView(context).apply {
            layoutParams = LinearLayout.LayoutParams(cardArtSize, cardArtSize).apply {
                marginEnd = dp(10)
            }
            scaleType = ImageView.ScaleType.CENTER_CROP
            setImageDrawable(fallbackLogoDrawable)
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(0, 0, view.width, view.height, dp(12).toFloat())
                }
            }
        }
        topRow.addView(cardArtView)

        val metaCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(6)
            }
        }

        titleView = TextView(context).apply {
            text = "YMS Music"
            setTextColor(Color.parseColor("#F5F2FA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            minLines = 1
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        metaCol.addView(titleView)

        artistView = TextView(context).apply {
            text = "YMS"
            setTextColor(Color.parseColor("#A39EB0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            minLines = 1
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        metaCol.addView(artistView)

        progressBar = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(2)).apply {
                topMargin = dp(5)
            }
            max = 1000
            progress = 0
            val trackBg = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(2).toFloat()
                setColor(Color.parseColor("#28FFFFFF"))
            }
            val fillBg = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(2).toFloat()
                setColor(Color.parseColor("#D0BCFF"))
            }
            val clipFill = ClipDrawable(fillBg, Gravity.START, ClipDrawable.HORIZONTAL)
            progressDrawable = LayerDrawable(arrayOf(trackBg, clipFill)).apply {
                setId(0, android.R.id.background)
                setId(1, android.R.id.progress)
            }
        }
        metaCol.addView(progressBar)
        topRow.addView(metaCol)

        val utilRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }

        collapseBtn = createCircleGlyphButton(
            sizeDp = 28,
            bgColor = Color.parseColor("#1DFFFFFF"),
            iconColor = Color.parseColor("#F5F2FA"),
            glyph = Glyph.COLLAPSE,
            marginStartDp = 0
        ).apply {
            contentDescription = "Thu gọn"
            setOnClickListener {
                if (!disposed) listenerRef?.get()?.onToggleExpanded(false)
            }
        }
        utilRow.addView(collapseBtn)

        restoreBtn = createCircleGlyphButton(
            sizeDp = 28,
            bgColor = Color.parseColor("#1DFFFFFF"),
            iconColor = Color.parseColor("#D0BCFF"),
            glyph = Glyph.RESTORE,
            marginStartDp = 4
        ).apply {
            contentDescription = "Mở YMS"
            setOnClickListener {
                if (!disposed) listenerRef?.get()?.onRestoreAppClicked()
            }
        }
        utilRow.addView(restoreBtn)

        closeBtn = createCircleGlyphButton(
            sizeDp = 28,
            bgColor = Color.parseColor("#24FF6B81"),
            iconColor = Color.parseColor("#FFB4C0"),
            glyph = Glyph.CLOSE,
            marginStartDp = 4
        ).apply {
            contentDescription = "Đóng"
            setOnClickListener {
                if (!disposed) listenerRef?.get()?.onCloseClicked()
            }
        }
        utilRow.addView(closeBtn)

        topRow.addView(utilRow)
        expandedContainer.addView(topRow)

        // Lyrics Area (compact subtle tint box, GONE when no lyrics or showLyrics == false)
        lyricsBox = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
            setPadding(dp(10), dp(6), dp(10), dp(6))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(12).toFloat()
                setColor(Color.parseColor("#14FFFFFF"))
                setStroke(dp(1), Color.parseColor("#18FFFFFF"))
            }
            visibility = View.GONE
        }

        lyricCurrentView = TextView(context).apply {
            setTextColor(Color.parseColor("#EDE2FF"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            minLines = 1
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        lyricsBox.addView(lyricCurrentView)

        lyricNextView = TextView(context).apply {
            setTextColor(Color.parseColor("#8F89A0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            minLines = 1
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(2)
            }
            visibility = View.INVISIBLE
        }
        lyricsBox.addView(lyricNextView)
        expandedContainer.addView(lyricsBox)

        // Transport Controls Row: Previous + Play/Pause + Next
        val controlsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }

        prevBtn = createCircleGlyphButton(
            sizeDp = 34,
            bgColor = Color.parseColor("#1BFFFFFF"),
            iconColor = Color.parseColor("#F5F2FA"),
            glyph = Glyph.PREV,
            marginStartDp = 0
        ).apply {
            contentDescription = "Bài trước"
            setOnClickListener {
                if (!disposed) {
                    pulseButton(this)
                    listenerRef?.get()?.onPreviousClicked()
                }
            }
        }
        controlsRow.addView(prevBtn)

        playPauseBtn = createCircleGlyphButton(
            sizeDp = 38,
            bgColor = Color.parseColor("#D0BCFF"),
            iconColor = Color.parseColor("#1A1721"),
            glyph = Glyph.PLAY,
            marginStartDp = 12
        ).apply {
            contentDescription = "Phát / Tạm dừng"
            setOnClickListener {
                if (!disposed) {
                    pulseButton(this)
                    listenerRef?.get()?.onPlayPauseClicked()
                }
            }
        }
        controlsRow.addView(playPauseBtn)

        nextBtn = createCircleGlyphButton(
            sizeDp = 34,
            bgColor = Color.parseColor("#1BFFFFFF"),
            iconColor = Color.parseColor("#F5F2FA"),
            glyph = Glyph.NEXT,
            marginStartDp = 12
        ).apply {
            contentDescription = "Bài tiếp theo"
            setOnClickListener {
                if (!disposed) {
                    pulseButton(this)
                    listenerRef?.get()?.onNextClicked()
                }
            }
        }
        controlsRow.addView(nextBtn)

        expandedContainer.addView(controlsRow)

        addView(bubbleContainer)
        addView(expandedContainer)

        setupDragGesture(bubbleContainer, isBubbleTarget = true, tapCollapses = false)
        setupDragGesture(collapseHandleZone, isBubbleTarget = false, tapCollapses = true)
        setupDragGesture(expandedContainer, isBubbleTarget = false, tapCollapses = false)
    }

    private fun createCircleGlyphButton(
        sizeDp: Int,
        bgColor: Int,
        iconColor: Int,
        glyph: Glyph,
        marginStartDp: Int
    ): ImageView {
        val size = dp(sizeDp)
        val pad = dp((sizeDp * 0.25f).toInt().coerceAtLeast(6))
        return ImageView(context).apply {
            layoutParams = LinearLayout.LayoutParams(size, size).apply {
                marginStart = dp(marginStartDp)
            }
            setPadding(pad, pad, pad, pad)
            scaleType = ImageView.ScaleType.FIT_CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(bgColor)
            }
            setImageDrawable(YmsGlyphDrawable(glyph, iconColor))
            isClickable = true
            isFocusable = false
        }
    }

    fun setInteractionListener(listener: InteractionListener?) {
        listenerRef = if (listener != null) WeakReference(listener) else null
    }

    fun setWindowPositionProvider(provider: (() -> Pair<Int, Int>)?) {
        windowPosProvider = provider
    }

    fun bindState(state: FloatingBubbleController.FloatingState) {
        if (disposed) return

        val expandedChanged = currentExpanded != state.expanded
        currentExpanded = state.expanded

        if (expandedChanged) {
            bubbleContainer.animate().cancel()
            expandedContainer.animate().cancel()
            if (state.expanded) {
                bubbleContainer.visibility = View.GONE
                expandedContainer.visibility = View.VISIBLE
                expandedContainer.alpha = 0.72f
                expandedContainer.scaleX = 0.94f
                expandedContainer.scaleY = 0.94f
                expandedContainer.animate()
                    .alpha(1f)
                    .scaleX(1f)
                    .scaleY(1f)
                    .setDuration(170L)
                    .setInterpolator(DecelerateInterpolator())
                    .start()
            } else {
                expandedContainer.visibility = View.GONE
                bubbleContainer.visibility = View.VISIBLE
                bubbleContainer.alpha = 0.78f
                bubbleContainer.scaleX = 0.90f
                bubbleContainer.scaleY = 0.90f
                bubbleContainer.animate()
                    .alpha(1f)
                    .scaleX(1f)
                    .scaleY(1f)
                    .setDuration(150L)
                    .setInterpolator(DecelerateInterpolator())
                    .start()
            }
        }

        if (currentIsPlaying != state.isPlaying) {
            currentIsPlaying = state.isPlaying
            playPauseBtn.setImageDrawable(
                YmsGlyphDrawable(if (state.isPlaying) Glyph.PAUSE else Glyph.PLAY, Color.parseColor("#1A1721"))
            )
            bubblePlayDot.visibility = if (state.isPlaying) View.VISIBLE else View.GONE
            bubbleBgDrawable.setStroke(
                dp(1),
                Color.parseColor(if (state.isPlaying) "#78D0BCFF" else "#38FFFFFF")
            )
        }

        if (state.trackId.isNotBlank() && state.trackId != currentTrackId) {
            currentTrackId = state.trackId
            currentLyricSig = ""
            currentLyricStatus = ""
            lyricCurrentView.animate().cancel()
            lyricNextView.animate().cancel()
            lyricCurrentView.alpha = 1f
            lyricCurrentView.translationY = 0f
            lyricNextView.alpha = 1f
            lyricNextView.translationY = 0f
        }

        val nextTitle = state.title.ifBlank { "YMS Music" }
        if (nextTitle != currentTitle) {
            currentTitle = nextTitle
            titleView.text = nextTitle
        }

        val nextArtistRaw = state.artist.ifBlank { "YMS" }
        val nextArtist = if (state.album.isNotBlank() && state.album != "YMS Music" && state.album != nextArtistRaw) {
            "$nextArtistRaw · ${state.album}"
        } else {
            nextArtistRaw
        }
        if (nextArtist != currentArtist) {
            currentArtist = nextArtist
            artistView.text = nextArtist
        }

        val dur = state.durationSec.coerceAtLeast(0.0)
        val pos = state.positionSec.coerceAtLeast(0.0)
        val pct = if (dur > 0.0) ((pos / dur) * 1000.0).toInt().coerceIn(0, 1000) else 0
        if (pct != currentProgressPct) {
            currentProgressPct = pct
            progressBar.progress = pct
        }

        if (currentShowLyrics != state.showLyrics) {
            currentShowLyrics = state.showLyrics
            lyricsBox.visibility = if (state.showLyrics) View.VISIBLE else View.GONE
        }

        if (state.showLyrics) {
            val resolvedStatus = when {
                state.lyricStatus == "loading" -> "loading"
                state.lyricCurrent.isNotBlank() -> "ready"
                else -> "empty"
            }
            val nextSig = "$resolvedStatus|${state.lyricCurrent}|${state.lyricNext}"

            if (nextSig != currentLyricSig) {
                val hadPrevCue = currentLyricSig.isNotEmpty()
                val wasReady = currentLyricStatus == "ready"
                currentLyricSig = nextSig
                currentLyricStatus = resolvedStatus

                when (resolvedStatus) {
                    "loading" -> {
                        lyricCurrentView.animate().cancel()
                        lyricNextView.animate().cancel()
                        lyricCurrentView.alpha = 1f
                        lyricCurrentView.translationY = 0f
                        lyricCurrentView.setTextColor(Color.parseColor("#A39EB0"))
                        lyricCurrentView.text = "Đang tải lời bài hát..."
                        if (lyricNextView.visibility != View.INVISIBLE) {
                            lyricNextView.visibility = View.INVISIBLE
                        }
                    }

                    "ready" -> {
                        lyricCurrentView.setTextColor(Color.parseColor("#EDE2FF"))
                        if (lyricCurrentView.text.toString() != state.lyricCurrent) {
                            lyricCurrentView.text = state.lyricCurrent
                        }
                        if (state.lyricNext.isNotBlank()) {
                            if (lyricNextView.text.toString() != state.lyricNext) {
                                lyricNextView.text = state.lyricNext
                            }
                            if (lyricNextView.visibility != View.VISIBLE) {
                                lyricNextView.visibility = View.VISIBLE
                            }
                        } else if (lyricNextView.visibility != View.INVISIBLE) {
                            // Keep View.INVISIBLE instead of GONE to avoid layout reflow & height jump
                            lyricNextView.visibility = View.INVISIBLE
                        }

                        if (hadPrevCue && wasReady && state.lyricsAnimation && state.expanded) {
                            animateLyricCueTransition(state.animationStyle, state.lyricNext.isNotBlank())
                        } else {
                            lyricCurrentView.animate().cancel()
                            lyricNextView.animate().cancel()
                            lyricCurrentView.alpha = 1f
                            lyricCurrentView.translationY = 0f
                            lyricNextView.alpha = 1f
                            lyricNextView.translationY = 0f
                        }
                    }

                    else -> {
                        lyricCurrentView.animate().cancel()
                        lyricNextView.animate().cancel()
                        lyricCurrentView.alpha = 1f
                        lyricCurrentView.translationY = 0f
                        lyricCurrentView.setTextColor(Color.parseColor("#8A839C"))
                        lyricCurrentView.text = "♪ Chưa có lời bài hát"
                        if (lyricNextView.visibility != View.INVISIBLE) {
                            lyricNextView.visibility = View.INVISIBLE
                        }
                    }
                }
            }
        } else {
            currentLyricSig = ""
            currentLyricStatus = "hidden"
        }

        if (state.coverUrl != currentCoverUrl) {
            currentCoverUrl = state.coverUrl
            loadCoverAsync(state.coverUrl)
        }
    }

    private fun animateLyricCueTransition(style: String, hasNextLine: Boolean) {
        if (disposed) return
        val startOffsetDp: Float
        val startAlpha: Float
        val durationMs: Long

        when (style) {
            "slide" -> {
                startOffsetDp = 6f
                startAlpha = 0.30f
                durationMs = 170L
            }
            "highlight" -> {
                startOffsetDp = 1f
                startAlpha = 0.55f
                durationMs = 130L
            }
            else -> {
                startOffsetDp = 2.5f
                startAlpha = 0.35f
                durationMs = 150L
            }
        }

        lyricCurrentView.animate().cancel()
        lyricCurrentView.alpha = startAlpha
        lyricCurrentView.translationY = dp(startOffsetDp.toInt()).toFloat().coerceAtLeast(startOffsetDp * resources.displayMetrics.density)
        lyricCurrentView.animate()
            .alpha(1f)
            .translationY(0f)
            .setDuration(durationMs)
            .setInterpolator(DecelerateInterpolator())
            .start()

        if (hasNextLine && lyricNextView.visibility == View.VISIBLE) {
            lyricNextView.animate().cancel()
            lyricNextView.alpha = 0.45f
            lyricNextView.translationY = dp(3).toFloat()
            lyricNextView.animate()
                .alpha(1f)
                .translationY(0f)
                .setDuration(durationMs)
                .setInterpolator(DecelerateInterpolator())
                .start()
        }
    }

    private fun pulseButton(btn: View) {
        if (disposed) return
        btn.animate().cancel()
        btn.scaleX = 0.90f
        btn.scaleY = 0.90f
        btn.animate()
            .scaleX(1f)
            .scaleY(1f)
            .setDuration(130L)
            .setInterpolator(DecelerateInterpolator())
            .start()
    }

    private fun resetHoldCueVisual() {
        bubbleContainer.animate().cancel()
        if (bubbleContainer.scaleX != 1f || bubbleContainer.scaleY != 1f || bubbleContainer.alpha != 1f) {
            bubbleContainer.scaleX = 1f
            bubbleContainer.scaleY = 1f
            bubbleContainer.alpha = 1f
        }
    }

    @Suppress("ClickableViewAccessibility")
    private fun setupDragGesture(target: View, isBubbleTarget: Boolean, tapCollapses: Boolean) {
        target.setOnTouchListener { _, event ->
            if (disposed) return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    activePointerId = event.getPointerId(0)
                    downRawX = event.rawX
                    downRawY = event.rawY
                    dragOriginRawX = event.rawX
                    dragOriginRawY = event.rawY
                    isDragging = false
                    holdCancelledByMove = false
                    longPressTriggered = false
                    val pos = windowPosProvider?.invoke() ?: Pair(0, 0)
                    dragStartWinX = pos.first
                    dragStartWinY = pos.second
                    mainHandler.removeCallbacks(holdCueRunnable)
                    mainHandler.removeCallbacks(longPressRunnable)
                    if (isBubbleTarget) {
                        mainHandler.postDelayed(holdCueRunnable, 220L)
                        mainHandler.postDelayed(longPressRunnable, FloatingBubbleController.LONG_PRESS_RESTORE_MS)
                    }
                    true
                }

                MotionEvent.ACTION_POINTER_DOWN -> {
                    // Ignore secondary fingers cleanly without jittering window coordinates
                    true
                }

                MotionEvent.ACTION_MOVE -> {
                    if (activePointerId == MotionEvent.INVALID_POINTER_ID) return@setOnTouchListener false
                    val ptrIdx = event.findPointerIndex(activePointerId)
                    if (ptrIdx != 0) return@setOnTouchListener true

                    val rawDxFromDown = event.rawX - downRawX
                    val rawDyFromDown = event.rawY - downRawY
                    val distSq = (rawDxFromDown * rawDxFromDown) + (rawDyFromDown * rawDyFromDown)

                    if (!holdCancelledByMove && distSq > (holdCancelSlopPx * holdCancelSlopPx)) {
                        holdCancelledByMove = true
                        mainHandler.removeCallbacks(holdCueRunnable)
                        mainHandler.removeCallbacks(longPressRunnable)
                        if (isBubbleTarget) resetHoldCueVisual()
                    }

                    if (!isDragging && distSq > (dragSlopPx * dragSlopPx)) {
                        isDragging = true
                        holdCancelledByMove = true
                        mainHandler.removeCallbacks(holdCueRunnable)
                        mainHandler.removeCallbacks(longPressRunnable)
                        if (isBubbleTarget) resetHoldCueVisual()
                        // Refresh start window position & capture drag origin right here to avoid any sudden jump
                        val pos = windowPosProvider?.invoke() ?: Pair(dragStartWinX, dragStartWinY)
                        dragStartWinX = pos.first
                        dragStartWinY = pos.second
                        dragOriginRawX = event.rawX
                        dragOriginRawY = event.rawY
                        listenerRef?.get()?.onDragStarted()
                    }

                    if (isDragging) {
                        val dx = (event.rawX - dragOriginRawX).toInt()
                        val dy = (event.rawY - dragOriginRawY).toInt()
                        listenerRef?.get()?.onDragMoved(dx, dy, dragStartWinX, dragStartWinY)
                    }
                    true
                }

                MotionEvent.ACTION_POINTER_UP -> {
                    val liftedId = event.getPointerId(event.actionIndex)
                    if (liftedId == activePointerId) {
                        mainHandler.removeCallbacks(holdCueRunnable)
                        mainHandler.removeCallbacks(longPressRunnable)
                        if (isBubbleTarget) resetHoldCueVisual()
                        activePointerId = MotionEvent.INVALID_POINTER_ID
                        if (isDragging) {
                            isDragging = false
                            listenerRef?.get()?.onDragEnded()
                        }
                    }
                    true
                }

                MotionEvent.ACTION_UP -> {
                    mainHandler.removeCallbacks(holdCueRunnable)
                    mainHandler.removeCallbacks(longPressRunnable)
                    if (isBubbleTarget) resetHoldCueVisual()
                    val wasValidPointer = activePointerId != MotionEvent.INVALID_POINTER_ID
                    activePointerId = MotionEvent.INVALID_POINTER_ID

                    if (isDragging) {
                        isDragging = false
                        listenerRef?.get()?.onDragEnded()
                    } else if (wasValidPointer && !longPressTriggered && !holdCancelledByMove) {
                        if (isBubbleTarget) {
                            listenerRef?.get()?.onToggleExpanded(true)
                        } else if (tapCollapses) {
                            listenerRef?.get()?.onToggleExpanded(false)
                        }
                    }
                    true
                }

                MotionEvent.ACTION_CANCEL -> {
                    mainHandler.removeCallbacks(holdCueRunnable)
                    mainHandler.removeCallbacks(longPressRunnable)
                    if (isBubbleTarget) resetHoldCueVisual()
                    activePointerId = MotionEvent.INVALID_POINTER_ID
                    if (isDragging) {
                        isDragging = false
                        listenerRef?.get()?.onDragEnded()
                    }
                    true
                }

                else -> false
            }
        }
    }

    private fun loadCoverAsync(urlStr: String) {
        activeCoverTask?.cancel(true)
        activeCoverTask = null

        val trimmed = urlStr.trim()
        if (trimmed.isEmpty()) {
            applyFallbackLogoCover()
            return
        }

        val executor = coverExecutor ?: return
        val selfRef = WeakReference(this)
        activeCoverTask = executor.submit {
            var bmp: Bitmap? = null
            try {
                if (trimmed.startsWith("data:image", ignoreCase = true)) {
                    val comma = trimmed.indexOf(',')
                    if (comma > 0 && trimmed.substring(0, comma).contains("base64", ignoreCase = true)) {
                        val bytes = Base64.decode(trimmed.substring(comma + 1), Base64.DEFAULT)
                        bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                    }
                } else if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
                    val conn = (URL(trimmed).openConnection() as? HttpURLConnection)?.apply {
                        connectTimeout = 4000
                        readTimeout = 4000
                        instanceFollowRedirects = true
                    }
                    if (conn != null) {
                        try {
                            if (conn.responseCode in 200..299) {
                                val opts = BitmapFactory.Options().apply {
                                    inSampleSize = 2
                                    inPreferredConfig = Bitmap.Config.RGB_565
                                }
                                conn.inputStream.use { stream ->
                                    bmp = BitmapFactory.decodeStream(stream, null, opts)
                                }
                            }
                            } finally {
                                conn.disconnect()
                            }
                        }
                    } else if (trimmed.startsWith("content://", ignoreCase = true)) {
                        val contentUri = Uri.parse(trimmed)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            bmp = try {
                                context.contentResolver.loadThumbnail(contentUri, Size(240, 240), null)
                            } catch (_: Throwable) {
                                null
                            }
                        }
                        if (bmp == null) {
                            val mmr = MediaMetadataRetriever()
                            try {
                                mmr.setDataSource(context, contentUri)
                                val embedded = mmr.embeddedPicture
                                if (embedded != null && embedded.isNotEmpty()) {
                                    val opts = BitmapFactory.Options().apply {
                                        inSampleSize = 2
                                        inPreferredConfig = Bitmap.Config.RGB_565
                                    }
                                    bmp = BitmapFactory.decodeByteArray(embedded, 0, embedded.size, opts)
                                }
                            } finally {
                                try { mmr.release() } catch (_: Throwable) {}
                            }
                        }
                    }
                } catch (_: Throwable) {
                    bmp = null
                }

            val resolved = bmp
            mainHandler.post {
                val view = selfRef.get() ?: run {
                    resolved?.recycle()
                    return@post
                }
                if (view.disposed || view.currentCoverUrl != urlStr) {
                    resolved?.recycle()
                    return@post
                }
                if (resolved != null) {
                    val old = view.loadedCoverBitmap
                    view.loadedCoverBitmap = resolved
                    view.bubbleArtView.setImageBitmap(resolved)
                    view.cardArtView.setImageBitmap(resolved)
                    if (old != null && old != resolved && !old.isRecycled) {
                        old.recycle()
                    }
                } else {
                    view.applyFallbackLogoCover()
                }
            }
        }
    }

    private fun applyFallbackLogoCover() {
        if (disposed) return
        val old = loadedCoverBitmap
        loadedCoverBitmap = null
        bubbleArtView.setImageDrawable(fallbackLogoDrawable)
        cardArtView.setImageDrawable(fallbackLogoDrawable)
        if (old != null && !old.isRecycled) {
            old.recycle()
        }
    }

    fun dispose() {
        if (disposed) return
        disposed = true

        mainHandler.removeCallbacksAndMessages(null)
        bubbleContainer.animate().cancel()
        expandedContainer.animate().cancel()
        lyricCurrentView.animate().cancel()
        lyricNextView.animate().cancel()
        prevBtn.animate().cancel()
        playPauseBtn.animate().cancel()
        nextBtn.animate().cancel()

        activeCoverTask?.cancel(true)
        activeCoverTask = null
        coverExecutor?.shutdownNow()
        coverExecutor = null

        bubbleContainer.setOnTouchListener(null)
        collapseHandleZone.setOnTouchListener(null)
        expandedContainer.setOnTouchListener(null)
        collapseBtn.setOnClickListener(null)
        restoreBtn.setOnClickListener(null)
        closeBtn.setOnClickListener(null)
        prevBtn.setOnClickListener(null)
        playPauseBtn.setOnClickListener(null)
        nextBtn.setOnClickListener(null)

        bubbleArtView.setImageDrawable(null)
        cardArtView.setImageDrawable(null)
        loadedCoverBitmap?.let {
            if (!it.isRecycled) it.recycle()
        }
        loadedCoverBitmap = null

        listenerRef = null
        windowPosProvider = null
    }

    override fun onConfigurationChanged(newConfig: Configuration?) {
        super.onConfigurationChanged(newConfig)
        if (!disposed) {
            mainHandler.removeCallbacks(configChangeNotifyRunnable)
            mainHandler.postDelayed(configChangeNotifyRunnable, 60L)
        }
    }

    override fun onDetachedFromWindow() {
        mainHandler.removeCallbacksAndMessages(null)
        super.onDetachedFromWindow()
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }

    /**
     * Crisp YMS brand badge fallback Drawable when album art is absent.
     */
    private class YmsBrandLogoDrawable : Drawable() {
        private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val notePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#D0BCFF")
            style = Paint.Style.FILL
        }
        private val stemPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#D0BCFF")
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
        }
        private var lastW = -1
        private var lastH = -1

        override fun draw(canvas: Canvas) {
            val w = bounds.width().toFloat()
            val h = bounds.height().toFloat()
            if (w <= 0f || h <= 0f) return
            if (w.toInt() != lastW || h.toInt() != lastH) {
                lastW = w.toInt()
                lastH = h.toInt()
                bgPaint.shader = LinearGradient(
                    0f, 0f, w, h,
                    Color.parseColor("#2A2140"),
                    Color.parseColor("#14111C"),
                    Shader.TileMode.CLAMP
                )
            }
            val rect = RectF(bounds)
            canvas.drawRect(rect, bgPaint)

            val cx = bounds.left + w * 0.5f
            val cy = bounds.top + h * 0.5f
            val u = minOf(w, h) * 0.08f
            stemPaint.strokeWidth = u * 1.3f

            canvas.drawCircle(cx - u * 1.4f, cy + u * 2.1f, u * 1.35f, notePaint)
            canvas.drawCircle(cx + u * 2.1f, cy + u * 1.4f, u * 1.35f, notePaint)
            canvas.drawLine(cx - u * 0.35f, cy + u * 2.0f, cx - u * 0.35f, cy - u * 2.4f, stemPaint)
            canvas.drawLine(cx + u * 3.15f, cy + u * 1.3f, cx + u * 3.15f, cy - u * 3.0f, stemPaint)
            canvas.drawLine(cx - u * 0.35f, cy - u * 2.4f, cx + u * 3.15f, cy - u * 3.0f, stemPaint)
        }

        override fun setAlpha(alpha: Int) {
            bgPaint.alpha = alpha
            notePaint.alpha = alpha
            stemPaint.alpha = alpha
        }

        override fun setColorFilter(colorFilter: ColorFilter?) {
            bgPaint.colorFilter = colorFilter
            notePaint.colorFilter = colorFilter
            stemPaint.colorFilter = colorFilter
        }

        @Deprecated("Deprecated in Java")
        override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
    }

    /**
     * Crisp geometric vector-path icon Drawable for transport and window utility controls.
     */
    private class YmsGlyphDrawable(
        private val glyph: Glyph,
        color: Int
    ) : Drawable() {
        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color
            style = Paint.Style.FILL
        }
        private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        private val path = Path()

        override fun draw(canvas: Canvas) {
            val w = bounds.width().toFloat()
            val h = bounds.height().toFloat()
            if (w <= 0f || h <= 0f) return
            val l = bounds.left.toFloat()
            val t = bounds.top.toFloat()
            val cx = l + w * 0.5f
            val cy = t + h * 0.5f
            strokePaint.strokeWidth = minOf(w, h) * 0.14f
            path.reset()

            when (glyph) {
                Glyph.PLAY -> {
                    val offX = w * 0.06f
                    path.moveTo(l + w * 0.28f + offX, t + h * 0.18f)
                    path.lineTo(l + w * 0.80f + offX, cy)
                    path.lineTo(l + w * 0.28f + offX, t + h * 0.82f)
                    path.close()
                    canvas.drawPath(path, fillPaint)
                }

                Glyph.PAUSE -> {
                    val barW = w * 0.20f
                    val barH = h * 0.62f
                    val topY = cy - barH * 0.5f
                    val botY = cy + barH * 0.5f
                    val gap = w * 0.14f
                    val r = barW * 0.35f
                    canvas.drawRoundRect(RectF(cx - gap * 0.5f - barW, topY, cx - gap * 0.5f, botY), r, r, fillPaint)
                    canvas.drawRoundRect(RectF(cx + gap * 0.5f, topY, cx + gap * 0.5f + barW, botY), r, r, fillPaint)
                }

                Glyph.NEXT -> {
                    path.moveTo(l + w * 0.18f, t + h * 0.22f)
                    path.lineTo(l + w * 0.62f, cy)
                    path.lineTo(l + w * 0.18f, t + h * 0.78f)
                    path.close()
                    canvas.drawPath(path, fillPaint)
                    val barL = l + w * 0.70f
                    val barR = l + w * 0.84f
                    canvas.drawRoundRect(RectF(barL, t + h * 0.22f, barR, t + h * 0.78f), w * 0.05f, w * 0.05f, fillPaint)
                }

                Glyph.PREV -> {
                    val barL = l + w * 0.16f
                    val barR = l + w * 0.30f
                    canvas.drawRoundRect(RectF(barL, t + h * 0.22f, barR, t + h * 0.78f), w * 0.05f, w * 0.05f, fillPaint)
                    path.moveTo(l + w * 0.82f, t + h * 0.22f)
                    path.lineTo(l + w * 0.38f, cy)
                    path.lineTo(l + w * 0.82f, t + h * 0.78f)
                    path.close()
                    canvas.drawPath(path, fillPaint)
                }

                Glyph.COLLAPSE -> {
                    path.moveTo(l + w * 0.22f, t + h * 0.38f)
                    path.lineTo(cx, t + h * 0.64f)
                    path.lineTo(l + w * 0.78f, t + h * 0.38f)
                    canvas.drawPath(path, strokePaint)
                }

                Glyph.RESTORE -> {
                    path.moveTo(l + w * 0.28f, t + h * 0.72f)
                    path.lineTo(l + w * 0.72f, t + h * 0.28f)
                    path.moveTo(l + w * 0.36f, t + h * 0.28f)
                    path.lineTo(l + w * 0.72f, t + h * 0.28f)
                    path.lineTo(l + w * 0.72f, t + h * 0.64f)
                    canvas.drawPath(path, strokePaint)
                }

                Glyph.CLOSE -> {
                    val pad = 0.26f
                    canvas.drawLine(l + w * pad, t + h * pad, l + w * (1f - pad), t + h * (1f - pad), strokePaint)
                    canvas.drawLine(l + w * (1f - pad), t + h * pad, l + w * pad, t + h * (1f - pad), strokePaint)
                }
            }
        }

        override fun setAlpha(alpha: Int) {
            fillPaint.alpha = alpha
            strokePaint.alpha = alpha
        }

        override fun setColorFilter(colorFilter: ColorFilter?) {
            fillPaint.colorFilter = colorFilter
            strokePaint.colorFilter = colorFilter
        }

        @Deprecated("Deprecated in Java")
        override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
    }
}
