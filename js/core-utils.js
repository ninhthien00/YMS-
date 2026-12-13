/* ==========================================================================
   YMS Core Utilities, State Registry, Safe Storage, Logging & Error Isolation
   - Zero LocalStorage persistence for OAuth tokens or secrets
   - Module-scoped logger & YMSSafeRun error boundary
   - Offline-ready i18n dictionary & shared UI helpers
   ========================================================================== */
(function (root) {
  'use strict';

  var LOG_BUFFER_MAX = 120;
  var logBuffer = [];

  var YMSLogger = {
    _push: function (level, moduleName, message, detail) {
      var entry = {
        ts: Date.now(),
        level: String(level || 'info'),
        module: String(moduleName || 'app'),
        message: String(message || ''),
        detail: detail ? (detail.message || String(detail)) : ''
      };
      logBuffer.push(entry);
      if (logBuffer.length > LOG_BUFFER_MAX) {
        logBuffer.shift();
      }
      return entry;
    },
    info: function (moduleName, message, detail) {
      var e = this._push('info', moduleName, message, detail);
      if (typeof console !== 'undefined' && console.info) {
        console.info('[YMS][' + e.module + '] ' + e.message, detail || '');
      }
    },
    warn: function (moduleName, message, detail) {
      var e = this._push('warn', moduleName, message, detail);
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[YMS][' + e.module + '] ' + e.message, detail || '');
      }
    },
    error: function (moduleName, message, err) {
      var e = this._push('error', moduleName, message, err);
      if (typeof console !== 'undefined' && console.error) {
        console.error('[YMS][' + e.module + '] ' + e.message, err || '');
      }
    },
    getLogs: function () {
      return logBuffer.slice();
    },
    clearLogs: function () {
      logBuffer.length = 0;
    }
  };

  function YMSSafeRun(moduleName, fn, fallbackValue) {
    try {
      return fn();
    } catch (err) {
      YMSLogger.error(moduleName, 'Unhandled execution error', err);
      return fallbackValue;
    }
  }

  var busListeners = new Map();
  var YMSBus = {
    on: function (eventName, cb) {
      if (!eventName || typeof cb !== 'function') return function () {};
      if (!busListeners.has(eventName)) busListeners.set(eventName, new Set());
      busListeners.get(eventName).add(cb);
      return function () { YMSBus.off(eventName, cb); };
    },
    off: function (eventName, cb) {
      var set = busListeners.get(eventName);
      if (set) set.delete(cb);
    },
    emit: function (eventName, payload) {
      var set = busListeners.get(eventName);
      if (!set) return;
      set.forEach(function (cb) {
        try { cb(payload); } catch (err) {
          YMSLogger.error('YMSBus', 'Listener failed for ' + eventName, err);
        }
      });
    }
  };

  /* Block storing sensitive auth tokens/secrets in LocalStorage */
  var SENSITIVE_STORAGE_KEY_RE = /(access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|code[_-]?verifier|oauth[_-]?token|bearer)/i;

  function isSensitiveStorageKey(key) {
    return SENSITIVE_STORAGE_KEY_RE.test(String(key || ''));
  }

  function safeGetStorage(key, fallback) {
    if (isSensitiveStorageKey(key)) return fallback;
    try {
      var val = localStorage.getItem(key);
      return val !== null && val !== undefined ? val : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function safeSetStorage(key, val) {
    if (isSensitiveStorageKey(key)) {
      YMSLogger.warn('StorageGuard', 'Blocked attempt to store sensitive key in localStorage: ' + key);
      return false;
    }
    try {
      localStorage.setItem(key, val);
      return true;
    } catch (e) {
      return false;
    }
  }

  function safeParseJson(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtTime(sec) {
    if (isNaN(sec) || sec < 0 || !isFinite(sec)) return '0:00';
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function sanitizeTitle(t) {
    return t
      ? String(t).replace(/\.(mp3|flac|wav|m4a|mp4|aac|ogg|opus|webm|wma)$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
      : 'Unknown';
  }

  function vibrate() {
    try { if (navigator.vibrate) navigator.vibrate(10); } catch (e) {}
  }

  var toastTimer = null;
  function showToast(msg) {
    var el = document.getElementById('android-toast');
    if (!el) return;
    el.innerText = String(msg || '');
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  var defaultSvgCover = (root.YMS_CONFIG && root.YMS_CONFIG.assets && root.YMS_CONFIG.assets.defaultCover)
    ? root.YMS_CONFIG.assets.defaultCover
    : './assets/images/default-cover.svg';

  function isDefaultCover(url) {
    if (!url) return true;
    var s = String(url);
    return s === defaultSvgCover || s.endsWith('/assets/images/default-cover.svg') || s.startsWith('data:image/svg');
  }

  var i18nDict = {
    vi: {
      player: 'Player', lyrics: 'Lời nhạc', library: 'Thư viện', settings: 'Cài đặt', youtube: 'YouTube',
      no_song: 'Chưa chọn bài hát', select_folder: 'Chọn nhạc từ Thư viện',
      ready: 'Sẵn sàng', playing: 'Đang phát', paused: 'Tạm dừng',
      songs: 'Bài hát', folders: 'Thư mục', artists: 'Nghệ sĩ', albums: 'Album',
      genres: 'Thể loại', playlists: 'Playlist',
      set_grp_appearance: 'Giao diện & Âm thanh', set_grp_lyrics: 'Lời bài hát & Cửa sổ nổi',
      set_grp_sources: 'Tài khoản & Nguồn nhạc', set_grp_system: 'Hệ thống & Sao lưu',
      grp_player_ui: 'Giao diện & Trình phát', player_layout: 'Kiểu trình phát',
      cover_size: 'Kích thước ảnh cover',
      theme_mode: 'Chủ đề màu', blur_intensity: 'Cường độ Blur nền',
      dynamic_art: 'Đổi màu nền theo ảnh bìa',
      viz_style: 'Sóng âm & Visualizer', grp_audio_eq: 'Equalizer 10 dải',
      eq_title: 'Tùy chỉnh 10 dải tần', grp_lyrics_sys: 'Lời nhạc & Hệ thống',
      auto_trans: 'Dịch lời sang tiếng Việt', lyric_anim: 'Chế độ Spotify Lyric',
      lyric_anim_speed: 'Tốc độ animation lời',
      language: 'Ngôn ngữ', sleep_timer: 'Hẹn giờ tắt nhạc',
      perf_mode: 'Hiệu năng thích ứng',
      grp_floating_pip: 'Cửa sổ nổi & PiP', fpip_enable: 'Chế độ cửa sổ nổi',
      fpip_default_state: 'Trạng thái mặc định', fpip_show_lyrics: 'Hiển thị lời bài hát',
      fpip_lyrics_anim: 'Hiệu ứng lời nổi', fpip_anim_style: 'Kiểu hiệu ứng chữ',
      fpip_auto_snap: 'Tự bám cạnh màn hình', fpip_restore_state: 'Khôi phục trạng thái phát',
      fpip_system_pip: 'Thu nhỏ cửa sổ (PiP)',
      fpip_perm_setup_title: 'Quyền hệ thống',
      fpip_check_all: 'Kiểm tra', fpip_recheck: 'Làm mới',
      fpip_coloros_guide: 'Hướng dẫn'
    },
    en: {
      player: 'Player', lyrics: 'Lyrics', library: 'Library', settings: 'Settings', youtube: 'YouTube',
      no_song: 'No song selected', select_folder: 'Select music from Library',
      ready: 'Ready', playing: 'Playing', paused: 'Paused',
      songs: 'Songs', folders: 'Folders', artists: 'Artists', albums: 'Albums',
      genres: 'Genres', playlists: 'Playlists',
      set_grp_appearance: 'Appearance & Audio', set_grp_lyrics: 'Lyrics & Floating Window',
      set_grp_sources: 'Accounts & Sources', set_grp_system: 'System & Backup',
      grp_player_ui: 'Display & Appearance', player_layout: 'Player Layout',
      cover_size: 'Cover Art Size',
      theme_mode: 'Theme Mode', blur_intensity: 'Backdrop Blur Intensity',
      dynamic_art: 'Dynamic cover backdrop',
      viz_style: 'Visualizer Style', grp_audio_eq: '10-Band Equalizer',
      eq_title: '10-Band Faders', grp_lyrics_sys: 'Lyrics & System',
      auto_trans: 'Translate lyrics to Vietnamese', lyric_anim: 'Spotify Lyric Mode',
      lyric_anim_speed: 'Lyrics Animation Speed',
      language: 'Language', sleep_timer: 'Sleep Timer',
      perf_mode: 'Adaptive Performance',
      grp_floating_pip: 'Floating Window & PiP', fpip_enable: 'Floating Window Mode',
      fpip_default_state: 'Default State', fpip_show_lyrics: 'Show Lyrics',
      fpip_lyrics_anim: 'Floating Lyrics Animation', fpip_anim_style: 'Text Animation Style',
      fpip_auto_snap: 'Auto Snap to Edge', fpip_restore_state: 'Restore Playback State',
      fpip_system_pip: 'Minimize Window (PiP)',
      fpip_perm_setup_title: 'System Permissions',
      fpip_check_all: 'Check', fpip_recheck: 'Refresh',
      fpip_coloros_guide: 'Guide'
    }
  };

  root.YMSLogger = YMSLogger;
  root.YMSSafeRun = YMSSafeRun;
  root.YMSBus = YMSBus;
  root.safeGetStorage = safeGetStorage;
  root.safeSetStorage = safeSetStorage;
  root.safeParseJson = safeParseJson;
  root.escapeHtml = escapeHtml;
  root.fmtTime = fmtTime;
  root.sanitizeTitle = sanitizeTitle;
  root.vibrate = vibrate;
  root.showToast = showToast;
  root.defaultSvgCover = defaultSvgCover;
  root.isDefaultCover = isDefaultCover;
  root.i18nDict = i18nDict;

  /* Purge any legacy cached lyrics from localStorage to keep prefs lightweight */
  try {
    localStorage.removeItem('yms_lrc_cache');
    localStorage.removeItem('yms_trans_cache');
  } catch (e) {}

  /* Shared mutable runtime state across modular scripts */
  root.currentLang = safeGetStorage('yms_lang', 'vi');
  root.allSongs = [];
  root.sessionFileMap = new Map();
  root.auxFilesMap = new Map();
  root.folderCoverMap = new Map();
  root.curIndex = -1;
  root.selectedSheetSongIdx = -1;
  root.lrcData = [];
  root.ymsLyricsLoadState = 'idle';
  root.ymsLyricsOwnerToken = 0;
  root.isImporting = false;
  root.isTranslationEnabled = safeGetStorage('yms_trans_enabled', 'true') !== 'false';
  root.currentLibCategory = 'songs';

  root.isShuffle = safeGetStorage('yms_shuffle', 'false') === 'true';
  var repParsed = parseInt(safeGetStorage('yms_repeat', '0'), 10);
  root.repeatMode = [0, 1, 2].includes(repParsed) ? repParsed : 0;
  root.playbackToken = 0;
  root.pendingLocalAutoSkipTimer = null;
  root.pendingYtAutoSkipTimer = null;
  root.isSeekScrubbing = false;
  root.pendingRestoreSeek = null;

  root.activeLyricsAbortCtrl = null;
  root.activeTranslateAbortCtrl = null;

  root.favorites = new Set(safeParseJson(safeGetStorage('yms_favs', '[]'), []));
  root.customMetaDb = safeParseJson(safeGetStorage('yms_custom_meta', '{}'), {});

  root.isDynamicArtEnabled = safeGetStorage('yms_dynamic_art', 'true') !== 'false';
  root.isLyricAnimEnabled = safeGetStorage('yms_lyric_anim', 'true') !== 'false';
  var parsedAnimSpeed = parseFloat(safeGetStorage('yms_lrc_anim_speed', '1'));
  root.lyricAnimSpeed = isFinite(parsedAnimSpeed)
    ? Math.max(0.5, Math.min(2.0, Math.round(parsedAnimSpeed * 20) / 20))
    : 1.0;
  root.playerLayout = safeGetStorage('yms_player_layout', 'poweramp');
  root.savedLocalLayout = root.playerLayout;
  root.visualizerStyle = safeGetStorage('yms_viz_style', 'liquid');
  if (root.visualizerStyle === 'circular' || root.visualizerStyle === 'neon_pulse') {
    root.visualizerStyle = 'liquid';
    safeSetStorage('yms_viz_style', 'liquid');
  }
  var parsedFontSize = parseInt(safeGetStorage('yms_lrc_fontsize', '20'), 10);
  root.currentFontSize = isFinite(parsedFontSize) ? parsedFontSize : 20;
  var parsedBlur = parseInt(safeGetStorage('yms_blur_intensity', '56'), 10);
  root.blurIntensity = isFinite(parsedBlur) ? parsedBlur : 56;
  var parsedCoverSize = parseInt(safeGetStorage('yms_cover_size', '100'), 10);
  root.playerCoverSize = isFinite(parsedCoverSize) ? Math.max(70, Math.min(125, parsedCoverSize)) : 100;
  root.sleepTimerId = null;
  root.sleepTimerType = 'off';
  var parsedOffset = parseFloat(safeGetStorage('yms_lrc_offset', '0'));
  root.lrcOffset = isFinite(parsedOffset) ? parsedOffset : 0;

  root.EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  root.EQ_LABELS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
  root.EQ_PRESETS = {
    flat:  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bass:  [7, 5.5, 4, 2, 0, 0, 0, 1, 2, 2.5],
    pop:   [-1, 1.5, 3, 4.5, 3.5, 1, -0.5, 1.5, 3, 3.5],
    rock:  [5, 4, 2.5, 0.5, -1.5, -1, 1.5, 3.5, 5, 5.5],
    vocal: [-2, -1.5, 0, 2, 4.5, 5, 4, 2.5, 1, 0]
  };
  var parsedGains = safeParseJson(safeGetStorage('yms_eq_gains_10', '[0,0,0,0,0,0,0,0,0,0]'), [0,0,0,0,0,0,0,0,0,0]);
  if (!Array.isArray(parsedGains) || parsedGains.length !== 10) parsedGains = [0,0,0,0,0,0,0,0,0,0];
  root.savedEqGains = parsedGains.map(function (v) {
    var n = Number(v);
    var safe = isFinite(n) ? n : 0;
    return Math.max(-12, Math.min(12, Math.round(safe * 2) / 2));
  });
  root.eqEnabled = safeGetStorage('yms_eq_enabled', 'true') !== 'false';
  root.savedEqPreset = safeGetStorage('yms_eq_preset', '');

  root.abortInFlightLyricsRequests = function () {
    if (root.activeLyricsAbortCtrl) {
      try { root.activeLyricsAbortCtrl.abort(); } catch (e) {}
      root.activeLyricsAbortCtrl = null;
    }
    if (root.activeTranslateAbortCtrl) {
      try { root.activeTranslateAbortCtrl.abort(); } catch (e) {}
      root.activeTranslateAbortCtrl = null;
    }
  };

  root.cancelPendingAutoSkipTimers = function () {
    if (root.pendingLocalAutoSkipTimer) { clearTimeout(root.pendingLocalAutoSkipTimer); root.pendingLocalAutoSkipTimer = null; }
    if (root.pendingYtAutoSkipTimer) { clearTimeout(root.pendingYtAutoSkipTimer); root.pendingYtAutoSkipTimer = null; }
  };

  root.bumpPlaybackToken = function () {
    root.cancelPendingAutoSkipTimers();
    root.abortInFlightLyricsRequests();
    root.lrcData = [];
    root.ymsLyricsLoadState = 'loading';
    var nextTok = ++root.playbackToken;
    root.ymsLyricsOwnerToken = nextTok;
    if (typeof root.YMSFloatingPiP !== 'undefined' && typeof root.YMSFloatingPiP.onTrackSwitched === 'function') {
      root.YMSFloatingPiP.onTrackSwitched();
    }
    return nextTok;
  };

  root.updateLyricsHeaderInfo = function (titleText, artistText, coverSrc) {
    var tEl = document.getElementById('lrc-header-title');
    var aEl = document.getElementById('lrc-header-artist');
    var imgEl = document.getElementById('lrc-header-art');
    if (tEl && titleText !== undefined) tEl.innerText = titleText;
    if (aEl && artistText !== undefined) aEl.innerText = artistText;
    if (imgEl && coverSrc) imgEl.src = coverSrc;
  };

  root.setSegmentedActive = function (containerId, val) {
    var box = document.getElementById(containerId);
    if (!box) return;
    var valStr = String(val);
    var btns = box.querySelectorAll('.seg-btn');
    for (var i = 0; i < btns.length; i++) {
      var btn = btns[i];
      var want = String(btn.dataset.val) === valStr;
      if (btn.classList.contains('active') !== want) {
        btn.classList.toggle('active', want);
      }
    }
  };

  var lastAppliedBlurKey = '';
  root.setBlurIntensity = function (val, skipPersist) {
    var clamped = Math.max(0, Math.min(90, parseInt(val, 10) || 0));
    root.blurIntensity = clamped;
    if (!skipPersist) safeSetStorage('yms_blur_intensity', String(clamped));

    var perfProf = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function') ? root.YMSPerf.getProfile() : null;
    var capPx = perfProf ? perfProf.backdropBlurCapPx : 90;
    var effectiveBlur = Math.min(clamped, capPx);
    var forceUiBlur = !!(root.userPrefs && root.userPrefs.forceUiBlur);
    var uiBlurDisabled = effectiveBlur === 0 || (!forceUiBlur && !!(perfProf && perfProf.uiBackdropFilter === 'none'));
    var tierName = perfProf ? perfProf.tier : 'high';
    var blurKey = clamped + ':' + effectiveBlur + ':' + (uiBlurDisabled ? 1 : 0) + ':' + tierName + ':' + (forceUiBlur ? 1 : 0);

    var slider = document.getElementById('blur-intensity-slider');
    var badge = document.getElementById('blur-val-badge');
    if (slider && parseInt(slider.value, 10) !== clamped) slider.value = clamped;
    if (badge) {
      var nextBadge = clamped === 0
        ? '0px (Tắt)'
        : (effectiveBlur < clamped ? effectiveBlur + 'px (Tối ưu)' : clamped + 'px');
      if (badge.innerText !== nextBadge) badge.innerText = nextBadge;
    }

    if (lastAppliedBlurKey !== blurKey) {
      lastAppliedBlurKey = blurKey;
      var scale = (1 + (effectiveBlur / 90) * 0.34).toFixed(3);
      var isWebView = typeof document !== 'undefined' && document.body && document.body.classList.contains('is-android-webview');
      var glowBlur = (!isWebView && tierName === 'high') ? Math.min(12, Math.round(effectiveBlur * 0.25)) : 0;
      var uiGlassBlur = uiBlurDisabled ? 0 : 16;

      var docRoot = document.documentElement;
      docRoot.style.setProperty('--backdrop-blur', effectiveBlur + 'px');
      docRoot.style.setProperty('--backdrop-scale', scale);
      docRoot.style.setProperty('--art-glow-blur', glowBlur + 'px');
      docRoot.style.setProperty('--glass-ui-blur', uiGlassBlur + 'px');

      var bgBlurEl = document.getElementById('bg-blur');
      if (bgBlurEl && bgBlurEl.classList.contains('no-blur') !== (effectiveBlur === 0)) {
        bgBlurEl.classList.toggle('no-blur', effectiveBlur === 0);
      }
      if (document.body && document.body.classList.contains('no-ui-blur') !== !!uiBlurDisabled) {
        document.body.classList.toggle('no-ui-blur', !!uiBlurDisabled);
      }
      if (root._lastRawBackdropCover && typeof root.setBackdropCover === 'function') {
        root.setBackdropCover(root._lastRawBackdropCover);
      }
    }
    root.setSegmentedActive('seg-blur-presets', clamped);
  };

  var _backdropBakeCache = new Map();
  var _backdropBakeCanvas = null;
  var _backdropBakeCtx = null;
  var _backdropDownCanvas = null;
  var _backdropDownCtx = null;

  root.setBackdropCover = function (coverSrc) {
    var bgEl = root.bgBlur || document.getElementById('bg-blur');
    if (!bgEl) return;
    var rawSrc = coverSrc ? String(coverSrc) : '';
    root._lastRawBackdropCover = rawSrc;

    if (!rawSrc) {
      bgEl._ymsRawCover = '';
      root._lastBackdropBakeKey = '';
      bgEl.classList.remove('is-preblurred', 'blur-fallback-lite');
      bgEl.removeAttribute('src');
      return;
    }

    var perfProf = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function') ? root.YMSPerf.getProfile() : null;
    var capPx = perfProf ? perfProf.backdropBlurCapPx : 90;
    var blurPx = Math.min(typeof root.blurIntensity === 'number' ? root.blurIntensity : 56, capPx);

    if (blurPx <= 0) {
      bgEl._ymsRawCover = rawSrc;
      root._lastBackdropBakeKey = '';
      bgEl.classList.remove('is-preblurred', 'blur-fallback-lite');
      if (bgEl.src !== rawSrc) bgEl.src = rawSrc;
      return;
    }

    var cacheKey = rawSrc + '|' + blurPx;
    root._lastBackdropBakeKey = cacheKey;
    if (_backdropBakeCache.has(cacheKey)) {
      var cachedUrl = _backdropBakeCache.get(cacheKey);
      bgEl._ymsRawCover = rawSrc;
      bgEl.classList.remove('blur-fallback-lite');
      bgEl.classList.add('is-preblurred');
      if (bgEl.src !== cachedUrl) bgEl.src = cachedUrl;
      return;
    }

    var sameCoverPreblurred = bgEl._ymsRawCover === rawSrc && bgEl.classList.contains('is-preblurred') && !!bgEl.src;
    bgEl._ymsRawCover = rawSrc;
    if (!sameCoverPreblurred) {
      bgEl.classList.remove('is-preblurred', 'blur-fallback-lite');
      if (bgEl.src !== rawSrc) bgEl.src = rawSrc;
    }

    var loader = new Image();
    if (/^https?:\/\//i.test(rawSrc)) {
      loader.crossOrigin = 'anonymous';
    }
    loader.onerror = function () {
      if (root._lastRawBackdropCover !== rawSrc || root._lastBackdropBakeKey !== cacheKey) return;
      var activeBg = root.bgBlur || document.getElementById('bg-blur');
      if (activeBg && !activeBg.classList.contains('is-preblurred')) {
        activeBg.classList.add('blur-fallback-lite');
      }
    };
    loader.onload = function () {
      if (root._lastRawBackdropCover !== rawSrc) return;
      try {
        if (!_backdropDownCanvas) {
          _backdropDownCanvas = document.createElement('canvas');
          _backdropDownCanvas.width = 32;
          _backdropDownCanvas.height = 32;
          _backdropDownCtx = _backdropDownCanvas.getContext('2d');
        }
        if (!_backdropBakeCanvas) {
          _backdropBakeCanvas = document.createElement('canvas');
          _backdropBakeCanvas.width = 96;
          _backdropBakeCanvas.height = 96;
          _backdropBakeCtx = _backdropBakeCanvas.getContext('2d');
        }
        var dCtx = _backdropDownCtx;
        var bCtx = _backdropBakeCtx;
        if (!dCtx || !bCtx) return;

        dCtx.clearRect(0, 0, 32, 32);
        dCtx.drawImage(loader, 0, 0, 32, 32);

        bCtx.save();
        bCtx.clearRect(0, 0, 96, 96);
        var canvasBlurR = Math.max(2.5, Math.min(18, blurPx * 0.28));
        if ('filter' in bCtx) {
          bCtx.filter = 'blur(' + canvasBlurR.toFixed(1) + 'px)';
        }
        bCtx.drawImage(_backdropDownCanvas, -18, -18, 132, 132);
        bCtx.restore();

        var bakedUrl = _backdropBakeCanvas.toDataURL('image/jpeg', 0.85);
        if (bakedUrl && bakedUrl.indexOf('data:image/') === 0) {
          if (_backdropBakeCache.size >= 6) {
            var firstKey = _backdropBakeCache.keys().next().value;
            if (firstKey !== undefined) _backdropBakeCache.delete(firstKey);
          }
          _backdropBakeCache.set(cacheKey, bakedUrl);
          if (root._lastRawBackdropCover === rawSrc && root._lastBackdropBakeKey === cacheKey) {
            var activeBg = root.bgBlur || document.getElementById('bg-blur');
            if (activeBg) {
              activeBg._ymsRawCover = rawSrc;
              activeBg.classList.remove('blur-fallback-lite');
              activeBg.classList.add('is-preblurred');
              if (activeBg.src !== bakedUrl) activeBg.src = bakedUrl;
            }
          }
        }
      } catch (e) {
        var activeBgErr = root.bgBlur || document.getElementById('bg-blur');
        if (activeBgErr && root._lastRawBackdropCover === rawSrc && root._lastBackdropBakeKey === cacheKey && !activeBgErr.classList.contains('is-preblurred')) {
          activeBgErr.classList.add('blur-fallback-lite');
        }
      }
    };
    loader.src = rawSrc;
  };

  var lastAppliedCoverScale = '';
  root.setPlayerCoverSize = function (val) {
    var parsed = parseInt(val, 10);
    var clamped = Math.max(70, Math.min(125, isFinite(parsed) ? parsed : 100));
    var changed = root.playerCoverSize !== clamped;
    root.playerCoverSize = clamped;
    safeSetStorage('yms_cover_size', String(clamped));

    var slider = document.getElementById('cover-size-slider');
    var badge = document.getElementById('cover-size-val-badge');
    if (slider && parseInt(slider.value, 10) !== clamped) slider.value = clamped;
    var badgeTxt = clamped + '%';
    if (badge && badge.innerText !== badgeTxt) badge.innerText = badgeTxt;

    var scaleStr = (clamped / 100).toFixed(2);
    if (lastAppliedCoverScale !== scaleStr) {
      lastAppliedCoverScale = scaleStr;
      document.documentElement.style.setProperty('--player-cover-scale', scaleStr);
    }
    root.setSegmentedActive('seg-cover-size-presets', clamped);
    if (changed && typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshSummaries === 'function') {
      root.YMSSettings.refreshSummaries();
    }
  };

  root.updateNetworkBadge = function (overrideOnline) {
    var online = typeof overrideOnline === 'boolean'
      ? overrideOnline
      : (typeof navigator !== 'undefined' ? !!navigator.onLine : true);
    var badge = document.getElementById('net-status-badge');
    if (badge) {
      badge.innerText = online ? '● ONLINE' : '○ OFFLINE';
      badge.style.color = online ? 'var(--primary)' : 'var(--outline)';
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('yms-offline', !online);
    }
    YMSBus.emit('network:change', { online: online });
  };

  root.setLanguage = function (lang) {
    if (root.currentLang === lang) return;
    root.currentLang = lang;
    safeSetStorage('yms_lang', lang);
    root.applyLanguage(lang);
    vibrate();
  };

  root.applyLanguage = function (lang) {
    var dict = i18nDict[lang] || i18nDict.vi;
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      var key = el.getAttribute('data-i18n');
      if (dict[key] && el.innerText !== dict[key]) el.innerText = dict[key];
    });
    root.setSegmentedActive('seg-language', lang);
    var searchInput = document.getElementById('settings-search-input');
    if (searchInput) {
      var nextPh = lang === 'en'
        ? 'Search settings (theme, lyrics, equalizer, permissions...)'
        : 'Tìm nhanh cài đặt (theme, lyric, equalizer, quyền...)';
      if (searchInput.placeholder !== nextPh) searchInput.placeholder = nextPh;
    }
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshAll === 'function') {
      root.YMSSettings.refreshAll();
    }
  };

  root.openEqSettings = function () {
    var settingsNav = document.querySelector('.nav-item[data-tab="settings"]');
    if (typeof root.setTab === 'function') root.setTab('settings', settingsNav);
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.openGroup === 'function') {
      root.YMSSettings.openGroup('appearance', { focusRowId: 'eq-settings-card' });
    } else {
      setTimeout(function () {
        var eqCard = document.getElementById('eq-settings-card');
        if (eqCard) eqCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    }
  };

  root.getUntransformedLayoutRect = function (el) {
    var left = 0;
    var top = 0;
    var cur = el;
    while (cur) {
      left += cur.offsetLeft || 0;
      top += cur.offsetTop || 0;
      cur = cur.offsetParent;
    }
    return {
      left: left,
      top: top,
      width: el ? el.offsetWidth || 0 : 0,
      height: el ? el.offsetHeight || 0 : 0
    };
  };

  root.updateYouTubeDockGeometry = function () {
    var dock = document.getElementById('yt-player-dock');
    var tabPlayer = document.getElementById('tab-player');
    var stage = document.querySelector('#tab-player .art-container-outer');
    if (!dock) return;

    var vw = window.innerWidth || document.documentElement.clientWidth || 360;
    var vh = window.innerHeight || document.documentElement.clientHeight || 640;

    var sideInset = vw >= 768 ? 32 : 18;
    var centerY = vh * 0.36;
    var availW = Math.max(160, vw - sideInset * 2);
    var availH = Math.max(90, vh * 0.34);

    if (stage && tabPlayer && tabPlayer.offsetHeight > 0) {
      var box = root.getUntransformedLayoutRect(stage);
      if (box.width > 40 && box.height > 40) {
        var verticalGap = Math.max(10, Math.min(24, box.height * 0.06));
        centerY = box.top + box.height * 0.5;
        availW = Math.max(160, Math.min(box.width, vw - sideInset * 2));
        availH = Math.max(90, box.height - verticalGap * 2);
      }
    }

    var maxWidthByStage = Math.min(availW, 640);
    var maxWidthByHeight = availH * (16 / 9);
    var rawW = Math.min(maxWidthByStage, maxWidthByHeight);
    var videoW = Math.round(Math.max(Math.min(120, rawW), rawW));
    var videoH = Math.round(videoW * (9 / 16));

    var docRoot = document.documentElement;
    docRoot.style.setProperty('--yt-dock-top', centerY.toFixed(1) + 'px');
    docRoot.style.setProperty('--yt-dock-w', videoW + 'px');
    docRoot.style.setProperty('--yt-dock-h', videoH + 'px');
  };

  root.setPlayerLayout = function (layout, silent) {
    if (silent === undefined) silent = false;
    if (!silent && root.playerLayout === layout) return;
    root.playerLayout = layout;
    root.savedLocalLayout = layout;
    safeSetStorage('yms_player_layout', layout);
    root.applyPlayerLayoutUI(layout, !silent);
    root.setSegmentedActive('seg-player-layout', layout);
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshAll === 'function') {
      root.YMSSettings.refreshAll();
    }
    if (!silent) vibrate();
  };

  root.applyPlayerLayoutUI = function (layout, animate) {
    if (animate === undefined) animate = false;
    var tabPlayer = document.getElementById('tab-player');
    var artZone = document.getElementById('art-touch-zone');
    if (animate && tabPlayer) {
      tabPlayer.classList.add('layout-transitioning');
      clearTimeout(tabPlayer._layoutAnimTimer);
      tabPlayer._layoutAnimTimer = setTimeout(function () {
        tabPlayer.classList.remove('layout-transitioning');
      }, 360);
    }
    var modes = ['poweramp', 'half-vinyl', 'vinyl'];
    for (var i = 0; i < modes.length; i++) {
      var cls = 'player-mode-' + modes[i];
      var want = modes[i] === layout;
      if (document.body.classList.contains(cls) !== want) {
        document.body.classList.toggle(cls, want);
      }
    }
    if (tabPlayer && tabPlayer.classList.contains('layout-half-vinyl') !== (layout === 'half-vinyl')) {
      tabPlayer.classList.toggle('layout-half-vinyl', layout === 'half-vinyl');
    }
    if (artZone && artZone.classList.contains('is-vinyl') !== (layout === 'vinyl')) {
      artZone.classList.toggle('is-vinyl', layout === 'vinyl');
    }
    root.updateYouTubeDockGeometry();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(root.updateYouTubeDockGeometry);
  };

  root.initCoreDOMRefs = function () {
    root.audio = document.getElementById('audio-engine');
    root.svgPlayIcon = document.getElementById('svg-play-icon');
    root.btnMiniPlay = document.getElementById('btn-mini-play');
    root.btnPlayPrimary = document.getElementById('btn-play-primary');
    root.artGlow = document.getElementById('art-glow');
    root.artImg = document.getElementById('art-img');
    root.bgBlur = document.getElementById('bg-blur');
    root.miniArt = document.getElementById('mini-art');
    root.btnShuffle = document.getElementById('btn-shuffle');
    root.btnRepeat = document.getElementById('btn-repeat');
    root.btnFav = document.getElementById('btn-fav');
    root.hvBtnFav = document.getElementById('hv-btn-fav');
    root.statusBadge = document.getElementById('playing-status-badge');
    root.miniPlayer = document.getElementById('mini-player');
    root.lrcHeaderArt = document.getElementById('lrc-header-art');

    if (root.btnShuffle) root.btnShuffle.classList.toggle('active', root.isShuffle);
    if (root.btnRepeat) root.btnRepeat.classList.toggle('active', root.repeatMode > 0);

    [root.artImg, root.miniArt, root.lrcHeaderArt].filter(Boolean).forEach(function (img) {
      img.src = defaultSvgCover;
      img.onerror = function () { this.onerror = null; this.src = defaultSvgCover; };
    });
    if (root.bgBlur) {
      root.bgBlur.onerror = function () {
        this.onerror = null;
        if (typeof root.setBackdropCover === 'function') root.setBackdropCover(defaultSvgCover);
        else this.src = defaultSvgCover;
      };
      root.setBackdropCover(defaultSvgCover);
    }

    var dynArtEl = document.getElementById('toggle-dynamic-art');
    var lrcAnimEl = document.getElementById('toggle-lyric-anim');
    var autoTransEl = document.getElementById('toggle-auto-trans');
    if (dynArtEl) dynArtEl.checked = root.isDynamicArtEnabled;
    if (lrcAnimEl) lrcAnimEl.checked = root.isLyricAnimEnabled;
    if (autoTransEl) autoTransEl.checked = root.isTranslationEnabled;
    if (typeof root.updateTranslationButtonsUI === 'function') root.updateTranslationButtonsUI();

    if (typeof window !== 'undefined' && !window.showDirectoryPicker) {
      var btnDirApi = document.getElementById('btn-dir-api');
      if (btnDirApi) btnDirApi.style.display = 'none';
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', function () { root.updateNetworkBadge(true); });
      window.addEventListener('offline', function () { root.updateNetworkBadge(false); });
    }
    root.updateNetworkBadge();
  };

  root.writeBlobToChosenLocation = async function (blob, fileName, mimeType) {
    if (typeof window !== 'undefined' && window.showSaveFilePicker) {
      try {
        var ext = String(fileName || '').split('.').pop() || 'json';
        var acceptObj = {};
        acceptObj[mimeType] = ['.' + ext];
        var fh = await window.showSaveFilePicker({
          suggestedName: fileName,
          types: [{ description: ext.toUpperCase() + ' File', accept: acceptObj }]
        });
        var writable = await fh.createWritable();
        await writable.write(blob);
        await writable.close();
        return { savedToFolder: true, fileHandle: fh };
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
      }
    }

    var bridge = (typeof root.getAndroidBridge === 'function')
      ? root.getAndroidBridge()
      : ((typeof getAndroidBridge === 'function') ? getAndroidBridge() : null);
    if (bridge && typeof bridge.saveBase64File === 'function' && blob.size <= 25 * 1024 * 1024) {
      try {
        var dataUrl = await new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function () { resolve(String(reader.result || '')); };
          reader.onerror = function () { reject(new Error('FileReader error')); };
          reader.readAsDataURL(blob);
        });
        var commaIdx = dataUrl.indexOf(',');
        var b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        bridge.saveBase64File(fileName, mimeType || blob.type || 'application/octet-stream', b64);
        return { savedToFolder: true, fileHandle: null };
      } catch (e) {}
    }

    var isWebViewEnv = /; wv\)|Android.*Version\/[0-9.]+/i.test(navigator.userAgent || '') || !!bridge;
    if (isWebViewEnv && blob.size <= 12 * 1024 * 1024) {
      try {
        var wvDataUrl = await new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function () { resolve(String(reader.result || '')); };
          reader.onerror = function () { reject(new Error('FileReader error')); };
          reader.readAsDataURL(blob);
        });
        var aWv = document.createElement('a');
        aWv.href = wvDataUrl;
        aWv.download = fileName;
        aWv.style.display = 'none';
        document.body.appendChild(aWv);
        aWv.click();
        setTimeout(function () { if (aWv.parentNode) document.body.removeChild(aWv); }, 2500);
        return { savedToFolder: false, fileHandle: null };
      } catch (e) {}
    }

    var objUrl = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = objUrl;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) document.body.removeChild(a);
      URL.revokeObjectURL(objUrl);
    }, 4000);
    return { savedToFolder: false, fileHandle: null };
  };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
