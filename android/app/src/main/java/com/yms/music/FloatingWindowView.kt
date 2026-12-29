package com.yms.music

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ArgbEvaluator
import android.animation.ValueAnimator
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
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewOutlineProvider
import android.view.animation.DecelerateInterpolator
import android.view.animation.LinearInterpolator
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
import kotlin.math.roundToInt

/**
 * Redesigned Floating Overlay UI for YMS local music playback.
 * - Collapsed state: compact 56dp circular bubble with dynamic cover-tinted ring & play dot.
 * - Expanded state: sleek horizontal floating card (~320dp x 100dp) featuring:
 *   • Left-aligned rounded album cover (68dp) with smooth crossfade on track change
 *   • Dynamic softly-blurred cover backdrop generated once per track off the main thread
 *     (zero continuous RenderEffect/blur cost, works smoothly on Android 8.0–15+)
 *   • Bold single-line title + muted artist + compact utility buttons (collapse/restore/close)
 *   • Single unboxed current lyric line with self-driven smooth horizontal marquee
 *     (moderate reading speed ~30dp/s, soft edge fades, zero focus dependency on overlays)
 *   • Compact transport controls (prev / dynamic-accent play-pause / next)
 *   • Edge-to-edge slim progress bar clipped cleanly along the bottom rounded edge
 * - Bound strictly to Application Context; releases all animators, handlers, executors, and bitmaps in dispose().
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

    private data class CoverRenderBundle(
        val coverBitmap: Bitmap,
        val backdropBitmap: Bitmap,
        val accentColor: Int,
        val accentIconColor: Int,
        val darkTintColor: Int,
        val lyricTextColor: Int
    )

    companion object {
        private const val DEFAULT_ACCENT = 0xFFD0BCFF.toInt()
        private const val DEFAULT_ICON_ON_ACCENT = 0xFF1A1525.toInt()
        private const val DEFAULT_DARK_TINT = 0xFF141020.toInt()
        private const val DEFAULT_LYRIC_COLOR = 0xFFF3ECFF.toInt()
        private const val CARD_CORNER_DP = 20
        private const val COVER_SIZE_DP = 68
        private const val COVER_CORNER_DP = 14
        private const val PROGRESS_HEIGHT_DP = 3
        private const val BACKDROP_FADE_MS = 360L
        private const val COVER_FADE_MS = 280L
        private const val TINT_ANIM_MS = 320L
        private const val MAX_REMOTE_ARTWORK_BYTES = 4 * 1024 * 1024
        private const val MARQUEE_SPEED_DP_PER_SEC = 30f
        private const val MARQUEE_START_PAUSE_MS = 950L
        private const val MARQUEE_END_PAUSE_MS = 1150L
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private val dragSlopPx = maxOf(touchSlop, dp(8))
    private val holdCancelSlopPx = maxOf((touchSlop * 0.6f).toInt(), dp(6))
    private var listenerRef: WeakReference<InteractionListener>? = null
    private val argbEvaluator = ArgbEvaluator()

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
    private var currentAccentColor = DEFAULT_ACCENT
    private var currentIconOnAccent = DEFAULT_ICON_ON_ACCENT
    private var currentDarkTint = DEFAULT_DARK_TINT
    private var currentLyricTint = DEFAULT_LYRIC_COLOR

    // Async cover sequencing guard
    @Volatile
    private var coverRequestSeq = 0L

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
    private val bubblePlayDotBg: GradientDrawable

    // Expanded Horizontal Card Views
    private val expandedContainer: FrameLayout
    private val backdropImagePrev: ImageView
    private val backdropImageCurr: ImageView
    private val backdropScrimView: View
    private val backdropScrimDrawable: GradientDrawable
    private val borderOverlayDrawable: GradientDrawable
    private val collapseHandleZone: FrameLayout

    private val cardArtFrame: FrameLayout
    private val cardArtPrev: ImageView
    private val cardArtCurr: ImageView

    private val titleView: TextView
    private val artistView: TextView
    private val lyricMarqueeView: SingleLineMarqueeView
    private val progressBar: ProgressBar
    private val progressFillDrawable: GradientDrawable

    private val collapseBtn: ImageView
    private val restoreBtn: ImageView
    private val restoreIconBg: GradientDrawable
    private val closeBtn: ImageView

    private val prevBtn: ImageView
    private val playPauseBtn: ImageView
    private val playPauseBgDrawable: GradientDrawable
    private val nextBtn: ImageView

    // Active animators for clean cancellation
    private var tintAnimator: ValueAnimator? = null

    // Async cover & palette processor
    private var coverExecutor: ExecutorService? = Executors.newSingleThreadExecutor()
    private var activeCoverTask: Future<*>? = null
    private var displayedCoverBitmap: Bitmap? = null
    private var outgoingCoverBitmap: Bitmap? = null
    private var displayedBackdropBitmap: Bitmap? = null
    private var outgoingBackdropBitmap: Bitmap? = null

    private val fallbackLogoDrawable = YmsBrandLogoDrawable()
    private val fallbackBackdropDrawable: GradientDrawable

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
        bubblePlayDotBg = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(DEFAULT_ACCENT)
            setStroke(dp(2), Color.parseColor("#FF15121E"))
        }
        bubblePlayDot = View(context).apply {
            layoutParams = LayoutParams(dotSize, dotSize, Gravity.BOTTOM or Gravity.END).apply {
                setMargins(0, 0, dp(2), dp(2))
            }
            background = bubblePlayDotBg
            visibility = View.GONE
        }
        bubbleContainer.addView(bubblePlayDot)

        // ------------------------------------------------------------------
        // 2. EXPANDED STATE: Sleek horizontal card with dynamic blurred cover backdrop
        // ------------------------------------------------------------------
        val cardRadiusPx = dp(CARD_CORNER_DP).toFloat()
        fallbackBackdropDrawable = GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            intArrayOf(Color.parseColor("#2B2242"), Color.parseColor("#130F1D"))
        )

        expandedContainer = FrameLayout(context).apply {
            layoutParams = LayoutParams(dp(FloatingBubbleController.EXPANDED_WIDTH_DP), LayoutParams.WRAP_CONTENT)
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = cardRadiusPx
                setColor(DEFAULT_DARK_TINT)
            }
            elevation = dp(10).toFloat()
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(0, 0, view.width, view.height, cardRadiusPx)
                }
            }
            visibility = View.GONE
        }

        // Layer 1 & 2: Crossfading soft blurred cover backdrop bitmaps
        backdropImagePrev = ImageView(context).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
            scaleType = ImageView.ScaleType.CENTER_CROP
            alpha = 0f
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        expandedContainer.addView(backdropImagePrev)

        backdropImageCurr = ImageView(context).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
            scaleType = ImageView.ScaleType.CENTER_CROP
            setImageDrawable(fallbackBackdropDrawable)
            alpha = 1f
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        expandedContainer.addView(backdropImageCurr)

        // Layer 3: Contrast scrim gradient (keeps text effortlessly readable on light or dark covers)
        backdropScrimDrawable = buildScrimDrawable(DEFAULT_DARK_TINT)
        backdropScrimView = View(context).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
            background = backdropScrimDrawable
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        expandedContainer.addView(backdropScrimView)

        // Layer 4: Foreground content stack (horizontal main row + bottom-edge progress bar)
        val mainContentRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = dp(PROGRESS_HEIGHT_DP)
            }
            setPadding(dp(11), dp(12), dp(11), dp(11))
        }

        // Left: Rounded album cover with 2-layer crossfade
        val coverSize = dp(COVER_SIZE_DP)
        val coverRadiusPx = dp(COVER_CORNER_DP).toFloat()
        cardArtFrame = FrameLayout(context).apply {
            layoutParams = LinearLayout.LayoutParams(coverSize, coverSize).apply {
                marginEnd = dp(11)
            }
            elevation = dp(4).toFloat()
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(0, 0, view.width, view.height, coverRadiusPx)
                }
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = coverRadiusPx
                setColor(Color.parseColor("#211A30"))
            }
        }
        cardArtPrev = ImageView(context).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
            scaleType = ImageView.ScaleType.CENTER_CROP
            alpha = 0f
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        cardArtCurr = ImageView(context).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
            scaleType = ImageView.ScaleType.CENTER_CROP
            setImageDrawable(fallbackLogoDrawable)
            alpha = 1f
        }
        cardArtFrame.addView(cardArtPrev)
        cardArtFrame.addView(cardArtCurr)
        mainContentRow.addView(cardArtFrame)

        // Right column: (Title/Artist + Util buttons) stacked over (1-line Marquee Lyric + Transport controls)
        val rightColumn = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f)
            gravity = Gravity.CENTER_VERTICAL
        }

        // Top sub-row: Meta + utility icons
        val metaRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }

        val metaTextCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(6)
            }
        }

        titleView = TextView(context).apply {
            text = "YMS Music"
            setTextColor(Color.parseColor("#F8F6FC"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            minLines = 1
            maxLines = 1
            includeFontPadding = false
            ellipsize = TextUtils.TruncateAt.END
        }
        metaTextCol.addView(titleView)

        artistView = TextView(context).apply {
            text = "YMS"
            setTextColor(Color.parseColor("#CCF0EAF9"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            minLines = 1
            maxLines = 1
            includeFontPadding = false
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(2)
            }
        }
        metaTextCol.addView(artistView)
        metaRow.addView(metaTextCol)

        val utilRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }

        collapseBtn = createCircleGlyphButton(
            sizeDp = 24,
            bgColor = Color.parseColor("#24FFFFFF"),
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

        restoreIconBg = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#24FFFFFF"))
        }
        restoreBtn = createCircleGlyphButton(
            sizeDp = 24,
            bgColor = Color.parseColor("#24FFFFFF"),
            iconColor = DEFAULT_ACCENT,
            glyph = Glyph.RESTORE,
            marginStartDp = 4
        ).apply {
            background = restoreIconBg
            contentDescription = "Mở YMS"
            setOnClickListener {
                if (!disposed) listenerRef?.get()?.onRestoreAppClicked()
            }
        }
        utilRow.addView(restoreBtn)

        closeBtn = createCircleGlyphButton(
            sizeDp = 24,
            bgColor = Color.parseColor("#28FF6B81"),
            iconColor = Color.parseColor("#FFC2CC"),
            glyph = Glyph.CLOSE,
            marginStartDp = 4
        ).apply {
            contentDescription = "Đóng"
            setOnClickListener {
                if (!disposed) listenerRef?.get()?.onCloseClicked()
            }
        }
        utilRow.addView(closeBtn)

        metaRow.addView(utilRow)
        rightColumn.addView(metaRow)

        // Bottom sub-row: Unboxed single-line marquee lyric + compact transport controls
        val lyricAndControlsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }

        lyricMarqueeView = SingleLineMarqueeView(context).apply {
            layoutParams = LinearLayout.LayoutParams(0, dp(22), 1f).apply {
                marginEnd = dp(8)
            }
            setTextColor(DEFAULT_LYRIC_COLOR)
            setTextSizeSp(12f)
            setSpeedDpPerSec(MARQUEE_SPEED_DP_PER_SEC)
        }
        lyricAndControlsRow.addView(lyricMarqueeView)

        val controlsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }

        prevBtn = createCircleGlyphButton(
            sizeDp = 26,
            bgColor = Color.parseColor("#22FFFFFF"),
            iconColor = Color.parseColor("#F7F4FC"),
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

        playPauseBgDrawable = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(DEFAULT_ACCENT)
        }
        playPauseBtn = createCircleGlyphButton(
            sizeDp = 30,
            bgColor = DEFAULT_ACCENT,
            iconColor = DEFAULT_ICON_ON_ACCENT,
            glyph = Glyph.PLAY,
            marginStartDp = 5
        ).apply {
            background = playPauseBgDrawable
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
            sizeDp = 26,
            bgColor = Color.parseColor("#22FFFFFF"),
            iconColor = Color.parseColor("#F7F4FC"),
            glyph = Glyph.NEXT,
            marginStartDp = 5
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

        lyricAndControlsRow.addView(controlsRow)
        rightColumn.addView(lyricAndControlsRow)
        mainContentRow.addView(rightColumn)
        expandedContainer.addView(mainContentRow)

        // Subtle top grab pill (tap to collapse, drag to move)
        collapseHandleZone = FrameLayout(context).apply {
            layoutParams = LayoutParams(dp(96), dp(11), Gravity.TOP or Gravity.CENTER_HORIZONTAL)
            contentDescription = "Vùng thu gọn"
        }
        val handlePill = View(context).apply {
            layoutParams = LayoutParams(dp(28), dpF(2.5f).toInt().coerceAtLeast(2), Gravity.CENTER)
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(2).toFloat()
                setColor(Color.parseColor("#44FFFFFF"))
            }
        }
        collapseHandleZone.addView(handlePill)
        expandedContainer.addView(collapseHandleZone)

        // Edge-to-edge slim bottom progress bar clipped cleanly inside card corner radius
        progressFillDrawable = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            setColor(DEFAULT_ACCENT)
        }
        progressBar = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, dp(PROGRESS_HEIGHT_DP), Gravity.BOTTOM)
            max = 1000
            progress = 0
            val trackBg = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                setColor(Color.parseColor("#2CFFFFFF"))
            }
            val clipFill = ClipDrawable(progressFillDrawable, Gravity.START, ClipDrawable.HORIZONTAL)
            progressDrawable = LayerDrawable(arrayOf(trackBg, clipFill)).apply {
                setId(0, android.R.id.background)
                setId(1, android.R.id.progress)
            }
        }
        expandedContainer.addView(progressBar)

        // Layer 5: Crisp accent-tinted hairline border overlay
        borderOverlayDrawable = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = cardRadiusPx
            setColor(Color.TRANSPARENT)
            setStroke(dp(1), withAlpha(DEFAULT_ACCENT, 0x48))
        }
        val borderView = View(context).apply {
            layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
            background = borderOverlayDrawable
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        expandedContainer.addView(borderView)

        addView(bubbleContainer)
        addView(expandedContainer)

        setupDragGesture(bubbleContainer, isBubbleTarget = true, tapCollapses = false)
        setupDragGesture(collapseHandleZone, isBubbleTarget = false, tapCollapses = true)
        setupDragGesture(expandedContainer, isBubbleTarget = false, tapCollapses = false)
    }

    private fun buildScrimDrawable(baseDarkColor: Int): GradientDrawable {
        val topLeft = withAlpha(baseDarkColor, 0x9E)
        val mid = withAlpha(baseDarkColor, 0xBE)
        val bottomRight = withAlpha(0xFF0A0810.toInt(), 0xD6)
        return GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            intArrayOf(topLeft, mid, bottomRight)
        )
    }

    private fun createCircleGlyphButton(
        sizeDp: Int,
        bgColor: Int,
        iconColor: Int,
        glyph: Glyph,
        marginStartDp: Int
    ): ImageView {
        val size = dp(sizeDp)
        val pad = dp((sizeDp * 0.25f).toInt().coerceAtLeast(5))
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
                    .setDuration(180L)
                    .setInterpolator(DecelerateInterpolator())
                    .start()
                lyricMarqueeView.setActive(state.showLyrics && state.isPlaying)
            } else {
                lyricMarqueeView.setActive(false)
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

        val playingChanged = currentIsPlaying != state.isPlaying
        if (playingChanged) {
            currentIsPlaying = state.isPlaying
            playPauseBtn.setImageDrawable(
                YmsGlyphDrawable(if (state.isPlaying) Glyph.PAUSE else Glyph.PLAY, currentIconOnAccent)
            )
            bubblePlayDot.visibility = if (state.isPlaying) View.VISIBLE else View.GONE
            bubbleBgDrawable.setStroke(
                dp(1),
                if (state.isPlaying) withAlpha(currentAccentColor, 0x90) else Color.parseColor("#38FFFFFF")
            )
        }

        val trackSwitched = state.trackId.isNotBlank() && currentTrackId.isNotBlank() && state.trackId != currentTrackId
        if (state.trackId.isNotBlank() && state.trackId != currentTrackId) {
            currentTrackId = state.trackId
            currentLyricSig = ""
            currentLyricStatus = ""
        }

        val nextTitle = state.title.ifBlank { "YMS Music" }
        if (nextTitle != currentTitle) {
            currentTitle = nextTitle
            if (trackSwitched && state.expanded) {
                animateTextRefresh(titleView, nextTitle, 240L)
            } else {
                titleView.animate().cancel()
                titleView.alpha = 1f
                titleView.translationY = 0f
                titleView.text = nextTitle
            }
        }

        val nextArtistRaw = state.artist.ifBlank { "YMS" }
        val nextArtist = if (state.album.isNotBlank() && state.album != "YMS Music" && state.album != nextArtistRaw) {
            "$nextArtistRaw · ${state.album}"
        } else {
            nextArtistRaw
        }
        if (nextArtist != currentArtist) {
            currentArtist = nextArtist
            if (trackSwitched && state.expanded) {
                animateTextRefresh(artistView, nextArtist, 270L)
            } else {
                artistView.animate().cancel()
                artistView.alpha = 1f
                artistView.translationY = 0f
                artistView.text = nextArtist
            }
        }

        // Progress tick ONLY updates the slim bottom bar; never disturbs lyric marquee
        val dur = state.durationSec.coerceAtLeast(0.0)
        val pos = state.positionSec.coerceAtLeast(0.0)
        val pct = if (dur > 0.0) ((pos / dur) * 1000.0).toInt().coerceIn(0, 1000) else 0
        if (pct != currentProgressPct) {
            currentProgressPct = pct
            progressBar.progress = pct
        }

        if (currentShowLyrics != state.showLyrics) {
            currentShowLyrics = state.showLyrics
            lyricMarqueeView.visibility = if (state.showLyrics) View.VISIBLE else View.GONE
            if (!state.showLyrics) {
                lyricMarqueeView.setActive(false)
            }
        }

        if (state.showLyrics) {
            val resolvedStatus = when {
                state.lyricStatus == "loading" -> "loading"
                state.lyricCurrent.isNotBlank() -> "ready"
                else -> "empty"
            }
            val nextSig = "$resolvedStatus|${state.lyricCurrent}"

            if (nextSig != currentLyricSig) {
                val hadPrevCue = currentLyricSig.isNotEmpty()
                val wasReady = currentLyricStatus == "ready"
                currentLyricSig = nextSig
                currentLyricStatus = resolvedStatus

                when (resolvedStatus) {
                    "loading" -> {
                        lyricMarqueeView.setTextColor(Color.parseColor("#B8FFFFFF"))
                        lyricMarqueeView.setLyricText("Đang tải lời bài hát...", animateChange = false, allowScroll = false)
                    }

                    "ready" -> {
                        lyricMarqueeView.setTextColor(currentLyricTint)
                        val shouldAnimateCue = hadPrevCue && wasReady && state.lyricsAnimation && state.expanded
                        lyricMarqueeView.setLyricText(state.lyricCurrent, animateChange = shouldAnimateCue, allowScroll = true)
                    }

                    else -> {
                        lyricMarqueeView.setTextColor(Color.parseColor("#9EFFFFFF"))
                        lyricMarqueeView.setLyricText("♪ Chưa có lời bài hát", animateChange = false, allowScroll = false)
                    }
                }
            }
            lyricMarqueeView.setActive(state.expanded && state.isPlaying)
        } else {
            currentLyricSig = ""
            currentLyricStatus = "hidden"
        }

        if (state.coverUrl != currentCoverUrl) {
            currentCoverUrl = state.coverUrl
            loadCoverAsync(state.coverUrl)
        }
    }

    private fun animateTextRefresh(view: TextView, newText: String, durationMs: Long) {
        view.animate().cancel()
        view.alpha = 0.25f
        view.translationY = dpF(3f)
        view.text = newText
        view.animate()
            .alpha(1f)
            .translationY(0f)
            .setDuration(durationMs)
            .setInterpolator(DecelerateInterpolator(1.5f))
            .start()
    }

    private fun pulseButton(btn: View) {
        if (disposed) return
        btn.animate().cancel()
        btn.scaleX = 0.88f
        btn.scaleY = 0.88f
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

                MotionEvent.ACTION_POINTER_DOWN -> true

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
        val reqSeq = ++coverRequestSeq

        val trimmed = urlStr.trim()
        if (trimmed.isEmpty()) {
            applyFallbackVisuals()
            return
        }

        val executor = coverExecutor ?: return
        val selfRef = WeakReference(this)
        activeCoverTask = executor.submit {
            var bmp: Bitmap? = null
            var bundle: CoverRenderBundle? = null
            try {
                if (trimmed.startsWith("data:image", ignoreCase = true)) {
                    val comma = trimmed.indexOf(',')
                    if (comma > 0 && trimmed.substring(0, comma).contains("base64", ignoreCase = true)) {
                        val bytes = Base64.decode(trimmed.substring(comma + 1), Base64.DEFAULT)
                        bmp = decodeBoundedBytes(bytes, 256)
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
                                val bytes = conn.inputStream.use { readStreamBounded(it, MAX_REMOTE_ARTWORK_BYTES) }
                                if (bytes != null && bytes.isNotEmpty()) {
                                    bmp = decodeBoundedBytes(bytes, 256)
                                }
                            }
                        } finally {
                            conn.disconnect()
                        }
                    }
                } else if (trimmed.startsWith("content://", ignoreCase = true)) {
                    bmp = YmsArtworkExtractor.decodeArtworkBitmap(
                        ctx = context,
                        uriStr = trimmed,
                        maxDim = 256
                    )
                }

                if (bmp != null && !bmp.isRecycled && reqSeq == coverRequestSeq) {
                    bundle = buildCoverRenderBundle(bmp)
                } else if (bmp != null && !bmp.isRecycled) {
                    bmp.recycle()
                }
            } catch (_: Throwable) {
                try {
                    if (bmp != null && bundle == null && !bmp.isRecycled) bmp.recycle()
                } catch (_: Throwable) {}
                bundle = null
            }

            val resolvedBundle = bundle
            mainHandler.post {
                val view = selfRef.get() ?: run {
                    resolvedBundle?.let { recycleBundleSafe(it) }
                    return@post
                }
                if (view.disposed || reqSeq != view.coverRequestSeq || view.currentCoverUrl != urlStr) {
                    resolvedBundle?.let { recycleBundleSafe(it) }
                    return@post
                }
                if (resolvedBundle != null) {
                    view.applyCoverBundleAnimated(resolvedBundle)
                } else {
                    view.applyFallbackVisuals()
                }
            }
        }
    }

    private fun readStreamBounded(stream: java.io.InputStream, maxBytes: Int): ByteArray? {
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0
        while (true) {
            val n = stream.read(buf)
            if (n <= 0) break
            total += n
            if (total > maxBytes) return null
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    private fun decodeBoundedBytes(bytes: ByteArray, maxDim: Int): Bitmap? {
        if (bytes.isEmpty()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / sample > maxDim * 2 || bounds.outHeight / sample > maxDim * 2) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }

    private fun buildCoverRenderBundle(cover: Bitmap): CoverRenderBundle {
        // 1. Sample 24x24 grid for vibrant dominant accent color
        val sample = Bitmap.createScaledBitmap(cover, 24, 24, true)
        val pixels = IntArray(24 * 24)
        sample.getPixels(pixels, 0, 24, 0, 0, 24, 24)
        if (sample != cover && !sample.isRecycled) sample.recycle()

        val hsv = FloatArray(3)
        var rSum = 0.0
        var gSum = 0.0
        var bSum = 0.0
        var totalWeight = 0.0
        var avgR = 0.0
        var avgG = 0.0
        var avgB = 0.0

        for (px in pixels) {
            val r = Color.red(px)
            val g = Color.green(px)
            val b = Color.blue(px)
            avgR += r
            avgG += g
            avgB += b
            Color.colorToHSV(px, hsv)
            val sat = hsv[1]
            val valLum = hsv[2]
            // Favor rich mid-bright colors while gently rejecting near-black/near-white noise
            val weight = if (valLum in 0.14f..0.94f) {
                (0.25f + sat * sat * 2.2f).toDouble()
            } else {
                0.08
            }
            rSum += r * weight
            gSum += g * weight
            bSum += b * weight
            totalWeight += weight
        }

        val count = pixels.size.coerceAtLeast(1)
        val rawAccent = if (totalWeight > 0.0) {
            Color.rgb(
                (rSum / totalWeight).roundToInt().coerceIn(0, 255),
                (gSum / totalWeight).roundToInt().coerceIn(0, 255),
                (bSum / totalWeight).roundToInt().coerceIn(0, 255)
            )
        } else {
            DEFAULT_ACCENT
        }

        Color.colorToHSV(rawAccent, hsv)
        hsv[1] = if (hsv[1] < 0.08f) 0.18f else hsv[1].coerceIn(0.32f, 0.78f)
        hsv[2] = hsv[2].coerceIn(0.76f, 0.96f)
        val accentColor = Color.HSVToColor(hsv)

        val luma = 0.299f * Color.red(accentColor) + 0.587f * Color.green(accentColor) + 0.114f * Color.blue(accentColor)
        val accentIconColor = if (luma > 148f) DEFAULT_ICON_ON_ACCENT else Color.WHITE

        // Deep muted tint for the readability scrim
        val baseAvg = Color.rgb(
            (avgR / count).roundToInt().coerceIn(0, 255),
            (avgG / count).roundToInt().coerceIn(0, 255),
            (avgB / count).roundToInt().coerceIn(0, 255)
        )
        Color.colorToHSV(baseAvg, hsv)
        hsv[1] = hsv[1].coerceAtMost(0.55f)
        hsv[2] = hsv[2].coerceIn(0.08f, 0.18f)
        val darkTintColor = Color.HSVToColor(hsv)

        // Lightly tinted lyric white so the single line harmonizes with the cover
        val lyricTextColor = blendColors(Color.WHITE, accentColor, 0.26f)

        // 2. Soft blurred backdrop generated once off the main thread (fast 2-pass box blur)
        val smallW = 32
        val smallH = 16
        val mini = Bitmap.createScaledBitmap(cover, smallW, smallH, true)
        val blurPx = IntArray(smallW * smallH)
        mini.getPixels(blurPx, 0, smallW, 0, 0, smallW, smallH)
        if (mini != cover && !mini.isRecycled) mini.recycle()

        boxBlurFast(blurPx, smallW, smallH, radius = 2, passes = 2)
        val blurredSmall = Bitmap.createBitmap(blurPx, smallW, smallH, Bitmap.Config.ARGB_8888)
        val smoothBackdrop = Bitmap.createScaledBitmap(blurredSmall, 96, 48, true)
        if (smoothBackdrop != blurredSmall && !blurredSmall.isRecycled) blurredSmall.recycle()

        return CoverRenderBundle(
            coverBitmap = cover,
            backdropBitmap = smoothBackdrop,
            accentColor = accentColor,
            accentIconColor = accentIconColor,
            darkTintColor = darkTintColor,
            lyricTextColor = lyricTextColor
        )
    }

    private fun boxBlurFast(pixels: IntArray, w: Int, h: Int, radius: Int, passes: Int) {
        val temp = IntArray(pixels.size)
        val div = radius * 2 + 1
        repeat(passes) {
            // Horizontal pass
            for (y in 0 until h) {
                val rowOff = y * w
                for (x in 0 until w) {
                    var r = 0
                    var g = 0
                    var b = 0
                    for (k in -radius..radius) {
                        val sx = (x + k).coerceIn(0, w - 1)
                        val c = pixels[rowOff + sx]
                        r += Color.red(c)
                        g += Color.green(c)
                        b += Color.blue(c)
                    }
                    temp[rowOff + x] = Color.rgb(r / div, g / div, b / div)
                }
            }
            // Vertical pass
            for (x in 0 until w) {
                for (y in 0 until h) {
                    var r = 0
                    var g = 0
                    var b = 0
                    for (k in -radius..radius) {
                        val sy = (y + k).coerceIn(0, h - 1)
                        val c = temp[sy * w + x]
                        r += Color.red(c)
                        g += Color.green(c)
                        b += Color.blue(c)
                    }
                    pixels[y * w + x] = Color.rgb(r / div, g / div, b / div)
                }
            }
        }
    }

    private fun applyCoverBundleAnimated(bundle: CoverRenderBundle) {
        if (disposed) {
            recycleBundleSafe(bundle)
            return
        }

        // Cancel any in-flight crossfade and recycle retired bitmaps safely
        cardArtCurr.animate().cancel()
        backdropImageCurr.animate().cancel()
        releaseOutgoingBitmaps()

        val oldCover = displayedCoverBitmap
        val oldBackdrop = displayedBackdropBitmap

        outgoingCoverBitmap = oldCover
        outgoingBackdropBitmap = oldBackdrop
        displayedCoverBitmap = bundle.coverBitmap
        displayedBackdropBitmap = bundle.backdropBitmap

        bubbleArtView.setImageBitmap(bundle.coverBitmap)

        if (currentExpanded == true && oldCover != null && !oldCover.isRecycled) {
            cardArtPrev.setImageBitmap(oldCover)
            cardArtPrev.alpha = 1f
            cardArtCurr.setImageBitmap(bundle.coverBitmap)
            cardArtCurr.alpha = 0f
            cardArtCurr.animate()
                .alpha(1f)
                .setDuration(COVER_FADE_MS)
                .setInterpolator(DecelerateInterpolator())
                .withEndAction {
                    if (!disposed) {
                        cardArtPrev.setImageDrawable(null)
                        cardArtPrev.alpha = 0f
                        recycleIfNotCurrent(outgoingCoverBitmap, displayedCoverBitmap)
                        outgoingCoverBitmap = null
                    }
                }
                .start()
        } else {
            cardArtPrev.setImageDrawable(null)
            cardArtPrev.alpha = 0f
            cardArtCurr.setImageBitmap(bundle.coverBitmap)
            cardArtCurr.alpha = 1f
            recycleIfNotCurrent(oldCover, displayedCoverBitmap)
            outgoingCoverBitmap = null
        }

        if (currentExpanded == true && oldBackdrop != null && !oldBackdrop.isRecycled) {
            backdropImagePrev.setImageBitmap(oldBackdrop)
            backdropImagePrev.alpha = 1f
            backdropImageCurr.setImageBitmap(bundle.backdropBitmap)
            backdropImageCurr.alpha = 0f
            backdropImageCurr.animate()
                .alpha(1f)
                .setDuration(BACKDROP_FADE_MS)
                .setInterpolator(DecelerateInterpolator())
                .withEndAction {
                    if (!disposed) {
                        backdropImagePrev.setImageDrawable(null)
                        backdropImagePrev.alpha = 0f
                        recycleIfNotCurrent(outgoingBackdropBitmap, displayedBackdropBitmap)
                        outgoingBackdropBitmap = null
                    }
                }
                .start()
        } else {
            backdropImagePrev.setImageDrawable(null)
            backdropImagePrev.alpha = 0f
            backdropImageCurr.setImageBitmap(bundle.backdropBitmap)
            backdropImageCurr.alpha = 1f
            recycleIfNotCurrent(oldBackdrop, displayedBackdropBitmap)
            outgoingBackdropBitmap = null
        }

        transitionAccentPalette(
            targetAccent = bundle.accentColor,
            targetIconOnAccent = bundle.accentIconColor,
            targetDarkTint = bundle.darkTintColor,
            targetLyricTint = bundle.lyricTextColor,
            animate = currentExpanded == true
        )
    }

    private fun applyFallbackVisuals() {
        if (disposed) return
        cardArtCurr.animate().cancel()
        backdropImageCurr.animate().cancel()
        releaseOutgoingBitmaps()

        val oldCover = displayedCoverBitmap
        val oldBackdrop = displayedBackdropBitmap
        displayedCoverBitmap = null
        displayedBackdropBitmap = null

        bubbleArtView.setImageDrawable(fallbackLogoDrawable)
        cardArtPrev.setImageDrawable(null)
        cardArtPrev.alpha = 0f
        cardArtCurr.setImageDrawable(fallbackLogoDrawable)
        cardArtCurr.alpha = 1f

        backdropImagePrev.setImageDrawable(null)
        backdropImagePrev.alpha = 0f
        backdropImageCurr.setImageDrawable(fallbackBackdropDrawable)
        backdropImageCurr.alpha = 1f

        recycleIfNotCurrent(oldCover, null)
        recycleIfNotCurrent(oldBackdrop, null)

        transitionAccentPalette(
            targetAccent = DEFAULT_ACCENT,
            targetIconOnAccent = DEFAULT_ICON_ON_ACCENT,
            targetDarkTint = DEFAULT_DARK_TINT,
            targetLyricTint = DEFAULT_LYRIC_COLOR,
            animate = currentExpanded == true
        )
    }

    private fun transitionAccentPalette(
        targetAccent: Int,
        targetIconOnAccent: Int,
        targetDarkTint: Int,
        targetLyricTint: Int,
        animate: Boolean
    ) {
        tintAnimator?.cancel()
        tintAnimator = null

        val fromAccent = currentAccentColor
        val fromDark = currentDarkTint
        val fromLyric = currentLyricTint
        currentAccentColor = targetAccent
        currentIconOnAccent = targetIconOnAccent
        currentDarkTint = targetDarkTint
        currentLyricTint = targetLyricTint

        val applyColors: (Int, Int, Int) -> Unit = { accent, dark, lyric ->
            progressFillDrawable.setColor(accent)
            playPauseBgDrawable.setColor(accent)
            borderOverlayDrawable.setStroke(dp(1), withAlpha(accent, 0x52))
            bubblePlayDotBg.setColor(accent)
            bubbleBgDrawable.setStroke(
                dp(1),
                if (currentIsPlaying == true) withAlpha(accent, 0x90) else Color.parseColor("#38FFFFFF")
            )
            restoreBtn.setImageDrawable(YmsGlyphDrawable(Glyph.RESTORE, blendColors(Color.WHITE, accent, 0.72f)))
            backdropScrimDrawable.colors = intArrayOf(
                withAlpha(dark, 0xA0),
                withAlpha(dark, 0xC0),
                withAlpha(0xFF0A0810.toInt(), 0xD8)
            )
            if (currentLyricStatus == "ready") {
                lyricMarqueeView.setTextColor(lyric)
            }
        }

        playPauseBtn.setImageDrawable(
            YmsGlyphDrawable(if (currentIsPlaying == true) Glyph.PAUSE else Glyph.PLAY, targetIconOnAccent)
        )

        if (!animate || (fromAccent == targetAccent && fromDark == targetDarkTint && fromLyric == targetLyricTint)) {
            applyColors(targetAccent, targetDarkTint, targetLyricTint)
            return
        }

        tintAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = TINT_ANIM_MS
            interpolator = DecelerateInterpolator()
            addUpdateListener { va ->
                if (disposed) return@addUpdateListener
                val f = va.animatedFraction
                val acc = argbEvaluator.evaluate(f, fromAccent, targetAccent) as Int
                val drk = argbEvaluator.evaluate(f, fromDark, targetDarkTint) as Int
                val lyr = argbEvaluator.evaluate(f, fromLyric, targetLyricTint) as Int
                applyColors(acc, drk, lyr)
            }
            start()
        }
    }

    private fun releaseOutgoingBitmaps() {
        cardArtPrev.setImageDrawable(null)
        backdropImagePrev.setImageDrawable(null)
        recycleIfNotCurrent(outgoingCoverBitmap, displayedCoverBitmap)
        recycleIfNotCurrent(outgoingBackdropBitmap, displayedBackdropBitmap)
        outgoingCoverBitmap = null
        outgoingBackdropBitmap = null
    }

    private fun recycleIfNotCurrent(candidate: Bitmap?, current: Bitmap?) {
        if (candidate != null && candidate !== current && !candidate.isRecycled) {
            try { candidate.recycle() } catch (_: Throwable) {}
        }
    }

    private fun recycleBundleSafe(bundle: CoverRenderBundle) {
        if (!bundle.coverBitmap.isRecycled) {
            try { bundle.coverBitmap.recycle() } catch (_: Throwable) {}
        }
        if (!bundle.backdropBitmap.isRecycled) {
            try { bundle.backdropBitmap.recycle() } catch (_: Throwable) {}
        }
    }

    fun dispose() {
        if (disposed) return
        disposed = true

        coverRequestSeq++
        mainHandler.removeCallbacksAndMessages(null)
        tintAnimator?.cancel()
        tintAnimator = null

        bubbleContainer.animate().cancel()
        expandedContainer.animate().cancel()
        cardArtCurr.animate().cancel()
        backdropImageCurr.animate().cancel()
        titleView.animate().cancel()
        artistView.animate().cancel()
        prevBtn.animate().cancel()
        playPauseBtn.animate().cancel()
        nextBtn.animate().cancel()
        lyricMarqueeView.dispose()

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
        cardArtPrev.setImageDrawable(null)
        cardArtCurr.setImageDrawable(null)
        backdropImagePrev.setImageDrawable(null)
        backdropImageCurr.setImageDrawable(null)

        releaseOutgoingBitmaps()
        displayedCoverBitmap?.let { if (!it.isRecycled) it.recycle() }
        displayedBackdropBitmap?.let { if (!it.isRecycled) it.recycle() }
        displayedCoverBitmap = null
        displayedBackdropBitmap = null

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
        lyricMarqueeView.setActive(false)
        super.onDetachedFromWindow()
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }

    private fun dpF(value: Float): Float {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value,
            resources.displayMetrics
        )
    }

    private fun withAlpha(color: Int, alpha: Int): Int {
        return Color.argb(alpha.coerceIn(0, 255), Color.red(color), Color.green(color), Color.blue(color))
    }

    private fun blendColors(from: Int, to: Int, ratio: Float): Int {
        val r = ratio.coerceIn(0f, 1f)
        val inv = 1f - r
        return Color.argb(
            (Color.alpha(from) * inv + Color.alpha(to) * r).roundToInt(),
            (Color.red(from) * inv + Color.red(to) * r).roundToInt(),
            (Color.green(from) * inv + Color.green(to) * r).roundToInt(),
            (Color.blue(from) * inv + Color.blue(to) * r).roundToInt()
        )
    }

    /**
     * Self-driven single-line horizontal marquee View for non-focusable Android overlays.
     * - Static and razor-sharp when text fits within available width.
     * - When overflowing, pauses gently at start, scrolls horizontally at moderate speed
     *   (~30dp/s), pauses at end, softly fades back to start, and loops cleanly.
     * - Uses shader-based edge fade (zero saveLayer cost) so characters glide in/out smoothly.
     * - Performs gentle fade + upward lift animation when switching lyric lines.
     */
    private class SingleLineMarqueeView(context: Context) : View(context) {
        private val density = context.resources.displayMetrics.density
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = DEFAULT_LYRIC_COLOR
            textSize = TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_SP,
                12f,
                context.resources.displayMetrics
            )
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
        }
        private val mainHandler = Handler(Looper.getMainLooper())
        private val fadeEdgePx = 12f * density
        private val liftOffsetPx = 4.5f * density

        private var text: String = ""
        private var textColorInt: Int = DEFAULT_LYRIC_COLOR
        private var speedPxPerSec: Float = MARQUEE_SPEED_DP_PER_SEC * density
        private var textWidthPx: Float = 0f
        private var scrollOffsetPx: Float = 0f
        private var allowScroll: Boolean = false
        private var isActive: Boolean = false
        private var disposed: Boolean = false

        private var cueAlpha: Float = 1f
        private var cueTransY: Float = 0f

        private var scrollAnimator: ValueAnimator? = null
        private var cueAnimator: ValueAnimator? = null
        private var restartAnimator: ValueAnimator? = null
        private var lastShaderW: Int = -1
        private var lastFadeMode: Int = -1 // 0=none, 1=right, 2=both, 3=left
        private var lastShaderColor: Int = 0
        private var activeShader: LinearGradient? = null

        private val startMarqueeRunnable = Runnable {
            startScrollCycle()
        }

        private val endPauseRunnable = Runnable {
            fadeResetAndLoop()
        }

        fun setTextColor(color: Int) {
            if (textColorInt == color) return
            textColorInt = color
            lastFadeMode = -1
            invalidate()
        }

        fun setTextSizeSp(sp: Float) {
            paint.textSize = TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_SP,
                sp,
                resources.displayMetrics
            )
            remeasureText()
            invalidate()
        }

        fun setSpeedDpPerSec(dpPerSec: Float) {
            speedPxPerSec = (dpPerSec.coerceAtLeast(10f)) * density
        }

        fun setActive(active: Boolean) {
            if (isActive == active) return
            isActive = active
            if (isActive) {
                scheduleScrollIfNeeded()
            } else {
                stopScrollCycle(resetOffset = false)
            }
        }

        fun setLyricText(nextText: String, animateChange: Boolean, allowScroll: Boolean) {
            if (disposed) return
            val changed = nextText != text
            this.allowScroll = allowScroll
            if (!changed) {
                if (isActive && allowScroll) scheduleScrollIfNeeded()
                return
            }

            text = nextText
            stopScrollCycle(resetOffset = true)
            remeasureText()

            if (animateChange) {
                cueAnimator?.cancel()
                cueAlpha = 0.22f
                cueTransY = liftOffsetPx
                cueAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
                    duration = 260L
                    interpolator = DecelerateInterpolator(1.6f)
                    addUpdateListener { va ->
                        if (disposed) return@addUpdateListener
                        val f = va.animatedFraction
                        cueAlpha = 0.22f + 0.78f * f
                        cueTransY = liftOffsetPx * (1f - f)
                        invalidate()
                    }
                    start()
                }
            } else {
                cueAnimator?.cancel()
                cueAlpha = 1f
                cueTransY = 0f
                invalidate()
            }

            scheduleScrollIfNeeded()
        }

        private fun remeasureText() {
            textWidthPx = if (text.isNotEmpty()) paint.measureText(text) else 0f
        }

        private fun maxScrollPx(): Float {
            return (textWidthPx - width.toFloat()).coerceAtLeast(0f)
        }

        private fun scheduleScrollIfNeeded() {
            mainHandler.removeCallbacks(startMarqueeRunnable)
            if (disposed || !isActive || !allowScroll || width <= 0) return
            if (maxScrollPx() > 3f * density) {
                mainHandler.postDelayed(startMarqueeRunnable, MARQUEE_START_PAUSE_MS)
            }
        }

        private fun startScrollCycle() {
            if (disposed || !isActive || !allowScroll || width <= 0) return
            val distance = maxScrollPx()
            if (distance <= 3f * density) return

            scrollAnimator?.cancel()
            restartAnimator?.cancel()

            val durationMs = ((distance / speedPxPerSec) * 1000f).toLong().coerceIn(900L, 18000L)
            val from = scrollOffsetPx.coerceIn(0f, distance)
            val remainingFrac = ((distance - from) / distance).coerceIn(0.05f, 1f)
            val runMs = (durationMs * remainingFrac).toLong().coerceAtLeast(300L)

            scrollAnimator = ValueAnimator.ofFloat(from, distance).apply {
                duration = runMs
                interpolator = LinearInterpolator()
                addUpdateListener { va ->
                    if (disposed) return@addUpdateListener
                    scrollOffsetPx = va.animatedValue as Float
                    invalidate()
                }
                addListener(object : AnimatorListenerAdapter() {
                    private var cancelled = false
                    override fun onAnimationCancel(animation: Animator) {
                        cancelled = true
                    }
                    override fun onAnimationEnd(animation: Animator) {
                        if (cancelled || disposed || !isActive || !allowScroll) return
                        mainHandler.removeCallbacks(endPauseRunnable)
                        mainHandler.postDelayed(endPauseRunnable, MARQUEE_END_PAUSE_MS)
                    }
                })
                start()
            }
        }

        private fun fadeResetAndLoop() {
            if (disposed || !isActive || !allowScroll) return
            restartAnimator?.cancel()
            restartAnimator = ValueAnimator.ofFloat(1f, 0f).apply {
                duration = 190L
                addUpdateListener { va ->
                    if (disposed) return@addUpdateListener
                    cueAlpha = va.animatedValue as Float
                    invalidate()
                }
                addListener(object : AnimatorListenerAdapter() {
                    private var cancelled = false
                    override fun onAnimationCancel(animation: Animator) {
                        cancelled = true
                    }
                    override fun onAnimationEnd(animation: Animator) {
                        if (cancelled || disposed) return
                        scrollOffsetPx = 0f
                        cueAlpha = 1f
                        invalidate()
                        scheduleScrollIfNeeded()
                    }
                })
                start()
            }
        }

        private fun stopScrollCycle(resetOffset: Boolean) {
            mainHandler.removeCallbacks(startMarqueeRunnable)
            mainHandler.removeCallbacks(endPauseRunnable)
            scrollAnimator?.cancel()
            scrollAnimator = null
            restartAnimator?.cancel()
            restartAnimator = null
            if (resetOffset) {
                scrollOffsetPx = 0f
                cueAlpha = 1f
            }
            invalidate()
        }

        override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
            super.onSizeChanged(w, h, oldw, oldh)
            lastShaderW = -1
            lastFadeMode = -1
            if (w > 0 && isActive && allowScroll) {
                scheduleScrollIfNeeded()
            }
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            if (text.isEmpty() || width <= 0 || height <= 0) return

            val maxScroll = maxScrollPx()
            val overflows = maxScroll > 3f * density
            val clampedOffset = if (overflows) scrollOffsetPx.coerceIn(0f, maxScroll) else 0f

            val fadeMode = when {
                !overflows -> 0
                clampedOffset <= 1f -> 1
                clampedOffset >= maxScroll - 1f -> 3
                else -> 2
            }

            val effColor = Color.argb(
                (Color.alpha(textColorInt) * cueAlpha.coerceIn(0f, 1f)).roundToInt(),
                Color.red(textColorInt),
                Color.green(textColorInt),
                Color.blue(textColorInt)
            )
            val transparent = Color.argb(0, Color.red(textColorInt), Color.green(textColorInt), Color.blue(textColorInt))

            if (fadeMode == 0) {
                paint.shader = null
                paint.color = effColor
            } else {
                if (activeShader == null || lastShaderW != width || lastFadeMode != fadeMode || lastShaderColor != effColor) {
                    val wF = width.toFloat()
                    val frac = (fadeEdgePx / wF).coerceIn(0.03f, 0.22f)
                    val colors: IntArray
                    val stops: FloatArray
                    when (fadeMode) {
                        1 -> {
                            colors = intArrayOf(effColor, effColor, transparent)
                            stops = floatArrayOf(0f, 1f - frac, 1f)
                        }
                        3 -> {
                            colors = intArrayOf(transparent, effColor, effColor)
                            stops = floatArrayOf(0f, frac, 1f)
                        }
                        else -> {
                            colors = intArrayOf(transparent, effColor, effColor, transparent)
                            stops = floatArrayOf(0f, frac, 1f - frac, 1f)
                        }
                    }
                    activeShader = LinearGradient(0f, 0f, wF, 0f, colors, stops, Shader.TileMode.CLAMP)
                    lastShaderW = width
                    lastFadeMode = fadeMode
                    lastShaderColor = effColor
                }
                paint.shader = activeShader
            }

            val fm = paint.fontMetrics
            val baseline = height * 0.5f - (fm.ascent + fm.descent) * 0.5f + cueTransY
            canvas.drawText(text, -clampedOffset, baseline, paint)
        }

        fun dispose() {
            disposed = true
            mainHandler.removeCallbacksAndMessages(null)
            scrollAnimator?.cancel()
            cueAnimator?.cancel()
            restartAnimator?.cancel()
            scrollAnimator = null
            cueAnimator = null
            restartAnimator = null
            activeShader = null
        }

        override fun onDetachedFromWindow() {
            stopScrollCycle(resetOffset = false)
            super.onDetachedFromWindow()
        }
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
