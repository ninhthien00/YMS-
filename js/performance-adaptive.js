/* ==========================================================================
   YMS Adaptive Performance & Hardware Tier Engine (3-Tier Profile)
   - Classifies Android / WebView devices across 3 performance tiers:
       HIGH   (> 600,000 AnTuTu): Full 60fps animations, glass blur & lyric depth
       MEDIUM (300k–600k AnTuTu): 30–45fps effects, light blur, card glass off
       LOW    (< 300,000 AnTuTu): Complex visualizer off, minimal blur, low RAM caps
   - Supports user override in Settings: Auto | Low | Medium | High
   ========================================================================== */
(function (root) {
  'use strict';

  var STORAGE_KEY_MODE = 'yms_perf_mode';
  var SESSION_AUTO_HINT_KEY = 'yms_perf_auto_tier_hint';
  var VALID_MODES = ['auto', 'low', 'medium', 'high'];

  var TIER_PROFILES = {
    low: {
      tier: 'low',
      visualizerEnabled: true,
      visualizerAllowComplex: false,
      visualizerIdleEnabled: false,
      visualizerFps: 18,
      visualizerDprCap: 1,
      visualizerLiquidSegments: 16,
      visualizerBarCount: 22,
      visualizerWavePoints: 24,
      backdropBlurCapPx: 18,
      uiBackdropFilter: 'none',
      lyricsBlurEnabled: false,
      lyricsBlurWindow: 0,
      lyricsSyncFps: 30,
      lyricsDomWindowRadius: 16,
      waveformTargetFps: 20,
      waveformAudioDecode: false,
      hqCoverMaxDim: 640,
      coverThumbCacheMax: 72,
      lyricsCacheMax: 60,
      libraryChunkSize: 40,
      maxCoverWorkers: 2
    },
    medium: {
      tier: 'medium',
      visualizerEnabled: true,
      visualizerAllowComplex: true,
      visualizerIdleEnabled: false,
      visualizerFps: 30,
      visualizerDprCap: 1.5,
      visualizerLiquidSegments: 24,
      visualizerBarCount: 32,
      visualizerWavePoints: 36,
      backdropBlurCapPx: 36,
      uiBackdropFilter: 'surfaces',
      lyricsBlurEnabled: true,
      lyricsBlurWindow: 4,
      lyricsSyncFps: 45,
      lyricsDomWindowRadius: 22,
      waveformTargetFps: 30,
      waveformAudioDecode: true,
      hqCoverMaxDim: 768,
      coverThumbCacheMax: 110,
      lyricsCacheMax: 100,
      libraryChunkSize: 50,
      maxCoverWorkers: 2
    },
    high: {
      tier: 'high',
      visualizerEnabled: true,
      visualizerAllowComplex: true,
      visualizerIdleEnabled: true,
      visualizerFps: 60,
      visualizerDprCap: 2.25,
      visualizerLiquidSegments: 44,
      visualizerBarCount: 48,
      visualizerWavePoints: 64,
      backdropBlurCapPx: 90,
      uiBackdropFilter: 'full',
      lyricsBlurEnabled: true,
      lyricsBlurWindow: 6,
      lyricsSyncFps: 60,
      lyricsDomWindowRadius: 28,
      waveformTargetFps: 60,
      waveformAudioDecode: true,
      hqCoverMaxDim: 1024,
      coverThumbCacheMax: 160,
      lyricsCacheMax: 150,
      libraryChunkSize: 60,
      maxCoverWorkers: 3
    }
  };

  function getSavedMode() {
    try {
      var raw = (typeof root.safeGetStorage === 'function')
        ? root.safeGetStorage(STORAGE_KEY_MODE, 'auto')
        : (typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY_MODE) : 'auto');
      return VALID_MODES.indexOf(raw) !== -1 ? raw : 'auto';
    } catch (e) {
      return 'auto';
    }
  }

  function detectHardwareTier(signals) {
    var s = signals || {};
    var nav = (typeof navigator !== 'undefined' && navigator) ? navigator : {};
    var scr = (typeof screen !== 'undefined' && screen) ? screen : {};
    var win = (typeof window !== 'undefined' && window) ? window : {};

    var mem = Number(s.deviceMemory !== undefined ? s.deviceMemory : (nav.deviceMemory || 0));
    var cores = Number(s.hardwareConcurrency !== undefined ? s.hardwareConcurrency : (nav.hardwareConcurrency || 0));
    var ua = String(s.userAgent !== undefined ? s.userAgent : (nav.userAgent || ''));
    var dpr = Number(s.devicePixelRatio !== undefined ? s.devicePixelRatio : (win.devicePixelRatio || 1));
    var maxScr = Math.max(
      Number(s.screenWidth || scr.width || 0),
      Number(s.screenHeight || scr.height || 0)
    );
    var isAndroid = /Android/i.test(ua);

    if (mem > 0 && mem <= 3) return 'low';
    if (isAndroid && cores > 0 && cores <= 4) return 'low';
    if (isAndroid && mem > 0 && mem <= 4 && cores > 0 && cores <= 6 && dpr <= 2.2) return 'low';
    if (isAndroid && dpr > 0 && dpr <= 1.5 && cores > 0 && cores <= 6) return 'low';

    if (mem > 0 && mem <= 4) return 'medium';
    if (isAndroid && mem > 0 && mem <= 6) return 'medium';
    if (isAndroid && cores > 0 && cores <= 6) return 'medium';
    if (isAndroid && !mem && dpr > 0 && dpr < 2.2 && maxScr > 0 && maxScr <= 960) return 'medium';

    return 'high';
  }

  var currentMode = getSavedMode();
  var detectedTier = detectHardwareTier();
  var autoRuntimeHint = null;
  try {
    if (typeof sessionStorage !== 'undefined') {
      var savedHint = sessionStorage.getItem(SESSION_AUTO_HINT_KEY);
      if (savedHint === 'low' || savedHint === 'medium' || savedHint === 'high') {
        autoRuntimeHint = savedHint;
      }
    }
  } catch (e) {}

  var listeners = new Set();

  function getActiveTier() {
    if (currentMode === 'low' || currentMode === 'medium' || currentMode === 'high') {
      return currentMode;
    }
    if (autoRuntimeHint) {
      var rank = { low: 0, medium: 1, high: 2 };
      return rank[autoRuntimeHint] < rank[detectedTier] ? autoRuntimeHint : detectedTier;
    }
    return detectedTier;
  }

  function getProfile(tierOverride) {
    var t = tierOverride || getActiveTier();
    return TIER_PROFILES[t] || TIER_PROFILES.high;
  }

  function applyDOMTierClasses() {
    if (typeof document === 'undefined' || !document.body) return;
    var prof = getProfile();
    var body = document.body;
    body.classList.remove('perf-tier-low', 'perf-tier-medium', 'perf-tier-high');
    body.classList.add('perf-tier-' + prof.tier);

    var docRoot = document.documentElement;
    if (docRoot && docRoot.style) {
      docRoot.style.setProperty('--perf-blur-cap', prof.backdropBlurCapPx + 'px');
      docRoot.style.setProperty('--perf-lyrics-blur-max', prof.lyricsBlurEnabled ? '1' : '0');
    }
    root.COVER_THUMB_CACHE_MAX = prof.coverThumbCacheMax;
    root.LYRICS_CACHE_MAX = prof.lyricsCacheMax;

    if (typeof root.setBlurIntensity === 'function' && typeof root.blurIntensity === 'number') {
      root.setBlurIntensity(root.blurIntensity, true);
    }
  }

  function emitTierChange() {
    var prof = getProfile();
    applyDOMTierClasses();
    listeners.forEach(function (fn) {
      try { fn(prof, currentMode); } catch (e) {}
    });
    if (root.YMSBus && typeof root.YMSBus.emit === 'function') {
      root.YMSBus.emit('perf:change', { mode: currentMode, tier: prof.tier, profile: prof });
    }
  }

  function setMode(nextMode, silent) {
    var normalized = VALID_MODES.indexOf(nextMode) !== -1 ? nextMode : 'auto';
    currentMode = normalized;
    if (typeof root.safeSetStorage === 'function') {
      root.safeSetStorage(STORAGE_KEY_MODE, normalized);
    } else {
      try { localStorage.setItem(STORAGE_KEY_MODE, normalized); } catch (e) {}
    }
    if (normalized !== 'auto') {
      autoRuntimeHint = null;
      try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(SESSION_AUTO_HINT_KEY); } catch (e) {}
    }
    emitTierChange();
    if (!silent && typeof root.showToast === 'function') {
      var labels = {
        auto: 'Hiệu năng: Tự động (' + getActiveTier().toUpperCase() + ')',
        low: 'Hiệu năng: Thấp (Tiết kiệm tối đa)',
        medium: 'Hiệu năng: Trung bình (Cân bằng)',
        high: 'Hiệu năng: Cao (Đầy đủ hiệu ứng)'
      };
      root.showToast(labels[normalized] || labels.auto);
    }
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshAll === 'function') {
      root.YMSSettings.refreshAll();
    }
    if (!silent && typeof root.vibrate === 'function') root.vibrate();
  }

  var watchdogSampled = false;
  function runLightweightFrameWatchdog() {
    if (watchdogSampled || currentMode !== 'auto' || detectedTier === 'low') return;
    if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function' || typeof performance === 'undefined') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    watchdogSampled = true;

    var frameCount = 0;
    var slowFrames = 0;
    var lastTs = performance.now();

    function step(now) {
      if (currentMode !== 'auto' || (typeof document !== 'undefined' && document.hidden)) return;
      var delta = now - lastTs;
      lastTs = now;
      if (frameCount > 2) {
        if (delta > 34) slowFrames++;
      }
      frameCount++;
      if (frameCount < 28) {
        requestAnimationFrame(step);
        return;
      }
      if (slowFrames >= 12) {
        var nextHint = detectedTier === 'high' ? 'medium' : 'low';
        if (autoRuntimeHint !== nextHint) {
          autoRuntimeHint = nextHint;
          try {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.setItem(SESSION_AUTO_HINT_KEY, nextHint);
            }
          } catch (e) {}
          emitTierChange();
        }
      }
    }

    setTimeout(function () {
      if (typeof document !== 'undefined' && !document.hidden) {
        lastTs = performance.now();
        requestAnimationFrame(step);
      }
    }, 1600);
  }

  function init() {
    detectedTier = detectHardwareTier();
    applyDOMTierClasses();
    runLightweightFrameWatchdog();
  }

  function onChange(cb) {
    if (typeof cb !== 'function') return function () {};
    listeners.add(cb);
    return function () { listeners.delete(cb); };
  }

  function getHardwareSummary() {
    var nav = (typeof navigator !== 'undefined' && navigator) ? navigator : {};
    var mem = nav.deviceMemory ? nav.deviceMemory + ' GB RAM' : '';
    var cores = nav.hardwareConcurrency ? nav.hardwareConcurrency + ' nhân' : '';
    var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio.toFixed(1) + 'x' : '';
    return [mem, cores, dpr].filter(Boolean).join(' · ') || 'WebView';
  }

  root.YMSPerf = {
    init: init,
    detectHardwareTier: detectHardwareTier,
    getMode: function () { return currentMode; },
    getDetectedTier: function () { return detectedTier; },
    getTier: getActiveTier,
    getProfile: getProfile,
    setMode: setMode,
    onChange: onChange,
    applyDOMTierClasses: applyDOMTierClasses,
    getHardwareSummary: getHardwareSummary,
    TIER_PROFILES: TIER_PROFILES
  };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
