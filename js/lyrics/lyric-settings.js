/* ==========================================================================
   YMS Lyric Settings Module
   - Single source of truth for all persisted lyric preferences
   - Preserves 100% of existing localStorage keys (zero duplicates, zero resets)
   - Strictly isolates YouTube overlay settings from main lyric tab settings
   - Provides clean validation, clamping, and subscriber notifications
   ========================================================================== */
(function (root) {
  'use strict';

  const STORAGE_KEYS = Object.freeze({
    fontSize: 'yms_lrc_fontsize',
    offset: 'yms_lrc_offset',
    animEnabled: 'yms_lyric_anim',
    animSpeed: 'yms_lrc_anim_speed',
    wordSync: 'yms_word_sync',
    translate: 'yms_trans_enabled',
    ytAlign: 'yms_yt_lrc_align',
    ytOffsetX: 'yms_yt_lrc_offset_x',
    ytOffsetY: 'yms_yt_lrc_offset_y',
    ytFontSize: 'yms_yt_lrc_fontsize'
  });

  const subscribers = new Set();

  function readStorage(key, fallback) {
    if (typeof root.safeGetStorage === 'function') {
      return root.safeGetStorage(key, fallback);
    }
    try {
      if (typeof root.localStorage !== 'undefined' && root.localStorage) {
        const val = root.localStorage.getItem(key);
        return val === null ? fallback : val;
      }
    } catch (e) {}
    return fallback;
  }

  function writeStorage(key, value) {
    if (typeof root.safeSetStorage === 'function') {
      root.safeSetStorage(key, value);
      return;
    }
    try {
      if (typeof root.localStorage !== 'undefined' && root.localStorage) {
        root.localStorage.setItem(key, String(value));
      }
    } catch (e) {}
  }

  function clampFontSize(val) {
    const n = Number(val);
    if (!isFinite(n)) return 20;
    return Math.min(32, Math.max(14, Math.round(n)));
  }

  function clampOffset(val) {
    const n = Number(val);
    if (!isFinite(n)) return 0;
    return Math.round(n * 10) / 10;
  }

  function clampAnimSpeed(val) {
    const n = parseFloat(val);
    if (!isFinite(n)) return 1.0;
    return Math.max(0.5, Math.min(2.0, Math.round(n * 20) / 20));
  }

  function normalizeYtAlign(val) {
    return (val === 'left' || val === 'right') ? val : 'center';
  }

  function clampYtOffset(val) {
    const n = Number(val);
    if (!isFinite(n)) return 0;
    return Math.max(-60, Math.min(60, Math.round(n / 2) * 2));
  }

  function clampYtFontSize(val) {
    const n = Number(val);
    if (!isFinite(n)) return 16;
    return Math.max(12, Math.min(24, Math.round(n)));
  }

  function notify(key, value, meta) {
    subscribers.forEach((fn) => {
      try { fn(key, value, meta || {}); } catch (e) {}
    });
  }

  function hydrateDefaults() {
    if (typeof root.isWordSyncEnabled !== 'boolean') {
      root.isWordSyncEnabled = readStorage(STORAGE_KEYS.wordSync, 'true') !== 'false';
    }
    if (typeof root.isLyricAnimEnabled !== 'boolean') {
      root.isLyricAnimEnabled = readStorage(STORAGE_KEYS.animEnabled, 'true') !== 'false';
    }
    if (typeof root.isTranslationEnabled !== 'boolean') {
      root.isTranslationEnabled = readStorage(STORAGE_KEYS.translate, 'true') !== 'false';
    }
    if (typeof root.currentFontSize !== 'number' || !isFinite(root.currentFontSize)) {
      root.currentFontSize = clampFontSize(readStorage(STORAGE_KEYS.fontSize, '20'));
    }
    if (typeof root.lrcOffset !== 'number' || !isFinite(root.lrcOffset)) {
      root.lrcOffset = clampOffset(readStorage(STORAGE_KEYS.offset, '0'));
    }
    if (typeof root.lyricAnimSpeed !== 'number' || !isFinite(root.lyricAnimSpeed)) {
      root.lyricAnimSpeed = clampAnimSpeed(readStorage(STORAGE_KEYS.animSpeed, '1'));
    }
    root.ytLyricsAlign = normalizeYtAlign(
      typeof root.ytLyricsAlign === 'string' ? root.ytLyricsAlign : readStorage(STORAGE_KEYS.ytAlign, 'center')
    );
    root.ytLyricsOffsetX = clampYtOffset(
      typeof root.ytLyricsOffsetX === 'number' ? root.ytLyricsOffsetX : readStorage(STORAGE_KEYS.ytOffsetX, '0')
    );
    root.ytLyricsOffsetY = clampYtOffset(
      typeof root.ytLyricsOffsetY === 'number' ? root.ytLyricsOffsetY : readStorage(STORAGE_KEYS.ytOffsetY, '0')
    );
    root.ytLyricsFontSize = clampYtFontSize(
      typeof root.ytLyricsFontSize === 'number' ? root.ytLyricsFontSize : readStorage(STORAGE_KEYS.ytFontSize, '16')
    );
  }

  const YMSLyricSettings = {
    KEYS: STORAGE_KEYS,

    hydrateDefaults,

    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },

    getFontSize() {
      return (typeof root.currentFontSize === 'number' && isFinite(root.currentFontSize))
        ? clampFontSize(root.currentFontSize)
        : 20;
    },

    setFontSize(nextVal, opts = {}) {
      const clamped = clampFontSize(nextVal);
      const prev = this.getFontSize();
      const changed = clamped !== prev;
      root.currentFontSize = clamped;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.fontSize, clamped);
      if (changed || opts.forceNotify) notify('fontSize', clamped, opts);
      return { value: clamped, changed };
    },

    getOffset() {
      return (typeof root.lrcOffset === 'number' && isFinite(root.lrcOffset))
        ? root.lrcOffset
        : 0;
    },

    setOffset(nextVal, opts = {}) {
      const clamped = clampOffset(nextVal);
      const prev = this.getOffset();
      const changed = clamped !== prev;
      root.lrcOffset = clamped;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.offset, clamped);
      if (changed || opts.forceNotify) notify('offset', clamped, opts);
      return { value: clamped, changed };
    },

    isSpotifyMode() {
      return root.isLyricAnimEnabled !== false;
    },

    setSpotifyMode(enabled, opts = {}) {
      const next = !!enabled;
      const changed = this.isSpotifyMode() !== next;
      root.isLyricAnimEnabled = next;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.animEnabled, next);
      if (changed || opts.forceNotify) notify('animEnabled', next, opts);
      return { value: next, changed };
    },

    getAnimSpeed() {
      const raw = (typeof root.lyricAnimSpeed === 'number' && isFinite(root.lyricAnimSpeed))
        ? root.lyricAnimSpeed
        : 1.0;
      return clampAnimSpeed(raw);
    },

    setAnimSpeed(val, opts = {}) {
      const clamped = clampAnimSpeed(val);
      const changed = root.lyricAnimSpeed !== clamped;
      root.lyricAnimSpeed = clamped;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.animSpeed, String(clamped));
      if (changed || opts.forceNotify) notify('animSpeed', clamped, opts);
      return { value: clamped, changed };
    },

    isWordSyncEnabled() {
      return !!root.isWordSyncEnabled;
    },

    setWordSyncEnabled(enabled, opts = {}) {
      const next = !!enabled;
      const changed = !!root.isWordSyncEnabled !== next;
      root.isWordSyncEnabled = next;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.wordSync, next);
      if (changed || opts.forceNotify) notify('wordSync', next, opts);
      return { value: next, changed };
    },

    isTranslateEnabled() {
      return !!root.isTranslationEnabled;
    },

    setTranslateEnabled(enabled, opts = {}) {
      const next = !!enabled;
      const changed = !!root.isTranslationEnabled !== next;
      root.isTranslationEnabled = next;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.translate, next);
      if (changed || opts.forceNotify) notify('translate', next, opts);
      return { value: next, changed };
    },

    getYouTubeStyle() {
      const align = normalizeYtAlign(root.ytLyricsAlign);
      const offsetX = clampYtOffset(root.ytLyricsOffsetX);
      const offsetY = clampYtOffset(root.ytLyricsOffsetY);
      const fontSize = clampYtFontSize(root.ytLyricsFontSize);
      root.ytLyricsAlign = align;
      root.ytLyricsOffsetX = offsetX;
      root.ytLyricsOffsetY = offsetY;
      root.ytLyricsFontSize = fontSize;
      return { align, offsetX, offsetY, fontSize };
    },

    setYouTubeAlign(align, opts = {}) {
      const next = normalizeYtAlign(align);
      const changed = root.ytLyricsAlign !== next;
      root.ytLyricsAlign = next;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.ytAlign, next);
      if (changed || opts.forceNotify) notify('ytAlign', next, opts);
      return { value: next, changed };
    },

    setYouTubeOffsetX(val, opts = {}) {
      const next = clampYtOffset(val);
      const changed = root.ytLyricsOffsetX !== next;
      root.ytLyricsOffsetX = next;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.ytOffsetX, String(next));
      if (changed || opts.forceNotify) notify('ytOffsetX', next, opts);
      return { value: next, changed };
    },

    setYouTubeOffsetY(val, opts = {}) {
      const next = clampYtOffset(val);
      const changed = root.ytLyricsOffsetY !== next;
      root.ytLyricsOffsetY = next;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.ytOffsetY, String(next));
      if (changed || opts.forceNotify) notify('ytOffsetY', next, opts);
      return { value: next, changed };
    },

    setYouTubeFontSize(val, opts = {}) {
      const next = clampYtFontSize(val);
      const changed = root.ytLyricsFontSize !== next;
      root.ytLyricsFontSize = next;
      if (!opts.skipPersist) writeStorage(STORAGE_KEYS.ytFontSize, String(next));
      if (changed || opts.forceNotify) notify('ytFontSize', next, opts);
      return { value: next, changed };
    },

    getPerfConfig() {
      const perf = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function')
        ? root.YMSPerf.getProfile()
        : null;
      if (!perf) {
        return {
          blurEnabled: true,
          blurWindow: 5,
          blurScale: 1.0,
          syncFps: 60,
          waveformFps: 60,
          windowRadius: 24,
          reducedMotion: false,
          batterySaver: false
        };
      }
      return {
        blurEnabled: perf.lyricsBlurEnabled !== false,
        blurWindow: typeof perf.lyricsBlurWindow === 'number' ? Math.min(5, Math.max(0, perf.lyricsBlurWindow)) : 5,
        blurScale: typeof perf.lyricsBlurScale === 'number' ? Math.max(0, Math.min(1, perf.lyricsBlurScale)) : 1.0,
        syncFps: Number(perf.lyricsSyncFps) || 60,
        waveformFps: Number(perf.waveformTargetFps) || 60,
        windowRadius: Math.max(10, Number(perf.lyricsDomWindowRadius) || 24),
        reducedMotion: !!perf.reducedMotion,
        batterySaver: !!perf.batterySaver
      };
    },

    getPlaybackToken() {
      return (typeof root.playbackToken === 'number' && isFinite(root.playbackToken)) ? root.playbackToken : 0;
    },

    getLyricsData() {
      return Array.isArray(root.lrcData) ? root.lrcData : [];
    },

    setLyricsData(data) {
      root.lrcData = Array.isArray(data) ? data : [];
      return root.lrcData;
    }
  };

  hydrateDefaults();
  root.YMSLyricSettings = YMSLyricSettings;
})(typeof window !== 'undefined' ? window : globalThis);
