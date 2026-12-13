/* ==========================================================================
   YMS Adaptive Performance & Hardware Tier Engine (3-Tier Profile)
   - Classifies Android / WebView devices across 3 performance tiers:
       HIGH   (> 600,000 AnTuTu): Full 60fps animations, glass blur & lyric depth
       MEDIUM (300k–600k AnTuTu): Balanced 36–45fps effects, light blur, glass off
       LOW    (< 300,000 AnTuTu): Reduced blur/decorations, 20fps viz, low RAM caps
   - Combines static hardware signals (RAM, CPU cores, DPR, WebGL GPU probe)
     with active runtime FPS monitoring in 'auto' mode.
   - Supports user override in Settings: Auto | Low | Medium | High
   ========================================================================== */
(function (root) {
  'use strict';

  var STORAGE_KEY_MODE = 'yms_perf_mode';
  var SESSION_AUTO_HINT_KEY = 'yms_perf_auto_tier_hint';
  var VALID_MODES = ['auto', 'low', 'medium', 'high'];

  function isAndroidWebViewEnv() {
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
    if (/; wv\)|Android.*Version\/[0-9.]+/i.test(ua)) return true;
    try {
      if (typeof window !== 'undefined' && window.Capacitor) {
        if (typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) return true;
        if (typeof window.Capacitor.getPlatform === 'function' && window.Capacitor.getPlatform() === 'android') return true;
      }
      if (typeof window !== 'undefined' && window.YMSNative && typeof window.YMSNative.isAvailable === 'function' && window.YMSNative.isAvailable()) {
        return true;
      }
    } catch (e) {}
    return false;
  }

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
      backdropBlurCapPx: 14,
      uiBackdropFilter: 'none',
      lyricsBlurEnabled: false,
      lyricsBlurWindow: 0,
      lyricsBlurScale: 0,
      lyricsSyncFps: 30,
      lyricsDomWindowRadius: 14,
      waveformTargetFps: 20,
      waveformAudioDecode: false,
      hqCoverMaxDim: 640,
      coverThumbCacheMax: 64,
      lyricsCacheMax: 50,
      libraryChunkSize: 36,
      maxCoverWorkers: 1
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
      backdropBlurCapPx: 20,
      uiBackdropFilter: 'none',
      lyricsBlurEnabled: true,
      lyricsBlurWindow: 2,
      lyricsBlurScale: 0.45,
      lyricsSyncFps: 60,
      lyricsDomWindowRadius: 18,
      waveformTargetFps: 30,
      waveformAudioDecode: false,
      hqCoverMaxDim: 768,
      coverThumbCacheMax: 100,
      lyricsCacheMax: 90,
      libraryChunkSize: 48,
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
      backdropBlurCapPx: 64,
      uiBackdropFilter: 'full',
      lyricsBlurEnabled: true,
      lyricsBlurWindow: 4,
      lyricsBlurScale: 1.0,
      lyricsSyncFps: 60,
      lyricsDomWindowRadius: 24,
      waveformTargetFps: 60,
      waveformAudioDecode: true,
      hqCoverMaxDim: 1024,
      coverThumbCacheMax: 150,
      lyricsCacheMax: 140,
      libraryChunkSize: 60,
      maxCoverWorkers: 3
    }
  };

  var cachedGpuRenderer = null;
  function probeWebGLRendererOnce() {
    if (cachedGpuRenderer !== null) return cachedGpuRenderer;
    cachedGpuRenderer = '';
    if (typeof document === 'undefined' || typeof WebGLRenderingContext === 'undefined') {
      return cachedGpuRenderer;
    }
    try {
      var c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      var gl = c.getContext('webgl', {
        failIfMajorPerformanceCaveat: false,
        antialias: false,
        depth: false,
        stencil: false,
        alpha: false
      }) || c.getContext('experimental-webgl');
      if (gl) {
        var dbg = gl.getExtension('WEBGL_debug_renderer_info');
        var renderer = dbg
          ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '')
          : String(gl.getParameter(gl.RENDERER) || '');
        cachedGpuRenderer = renderer.trim();
        var loseCtx = gl.getExtension('WEBGL_lose_context');
        if (loseCtx && typeof loseCtx.loseContext === 'function') {
          loseCtx.loseContext();
        }
      }
      c.width = 0;
      c.height = 0;
    } catch (e) {}
    return cachedGpuRenderer;
  }

  function classifyGpuRenderer(rendererRaw) {
    var r = String(rendererRaw || '').toLowerCase();
    if (!r) return '';

    if (/(swiftshader|llvmpipe|softpipe|basic render)/i.test(r)) {
      return 'low';
    }

    var adrenoMatch = r.match(/adreno(?:\s*\(tm\))?\s*(\d{3})/);
    if (adrenoMatch) {
      var num = parseInt(adrenoMatch[1], 10);
      if (num < 600 || num === 610 || num === 612 || num === 616 || num === 618) return 'low';
      if (num < 660) return 'medium';
      if (num >= 710) return 'high';
      return 'medium';
    }

    var maliGMatch = r.match(/mali-g(\d+)/);
    if (maliGMatch) {
      var gNum = parseInt(maliGMatch[1], 10);
      if (gNum <= 57) return 'low';
      if (gNum <= 77) return 'medium';
      return 'high';
    }
    if (/mali-(t|4|mp)/i.test(r) || /powervr/i.test(r) || /videocore/i.test(r)) {
      return 'low';
    }
    if (/immortalis/i.test(r) || /xclipse\s*9[245]\d/i.test(r)) {
      return 'high';
    }
    return '';
  }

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
    var shouldProbeGpu = !signals || (!signals.skipGpuProbe && signals.gpuRenderer === undefined);
    var gpuHint = s.gpuRenderer !== undefined
      ? classifyGpuRenderer(s.gpuRenderer)
      : (shouldProbeGpu ? classifyGpuRenderer(probeWebGLRendererOnce()) : '');
    var isAndroid = /Android/i.test(ua);

    if (mem > 0 && mem <= 3) return 'low';
    if (isAndroid && cores > 0 && cores <= 4) return 'low';
    if (isAndroid && mem > 0 && mem <= 4 && cores > 0 && cores <= 6 && dpr <= 2.2) return 'low';
    if (isAndroid && dpr > 0 && dpr <= 1.5 && cores > 0 && cores <= 6) return 'low';
    if (isAndroid && gpuHint === 'low') return 'low';

    if (mem > 0 && mem <= 4) return 'medium';
    if (isAndroid && mem > 0 && mem <= 6) return 'medium';
    if (isAndroid && cores > 0 && cores <= 6) return 'medium';
    if (gpuHint === 'medium' || (gpuHint === 'low' && !isAndroid)) return 'medium';
    if (isAndroid && !mem && dpr > 0 && dpr < 2.2 && maxScr > 0 && maxScr <= 960) return 'medium';

    return 'high';
  }

  var currentMode = getSavedMode();
  var detectedTier = detectHardwareTier({ skipGpuProbe: true });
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
    var base = TIER_PROFILES[t] || TIER_PROFILES.high;
    if (!isAndroidWebViewEnv()) return base;
    return Object.assign({}, base, {
      backdropBlurCapPx: Math.min(base.backdropBlurCapPx, 20),
      lyricsBlurWindow: Math.min(base.lyricsBlurWindow, 3),
      lyricsBlurScale: Math.min(base.lyricsBlurScale, 0.60),
      lyricsDomWindowRadius: Math.min(base.lyricsDomWindowRadius, 14)
    });
  }

  var lastAppliedBlurCapPx = null;
  function applyDOMTierClasses() {
    if (typeof document === 'undefined' || !document.body) return;
    var prof = getProfile();
    var body = document.body;
    body.classList.toggle('is-android-webview', isAndroidWebViewEnv());
    body.classList.remove('perf-tier-low', 'perf-tier-medium', 'perf-tier-high');
    body.classList.add('perf-tier-' + prof.tier);

    var forceUiBlur = !!(root.userPrefs && root.userPrefs.forceUiBlur);
    var blurOffByUser = typeof root.blurIntensity === 'number' && root.blurIntensity === 0;
    var disableUiBlur = blurOffByUser || (!forceUiBlur && prof.uiBackdropFilter === 'none');
    body.classList.toggle('no-ui-blur', disableUiBlur);
    body.classList.toggle('force-ui-blur', forceUiBlur && !blurOffByUser);

    var docRoot = document.documentElement;
    if (docRoot && docRoot.style) {
      docRoot.style.setProperty('--perf-blur-cap', prof.backdropBlurCapPx + 'px');
      docRoot.style.setProperty('--perf-lyrics-blur-max', prof.lyricsBlurEnabled ? '1' : '0');
    }
    root.COVER_THUMB_CACHE_MAX = prof.coverThumbCacheMax;
    root.LYRICS_CACHE_MAX = prof.lyricsCacheMax;

    if (lastAppliedBlurCapPx !== prof.backdropBlurCapPx && typeof root.setBlurIntensity === 'function' && typeof root.blurIntensity === 'number') {
      lastAppliedBlurCapPx = prof.backdropBlurCapPx;
      root.setBlurIntensity(root.blurIntensity, true);
    } else {
      lastAppliedBlurCapPx = prof.backdropBlurCapPx;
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
    if (normalized === 'auto') {
      if (cachedGpuRenderer === null) {
        detectedTier = detectHardwareTier();
      }
    } else {
      autoRuntimeHint = null;
      try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(SESSION_AUTO_HINT_KEY); } catch (e) {}
    }
    rtWindowSumMs = 0;
    rtWindowCount = 0;
    rtSlowWindows = 0;
    rtSmoothWindows = 0;
    rtSmoothMs = 0;
    rtLastSwitchCooldownUntil = 0;
    rtSessionUpgradeCount = 0;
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

  function applyAutoDowngrade(nextHint) {
    if (currentMode !== 'auto') return false;
    var active = getActiveTier();
    var rank = { low: 0, medium: 1, high: 2 };
    if (rank[nextHint] >= rank[active]) return false;
    autoRuntimeHint = nextHint;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(SESSION_AUTO_HINT_KEY, nextHint);
      }
    } catch (e) {}
    emitTierChange();
    return true;
  }

  var MAX_SESSION_UPGRADES = 2;
  var rtSessionUpgradeCount = 0;

  function applyAutoUpgrade(nextHint) {
    if (currentMode !== 'auto') return false;
    if (rtSessionUpgradeCount >= MAX_SESSION_UPGRADES) return false;
    var active = getActiveTier();
    var rank = { low: 0, medium: 1, high: 2 };
    if (rank[nextHint] <= rank[active]) return false;
    if (rank[nextHint] > rank[detectedTier]) return false;
    autoRuntimeHint = (nextHint === detectedTier) ? null : nextHint;
    rtSessionUpgradeCount++;
    try {
      if (typeof sessionStorage !== 'undefined') {
        if (autoRuntimeHint) sessionStorage.setItem(SESSION_AUTO_HINT_KEY, autoRuntimeHint);
        else sessionStorage.removeItem(SESSION_AUTO_HINT_KEY);
      }
    } catch (e) {}
    emitTierChange();
    return true;
  }

  /* Continuous active-workload runtime FPS monitor (only triggers in 'auto' mode) */
  var rtWindowSumMs = 0;
  var rtWindowCount = 0;
  var rtSlowWindows = 0;
  var rtSmoothWindows = 0;
  var rtSmoothMs = 0;
  var rtLastSwitchCooldownUntil = 0;

  function reportRuntimeFrame(deltaMs) {
    if (currentMode !== 'auto') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    var active = getActiveTier();
    if (!(deltaMs > 0 && deltaMs < 180)) return;

    var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (now < rtLastSwitchCooldownUntil) return;

    rtWindowSumMs += deltaMs;
    rtWindowCount++;

    if (rtWindowCount < 24) return;
    var windowSum = rtWindowSumMs;
    var avgMs = windowSum / rtWindowCount;
    rtWindowSumMs = 0;
    rtWindowCount = 0;

    var slowThresholdMs = active === 'high' ? 28.5 : (active === 'medium' ? 39.0 : Infinity);
    if (avgMs > slowThresholdMs && active !== 'low') {
      rtSmoothWindows = 0;
      rtSmoothMs = 0;
      rtSlowWindows++;
      if (rtSlowWindows >= 3) {
        rtSlowWindows = 0;
        rtLastSwitchCooldownUntil = now + 8000;
        applyAutoDowngrade(active === 'high' ? 'medium' : 'low');
      }
      return;
    }

    rtSlowWindows = 0;
    var tierRank = { low: 0, medium: 1, high: 2 };
    if (active !== 'high' && tierRank[active] < tierRank[detectedTier] && rtSessionUpgradeCount < MAX_SESSION_UPGRADES) {
      var smoothThresholdMs = active === 'low' ? 25.0 : 22.0;
      if (avgMs <= smoothThresholdMs) {
        rtSmoothWindows++;
        rtSmoothMs += windowSum;
        if (rtSmoothWindows >= 10 && rtSmoothMs >= 8500) {
          rtSmoothWindows = 0;
          rtSmoothMs = 0;
          rtLastSwitchCooldownUntil = now + 10000;
          applyAutoUpgrade(active === 'low' ? 'medium' : 'high');
        }
      } else {
        rtSmoothWindows = 0;
        rtSmoothMs = 0;
      }
    } else {
      rtSmoothWindows = 0;
      rtSmoothMs = 0;
    }
  }

  var watchdogSampled = false;
  function runLightweightFrameWatchdog() {
    if (watchdogSampled || currentMode !== 'auto' || getActiveTier() === 'low') return;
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
        if (delta > 32) slowFrames++;
      }
      frameCount++;
      if (frameCount < 28) {
        requestAnimationFrame(step);
        return;
      }
      if (slowFrames >= 11) {
        var active = getActiveTier();
        applyAutoDowngrade(active === 'high' ? 'medium' : 'low');
      }
    }

    setTimeout(function () {
      if (typeof document !== 'undefined' && !document.hidden) {
        lastTs = performance.now();
        requestAnimationFrame(step);
      }
    }, 1500);
  }

  function init() {
    detectedTier = detectHardwareTier({ skipGpuProbe: currentMode !== 'auto' });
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
    var gpu = cachedGpuRenderer ? cachedGpuRenderer.replace(/ANGLE\s*\([^,]*,\s*([^,)]+).*\)/i, '$1').trim() : '';
    return [mem, cores, dpr, gpu].filter(Boolean).join(' · ') || 'WebView';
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
    reportRuntimeFrame: reportRuntimeFrame,
    getHardwareSummary: getHardwareSummary,
    TIER_PROFILES: TIER_PROFILES
  };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
