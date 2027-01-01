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
      visualizerAllowComplex: true,
      visualizerIdleEnabled: true,
      visualizerFps: 30,
      visualizerDprCap: 1.5,
      visualizerLiquidSegments: 32,
      visualizerBarCount: 36,
      visualizerWavePoints: 44,
      backdropBlurCapPx: 32,
      uiBackdropFilter: 'full',
      lyricsBlurEnabled: true,
      lyricsBlurWindow: 3,
      lyricsBlurScale: 0.78,
      lyricsSyncFps: 45,
      lyricsDomWindowRadius: 14,
      waveformTargetFps: 18,
      waveformAudioDecode: false,
      hqCoverMaxDim: 512,
      coverThumbCacheMax: 56,
      lyricsCacheMax: 45,
      libraryChunkSize: 32,
      maxCoverWorkers: 1
    },
    medium: {
      tier: 'medium',
      visualizerEnabled: true,
      visualizerAllowComplex: true,
      visualizerIdleEnabled: true,
      visualizerFps: 45,
      visualizerDprCap: 1.75,
      visualizerLiquidSegments: 36,
      visualizerBarCount: 42,
      visualizerWavePoints: 52,
      backdropBlurCapPx: 56,
      uiBackdropFilter: 'full',
      lyricsBlurEnabled: true,
      lyricsBlurWindow: 5,
      lyricsBlurScale: 1.0,
      lyricsSyncFps: 50,
      lyricsDomWindowRadius: 16,
      waveformTargetFps: 26,
      waveformAudioDecode: false,
      hqCoverMaxDim: 768,
      coverThumbCacheMax: 90,
      lyricsCacheMax: 80,
      libraryChunkSize: 44,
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
      lyricsBlurWindow: 5,
      lyricsBlurScale: 1.0,
      lyricsSyncFps: 60,
      lyricsDomWindowRadius: 24,
      waveformTargetFps: 36,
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
      if (num < 600 || num === 610 || num === 612 || num === 615 || num === 616 || num === 618) return 'low';
      if (num < 660 || num === 702 || num === 710) return 'medium';
      if (num >= 720) return 'high';
      return 'medium';
    }

    var maliGMatch = r.match(/mali-g(\d+)/);
    if (maliGMatch) {
      var gNum = parseInt(maliGMatch[1], 10);
      if (gNum >= 100) {
        if (gNum <= 510) return 'low';
        if (gNum <= 615) return 'medium';
        return 'high';
      }
      if (gNum <= 57) return 'low';
      if (gNum <= 78) return 'medium';
      return 'high';
    }
    if (/mali-(t|4|mp)/i.test(r) || /powervr/i.test(r) || /videocore/i.test(r)) {
      return 'low';
    }
    if (/immortalis/i.test(r) || /xclipse\s*9[245]\d/i.test(r)) {
      return 'high';
    }
    if (/xclipse/i.test(r)) {
      return 'medium';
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
  var reducedMotionQuery = null;
  var isReducedMotionActive = false;
  var isSaveDataActive = false;
  var isLowBatteryActive = false;
  var envWatchersBound = false;

  function computeReducedMotionFlag() {
    try {
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        if (!reducedMotionQuery) {
          reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
        }
        return !!reducedMotionQuery.matches;
      }
    } catch (e) {}
    return false;
  }

  function computeSaveDataFlag() {
    try {
      var conn = (typeof navigator !== 'undefined' && navigator) ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
      return !!(conn && conn.saveData === true);
    } catch (e) {}
    return false;
  }

  function isBatterySaverActive() {
    return !!(isSaveDataActive || isLowBatteryActive);
  }

  function isReducedMotionEnabled() {
    return !!isReducedMotionActive;
  }

  function bindEnvironmentalPowerWatchers() {
    if (envWatchersBound) return;
    envWatchersBound = true;
    isReducedMotionActive = computeReducedMotionFlag();
    isSaveDataActive = computeSaveDataFlag();

    if (reducedMotionQuery) {
      var onMotionChange = function (ev) {
        var next = !!(ev ? ev.matches : computeReducedMotionFlag());
        if (next !== isReducedMotionActive) {
          isReducedMotionActive = next;
          emitTierChange();
        }
      };
      try {
        if (typeof reducedMotionQuery.addEventListener === 'function') {
          reducedMotionQuery.addEventListener('change', onMotionChange);
        } else if (typeof reducedMotionQuery.addListener === 'function') {
          reducedMotionQuery.addListener(onMotionChange);
        }
      } catch (e) {}
    }

    try {
      var conn = (typeof navigator !== 'undefined' && navigator) ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
      if (conn && typeof conn.addEventListener === 'function') {
        conn.addEventListener('change', function () {
          var next = computeSaveDataFlag();
          if (next !== isSaveDataActive) {
            isSaveDataActive = next;
            emitTierChange();
          }
        });
      }
    } catch (e) {}

    try {
      if (typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function') {
        Promise.resolve(navigator.getBattery()).then(function (bat) {
          if (!bat) return;
          var syncBattery = function () {
            var lvl = typeof bat.level === 'number' ? bat.level : 1;
            var charging = !!bat.charging;
            var nextLow = !charging && lvl <= 0.20;
            if (nextLow !== isLowBatteryActive) {
              isLowBatteryActive = nextLow;
              emitTierChange();
            }
          };
          syncBattery();
          if (typeof bat.addEventListener === 'function') {
            bat.addEventListener('levelchange', syncBattery);
            bat.addEventListener('chargingchange', syncBattery);
          }
        }).catch(function () {});
      }
    } catch (e) {}
  }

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
    var batterySaver = isBatterySaverActive();
    var reducedMotion = isReducedMotionActive;
    var isWv = isAndroidWebViewEnv();
    if (!isWv && !batterySaver && !reducedMotion) return base;

    var prof = Object.assign({}, base, {
      batterySaver: batterySaver,
      reducedMotion: reducedMotion
    });
    if (isWv) {
      prof.lyricsDomWindowRadius = Math.min(prof.lyricsDomWindowRadius, 18);
    }
    if (batterySaver) {
      prof.visualizerFps = Math.min(prof.visualizerFps, 30);
      prof.visualizerDprCap = Math.min(prof.visualizerDprCap, 1.5);
      prof.lyricsBlurEnabled = true;
      prof.lyricsBlurWindow = Math.min(prof.lyricsBlurWindow, 3);
      prof.lyricsBlurScale = Math.min(prof.lyricsBlurScale, 0.7);
      prof.lyricsSyncFps = Math.min(prof.lyricsSyncFps, 36);
      prof.waveformTargetFps = Math.min(prof.waveformTargetFps, 16);
      prof.backdropBlurCapPx = Math.min(prof.backdropBlurCapPx, 24);
      prof.hqCoverMaxDim = Math.min(prof.hqCoverMaxDim, 512);
    }
    if (reducedMotion) {
      prof.visualizerIdleEnabled = false;
    }
    return prof;
  }

  var lastAppliedBlurCapPx = null;
  var lastPerfDomSig = '';
  function applyDOMTierClasses() {
    if (typeof document === 'undefined' || !document.body) return;
    var prof = getProfile();
    var body = document.body;
    var isWv = isAndroidWebViewEnv();
    var targetTierClass = 'perf-tier-' + prof.tier;
    var forceUiBlur = !!(root.userPrefs && root.userPrefs.forceUiBlur) && !prof.batterySaver;
    var blurOffByUser = typeof root.blurIntensity === 'number' && root.blurIntensity === 0;
    var disableUiBlur = blurOffByUser || (!forceUiBlur && prof.uiBackdropFilter === 'none');
    var wantForceClass = forceUiBlur && !blurOffByUser;

    var domSig = [
      isWv ? 1 : 0,
      prof.tier,
      prof.batterySaver ? 1 : 0,
      prof.reducedMotion ? 1 : 0,
      disableUiBlur ? 1 : 0,
      wantForceClass ? 1 : 0,
      prof.backdropBlurCapPx,
      prof.lyricsBlurEnabled ? 1 : 0
    ].join(':');
    if (domSig === lastPerfDomSig && body.classList.contains(targetTierClass)) {
      return;
    }
    lastPerfDomSig = domSig;

    if (body.classList.contains('is-android-webview') !== isWv) {
      body.classList.toggle('is-android-webview', isWv);
    }
    var tiers = ['perf-tier-low', 'perf-tier-medium', 'perf-tier-high'];
    for (var i = 0; i < tiers.length; i++) {
      var cls = tiers[i];
      var want = (cls === targetTierClass);
      if (body.classList.contains(cls) !== want) {
        body.classList.toggle(cls, want);
      }
    }
    if (body.classList.contains('yms-battery-saver') !== !!prof.batterySaver) {
      body.classList.toggle('yms-battery-saver', !!prof.batterySaver);
    }
    if (body.classList.contains('yms-reduced-motion') !== !!prof.reducedMotion) {
      body.classList.toggle('yms-reduced-motion', !!prof.reducedMotion);
    }
    if (body.classList.contains('no-ui-blur') !== disableUiBlur) {
      body.classList.toggle('no-ui-blur', disableUiBlur);
    }
    if (body.classList.contains('force-ui-blur') !== wantForceClass) {
      body.classList.toggle('force-ui-blur', wantForceClass);
    }

    var docRoot = document.documentElement;
    if (docRoot && docRoot.style) {
      var capVal = prof.backdropBlurCapPx + 'px';
      var lrcBlurVal = prof.lyricsBlurEnabled ? '1' : '0';
      if (typeof root.setRootCssVarIfChanged === 'function') {
        root.setRootCssVarIfChanged(docRoot, '--perf-blur-cap', capVal);
        root.setRootCssVarIfChanged(docRoot, '--perf-lyrics-blur-max', lrcBlurVal);
      } else {
        docRoot.style.setProperty('--perf-blur-cap', capVal);
        docRoot.style.setProperty('--perf-lyrics-blur-max', lrcBlurVal);
      }
    }
    root.COVER_THUMB_CACHE_MAX = prof.coverThumbCacheMax;
    root.LYRICS_CACHE_MAX = prof.lyricsCacheMax;

    var prevCap = lastAppliedBlurCapPx;
    lastAppliedBlurCapPx = prof.backdropBlurCapPx;
    if (prevCap !== null && prevCap !== prof.backdropBlurCapPx && typeof root.setBlurIntensity === 'function' && typeof root.blurIntensity === 'number') {
      root.setBlurIntensity(root.blurIntensity, true);
    }
    if (typeof root.syncDynamicBgMotion === 'function') {
      root.syncDynamicBgMotion();
    }
    if (typeof root.refreshBackgroundSettingsUI === 'function') {
      root.refreshBackgroundSettingsUI();
    }
    if (root.YMSVinylRotation && typeof root.YMSVinylRotation.sync === 'function') {
      root.YMSVinylRotation.sync();
    }
  }

  function emitTierChange() {
    var prof = getProfile();
    applyDOMTierClasses();
    listeners.forEach(function (fn) {
      try { fn(prof, currentMode); } catch (e) {}
    });
    if (root.YMSBus && typeof root.YMSBus.emit === 'function') {
      root.YMSBus.emit('perf:change', {
        mode: currentMode,
        tier: prof.tier,
        batterySaver: !!prof.batterySaver,
        reducedMotion: !!prof.reducedMotion,
        profile: prof
      });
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
    var dt = Number(deltaMs);
    if (!isFinite(dt) || dt <= 0 || dt > 250) return;

    var now = (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
    if (now < rtLastSwitchCooldownUntil) return;

    rtWindowSumMs += dt;
    rtWindowCount++;
    if (rtWindowCount < 24) return;

    var avgMs = rtWindowSumMs / rtWindowCount;
    var windowTotalMs = rtWindowSumMs;
    rtWindowSumMs = 0;
    rtWindowCount = 0;

    var active = getActiveTier();
    if (avgMs >= 36.0) {
      rtSlowWindows++;
      rtSmoothWindows = 0;
      rtSmoothMs = 0;
      if (rtSlowWindows >= 2) {
        rtSlowWindows = 0;
        var downTarget = active === 'high' ? 'medium' : 'low';
        if (applyAutoDowngrade(downTarget)) {
          rtLastSwitchCooldownUntil = now + 10000;
        }
      }
    } else if (avgMs <= 19.5) {
      rtSlowWindows = 0;
      rtSmoothWindows++;
      rtSmoothMs += windowTotalMs;
      if (rtSmoothWindows >= 8 && rtSmoothMs >= 4500 && active !== detectedTier) {
        rtSmoothWindows = 0;
        rtSmoothMs = 0;
        var upTarget = active === 'low' ? 'medium' : 'high';
        if (applyAutoUpgrade(upTarget)) {
          rtLastSwitchCooldownUntil = now + 12000;
        }
      }
    } else {
      rtSlowWindows = Math.max(0, rtSlowWindows - 1);
      rtSmoothWindows = 0;
      rtSmoothMs = 0;
    }
  }

  var watchdogSampled = false;
  var watchdogTimerId = null;
  var watchdogRafId = null;
  function cancelWatchdog() {
    if (watchdogTimerId !== null) {
      clearTimeout(watchdogTimerId);
      watchdogTimerId = null;
    }
    if (watchdogRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(watchdogRafId);
      watchdogRafId = null;
    }
  }
  function runLightweightFrameWatchdog() {
    if (watchdogSampled) return;
    watchdogSampled = true;
    cancelWatchdog();
    if (currentMode !== 'auto') return;
    if (typeof requestAnimationFrame !== 'function') return;

    // Wait briefly for initial paint, then sample ~2.4s of frames to catch sustained cold-start jank.
    watchdogTimerId = setTimeout(function () {
      watchdogTimerId = null;
      if (currentMode !== 'auto' || (typeof document !== 'undefined' && document.hidden)) return;
      var lastTs = 0;
      var collected = 0;
      var MAX_SAMPLES = 72;
      var tick = function (ts) {
        watchdogRafId = null;
        if (currentMode !== 'auto' || (typeof document !== 'undefined' && document.hidden)) return;
        if (lastTs > 0) {
          var delta = ts - lastTs;
          reportRuntimeFrame(delta);
          collected++;
        }
        lastTs = ts;
        if (collected < MAX_SAMPLES) {
          watchdogRafId = requestAnimationFrame(tick);
        }
      };
      watchdogRafId = requestAnimationFrame(tick);
    }, 900);
  }

  function init() {
    bindEnvironmentalPowerWatchers();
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
    isBatterySaver: isBatterySaverActive,
    isReducedMotion: isReducedMotionEnabled,
    getHardwareSummary: getHardwareSummary,
    TIER_PROFILES: TIER_PROFILES
  };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
