/* ==========================================================================
   YMS Physics-Based Lyrics Engine (Virtual Transform Stack & 60FPS WebView)
   - Zero native scrolling (no scrollTop / scrollIntoView / container translate)
   - Per-line position:absolute + transform: translate3d(0, Y, 0)
   - Staggered wave propagation, asymmetric focus lead & critically damped tail
   - Dynamic Y-accumulation via ResizeObserver + metrics[] cache
   - Optional Word-by-Word real-timestamp karaoke synchronization
   ========================================================================== */
'use strict';

const LYRICS_MISS_CACHE_MAX = 60;
const LYRICS_MISS_TTL_MS = 10 * 60 * 1000;
const lyricsMissCache = new Map();
let inFlightTranslationGuard = null;
let peekGhostTimer = null;
let peekEnterAltToggle = false;

let cachedLrcCards = [];
let cachedActiveWordSpans = [];
let cachedActiveCharEntries = [];
let cachedActiveWordRanges = [];
let cachedHydratedLineCard = null;
const _lrcGraphemeSegmenter = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

if (typeof window.isWordSyncEnabled !== 'boolean') {
  const savedWordSync = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_word_sync', 'true') : 'true';
  window.isWordSyncEnabled = savedWordSync !== 'false';
}
if (window.wordSyncGranularity !== 'word' && window.wordSyncGranularity !== 'char') {
  const savedGran = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_word_sync_granularity', 'word') : 'word';
  window.wordSyncGranularity = savedGran === 'char' ? 'char' : 'word';
}

function getSafeLrcData() {
  return (typeof window !== 'undefined' && Array.isArray(window.lrcData)) ? window.lrcData : [];
}
function getSafeLrcOffset() {
  return (typeof window !== 'undefined' && typeof window.lrcOffset === 'number' && isFinite(window.lrcOffset)) ? window.lrcOffset : 0;
}
function getSafeFontSize() {
  return (typeof window !== 'undefined' && typeof window.currentFontSize === 'number' && isFinite(window.currentFontSize)) ? window.currentFontSize : 20;
}
function isSafeTransEnabled() {
  return (typeof window !== 'undefined') ? !!window.isTranslationEnabled : false;
}
function isSafeLyricAnimEnabled() {
  return (typeof window !== 'undefined') ? (window.isLyricAnimEnabled !== false) : true;
}
function getSafeLyricAnimSpeed() {
  const raw = (typeof window !== 'undefined' && typeof window.lyricAnimSpeed === 'number' && isFinite(window.lyricAnimSpeed))
    ? window.lyricAnimSpeed
    : 1.0;
  return Math.max(0.5, Math.min(2.0, Math.round(raw * 20) / 20));
}
function getSafePlaybackToken() {
  return (typeof window !== 'undefined' && typeof window.playbackToken === 'number') ? window.playbackToken : 0;
}

const lrcStack = {
  viewport: null,
  track: null,
  pill: null,
  vpHeight: 0,
  vpWidth: 320,
  lineGap: 14,
  metrics: [],
  lineTops: [],
  positions: [],
  animState: [],
  trackY: 0,
  trackVy: 0,
  targetTrackY: 0,
  trackSettled: true,
  lastDomTrackY: NaN,
  lastCssDurKey: '',
  lastAppliedUiSpeed: NaN,
  metricsDirty: true,
  needsInitialLayout: false,
  fontsReadyBound: false,
  isScrubbing: false,
  isUserScrolling: false,
  userInteracting: false,
  manualOffsetY: 0,
  startManualOffsetY: 0,
  startClientY: 0,
  activePointerId: null,
  scrubMoved: false,
  scrubRafId: null,
  animRafId: null,
  lastAnimFrameMs: 0,
  lastTransitionFrameNow: 0,
  isFastSeekMode: false,
  resumeTimer: null,
  resizeObserver: null,
  cardResizeObserver: null,
  cleanupBound: false,
  windowStart: 0,
  windowEnd: -1,
  isWindowed: false
};

let lastActiveLrcIdx = -1;
let lastRenderedWordIdx = -1;
let lastRenderedWordPct = -1;
let lastRenderedWavePos = -999;
let lyricsViewSyncDirty = false;
let playbackSyncRafId = null;
let lastPlaybackSyncTickTs = 0;

let cachedLyricsTabEl = null;
let cachedPlayerTabEl = null;
let cachedPeekTextEl = null;
let cachedPeekTrackEl = null;
let cachedPeekMarqueeEl = null;
let cachedPeekPrimaryEl = null;
let cachedPeekCloneEl = null;
let cachedPeekNextEl = null;
let cachedPeekGhostEl = null;
let peekMarqueeResizeBound = false;
let peekMarqueeResizeRaf = null;

let cachedYtLyricsWrapEl = null;
let cachedYtLrcCurEl = null;
let cachedYtLrcAltEl = null;
let ytLrcActiveSlotIdx = 0;
let lastYtLrcRenderState = { state: '', current: '\u0000', empty: null };

function getLyricsDomEl(cacheRef, id) {
  if (cacheRef && cacheRef.isConnected) return cacheRef;
  return document.getElementById(id);
}

function getLyricsPerfConfig() {
  const perf = (typeof window !== 'undefined' && window.YMSPerf && typeof window.YMSPerf.getProfile === 'function')
    ? window.YMSPerf.getProfile()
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
}

function parseTimeTag(minStr, secStr, hourStr = null) {
  const mins = parseInt(minStr, 10);
  const secs = parseFloat(String(secStr || '0').replace(':', '.'));
  const hrs = hourStr ? parseInt(hourStr, 10) : 0;
  if (!isFinite(mins) || !isFinite(secs) || !isFinite(hrs)) return NaN;
  const total = hrs * 3600 + mins * 60 + secs;
  return isFinite(total) && total >= 0 ? total : NaN;
}

function parseLyricsText(text) {
  const lyrics = [];
  if (!text || typeof text !== 'string') return lyrics;
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let fileOffsetSec = 0;
  const untimedCandidateLines = [];
  let sawAnyTimeTag = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const offsetMatch = line.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
    if (offsetMatch) {
      const ms = parseInt(offsetMatch[1], 10);
      if (isFinite(ms)) fileOffsetSec = ms / 1000;
      continue;
    }
    if (/^\[(ar|ti|al|au|by|length|re|ve|id|hash|sign|qq|total):/i.test(line)) continue;

    const leadMatch = line.match(/^((?:\[(?:\d{1,2}:)?\d{1,3}:\d{2}(?:[.:]\d{1,3})?\])+)(.*)$/);
    if (!leadMatch) {
      if (!/^\[[^\]]+\]$/.test(line)) untimedCandidateLines.push(line);
      continue;
    }

    const leadTagsBlock = leadMatch[1];
    const bodyRaw = leadMatch[2];
    const lineTimestamps = [];
    const leadRegex = /\[(?:(\d{1,2}):)?(\d{1,3}):(\d{2}(?:[.:]\d{1,3})?)\]/g;
    let m;
    while ((m = leadRegex.exec(leadTagsBlock)) !== null) {
      const tVal = parseTimeTag(m[2], m[3], m[1] || null);
      if (isFinite(tVal)) lineTimestamps.push(tVal);
    }
    if (!lineTimestamps.length) continue;
    sawAnyTimeTag = true;

    const wordTagRegex = /[<\[](?:(\d{1,2}):)?(\d{1,3}):(\d{2}(?:[.:]\d{1,3})?)[>\]]/g;
    const wordMatches = [...bodyRaw.matchAll(wordTagRegex)];
    let cleanText = '';
    let baseWords = null;

    if (wordMatches.length > 0) {
      baseWords = [];
      for (let i = 0; i < wordMatches.length; i++) {
        const wm = wordMatches[i];
        const wTime = parseTimeTag(wm[2], wm[3], wm[1] || null);
        const startPos = wm.index + wm[0].length;
        const endPos = (i + 1 < wordMatches.length) ? wordMatches[i + 1].index : bodyRaw.length;
        const seg = bodyRaw.slice(startPos, endPos);
        if (seg.length > 0 && isFinite(wTime)) baseWords.push({ time: wTime, text: seg });
      }
      if (wordMatches[0].index > 0) {
        const prefix = bodyRaw.slice(0, wordMatches[0].index);
        if (prefix.trim()) baseWords.unshift({ time: lineTimestamps[0], text: prefix });
      }
      if (baseWords.length > 0) {
        baseWords.sort((a, b) => a.time - b.time);
        let prevWTime = lineTimestamps[0];
        for (let wi = 0; wi < baseWords.length; wi++) {
          if (baseWords[wi].time < prevWTime) baseWords[wi].time = prevWTime;
          prevWTime = baseWords[wi].time;
        }
        cleanText = baseWords.map(w => w.text).join('').replace(/\s+/g, ' ').trim();
      } else {
        baseWords = null;
      }
    } else {
      cleanText = bodyRaw.replace(/[<\[](\d{1,2}:)?\d{1,3}:\d{2}(?:[.:]\d{1,3})?[>\]]/g, '').trim();
    }
    if (!cleanText) continue;

    const baseStart = lineTimestamps[0];
    for (const t of lineTimestamps) {
      const shiftedTime = Math.max(0, t - fileOffsetSec);
      const delta = t - baseStart;
      const shiftedWords = baseWords
        ? baseWords.map(w => ({ time: Math.max(0, w.time + delta - fileOffsetSec), text: w.text }))
        : null;
      lyrics.push({ time: shiftedTime, text: cleanText, words: shiftedWords });
    }
  }

  if (!sawAnyTimeTag && untimedCandidateLines.length > 0) {
    return untimedCandidateLines.map((txt, idx) => ({
      time: idx * 4,
      text: txt,
      words: null,
      isUntimed: true
    }));
  }

  lyrics.sort((a, b) => a.time - b.time);
  return lyrics;
}

function createTimedAbortSignal(parentCtrl, timeoutMs = 9000) {
  const reqCtrl = new AbortController();
  const parentSignal = parentCtrl ? parentCtrl.signal : null;
  const onParentAbort = () => reqCtrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) reqCtrl.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => reqCtrl.abort(), timeoutMs);
  return {
    signal: reqCtrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  };
}

function isSystemPipLocalPeekVisible() {
  if (typeof document === 'undefined' || !document.body) return false;
  return document.body.classList.contains('yms-in-pip') &&
    !document.body.classList.contains('source-youtube') &&
    !document.body.classList.contains('yms-pip-hide-lyrics');
}

function isHalfVinylPeekVisible() {
  if (typeof document === 'undefined' || !document.body) return false;
  if (document.body.classList.contains('yms-in-pip') || document.hidden) return false;
  cachedPlayerTabEl = getLyricsDomEl(cachedPlayerTabEl, 'tab-player');
  return !!(cachedPlayerTabEl && cachedPlayerTabEl.classList.contains('active') && cachedPlayerTabEl.classList.contains('layout-half-vinyl'));
}

let pipMarqueeWaapi = null;
let pipMarqueeLastSig = '';
let pipMarqueeRetryRaf = 0;
let pipMarqueeResizeObserver = null;
let pipMarqueeObservedTrack = null;

function detachPipMarqueeResizeObserver() {
  if (pipMarqueeResizeObserver) {
    try { pipMarqueeResizeObserver.disconnect(); } catch (e) {}
    pipMarqueeResizeObserver = null;
  }
  pipMarqueeObservedTrack = null;
}

function ensurePipMarqueeResizeObserver(trackEl) {
  if (!trackEl || typeof ResizeObserver !== 'function') return;
  if (pipMarqueeResizeObserver && pipMarqueeObservedTrack === trackEl) return;
  detachPipMarqueeResizeObserver();
  try {
    pipMarqueeResizeObserver = new ResizeObserver(() => {
      if (isSystemPipLocalPeekVisible()) {
        refreshPeekLyricMarquee(true);
      } else {
        detachPipMarqueeResizeObserver();
      }
    });
    pipMarqueeResizeObserver.observe(trackEl);
    pipMarqueeObservedTrack = trackEl;
  } catch (e) {}
}

function cancelPipMarqueeWaapi(marqueeEl) {
  if (pipMarqueeRetryRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pipMarqueeRetryRaf);
    pipMarqueeRetryRaf = 0;
  }
  if (pipMarqueeWaapi) {
    try { pipMarqueeWaapi.cancel(); } catch (e) {}
    pipMarqueeWaapi = null;
  }
  pipMarqueeLastSig = '';
  if (marqueeEl) {
    marqueeEl.classList.remove('is-pip-waapi');
    marqueeEl.style.transform = '';
  }
}

function resetPeekMarqueeAnimation(marqueeEl, cloneEl) {
  if (!marqueeEl) return;
  cancelPipMarqueeWaapi(marqueeEl);
  marqueeEl.classList.remove('is-marquee', 'has-marquee');
  marqueeEl.style.removeProperty('--peek-marquee-shift');
  marqueeEl.style.removeProperty('--peek-marquee-dur');
  if (cachedPeekTextEl) cachedPeekTextEl.classList.remove('is-overflowing');
  if (cloneEl && cloneEl.textContent !== '') cloneEl.textContent = '';
}

function refreshPeekLyricMarquee(forceRestart = false) {
  cachedPeekTrackEl = getLyricsDomEl(cachedPeekTrackEl, 'hv-lyric-peek-track') || document.querySelector('#hv-lyric-peek .hv-lyric-peek-track');
  cachedPeekTextEl = getLyricsDomEl(cachedPeekTextEl, 'hv-lyric-peek-text');
  cachedPeekMarqueeEl = getLyricsDomEl(cachedPeekMarqueeEl, 'hv-lyric-peek-marquee');
  cachedPeekPrimaryEl = getLyricsDomEl(cachedPeekPrimaryEl, 'hv-lyric-peek-primary');
  cachedPeekCloneEl = getLyricsDomEl(cachedPeekCloneEl, 'hv-lyric-peek-clone');

  const marqueeEl = cachedPeekMarqueeEl;
  const primaryEl = cachedPeekPrimaryEl;
  const cloneEl = cachedPeekCloneEl;
  const trackEl = cachedPeekTrackEl;
  if (!marqueeEl || !primaryEl || !trackEl) return false;

  const inSystemPip = isSystemPipLocalPeekVisible();
  if (!inSystemPip) {
    detachPipMarqueeResizeObserver();
  }
  if (!inSystemPip && !isHalfVinylPeekVisible()) {
    resetPeekMarqueeAnimation(marqueeEl, cloneEl);
    return false;
  }

  if (inSystemPip) {
    ensurePipMarqueeResizeObserver(trackEl);
  }

  const rawText = (cachedPeekTextEl && typeof cachedPeekTextEl.dataset?.rawText === 'string')
    ? cachedPeekTextEl.dataset.rawText
    : (primaryEl.textContent || '');
  if (!rawText) {
    resetPeekMarqueeAnimation(marqueeEl, cloneEl);
    return false;
  }

  if (primaryEl.textContent !== rawText) primaryEl.textContent = rawText;

  const perfCfg = getLyricsPerfConfig();
  if (perfCfg.reducedMotion || (!inSystemPip && document.hidden)) {
    resetPeekMarqueeAnimation(marqueeEl, cloneEl);
    return false;
  }

  const trackWidth = Math.floor(trackEl.getBoundingClientRect?.().width || trackEl.clientWidth || 0);
  if (trackWidth <= 0) {
    if (inSystemPip && !pipMarqueeRetryRaf && typeof requestAnimationFrame === 'function') {
      pipMarqueeRetryRaf = requestAnimationFrame(() => {
        pipMarqueeRetryRaf = 0;
        if (isSystemPipLocalPeekVisible()) refreshPeekLyricMarquee(true);
      });
    }
    return false;
  }

  const primaryWidth = Math.ceil(Math.max(
    primaryEl.getBoundingClientRect?.().width || 0,
    primaryEl.scrollWidth || 0,
    primaryEl.offsetWidth || 0
  ));
  const overflowPx = Math.ceil(primaryWidth - trackWidth);
  if (overflowPx <= 2) {
    resetPeekMarqueeAnimation(marqueeEl, cloneEl);
    return false;
  }

  if (inSystemPip) {
    const rawCueDur = Number(cachedPeekTextEl?.dataset?.cueDur || 0);
    const cueDur = isFinite(rawCueDur) && rawCueDur > 0 ? rawCueDur : 0;
    const sig = `${rawText}|${trackWidth}|${primaryWidth}|${cueDur.toFixed(1)}`;
    if (!forceRestart && pipMarqueeWaapi && pipMarqueeLastSig === sig) {
      return true;
    }

    cancelPipMarqueeWaapi(marqueeEl);
    if (cloneEl && cloneEl.textContent !== '') cloneEl.textContent = '';
    marqueeEl.classList.remove('is-marquee', 'has-marquee');
    if (cachedPeekTextEl) cachedPeekTextEl.classList.add('is-overflowing');

    const shiftPx = overflowPx + 10;
    // Constant reading speed proportional to real overflow width, paced softly to fit the cue
    let startHold = 0.9;
    let endHold = 0.75;
    let moveDur = shiftPx / 34;

    if (cueDur > 1.6) {
      startHold = Math.min(startHold, Math.max(0.4, cueDur * 0.16));
      endHold = Math.min(endHold, Math.max(0.35, cueDur * 0.14));
      const maxMoveWindow = Math.max(1.0, cueDur - startHold - endHold - 0.12);
      if (moveDur > maxMoveWindow) {
        moveDur = Math.max(shiftPx / 68, maxMoveWindow);
      }
    } else {
      moveDur = Math.max(1.3, Math.min(9.0, moveDur));
    }

    const totalDurSec = startHold + moveDur + endHold;
    const totalMs = Math.round(totalDurSec * 1000);
    const startOffset = Math.min(0.45, Math.max(0.08, startHold / totalDurSec));
    const endOffset = Math.max(startOffset + 0.1, Math.min(0.95, (startHold + moveDur) / totalDurSec));

    if (typeof marqueeEl.animate === 'function') {
      marqueeEl.classList.add('is-pip-waapi');
      pipMarqueeLastSig = sig;
      pipMarqueeWaapi = marqueeEl.animate(
        [
          { transform: 'translate3d(0, 0, 0)', offset: 0, easing: 'linear' },
          { transform: 'translate3d(0, 0, 0)', offset: startOffset, easing: 'cubic-bezier(0.32, 0, 0.24, 1)' },
          { transform: `translate3d(-${shiftPx}px, 0, 0)`, offset: endOffset, easing: 'linear' },
          { transform: `translate3d(-${shiftPx}px, 0, 0)`, offset: 1 }
        ],
        {
          duration: totalMs,
          easing: 'linear',
          iterations: Infinity
        }
      );
      return true;
    }
    return false;
  }

  const gapPx = 48;
  const shiftPx = Math.ceil(primaryWidth + gapPx);
  const durSec = Math.max(7.5, Math.min(28, (shiftPx / 26) / 0.66));
  const durStr = durSec.toFixed(2) + 's';
  const shiftStr = shiftPx + 'px';

  if (cloneEl && cloneEl.textContent !== rawText) {
    cloneEl.textContent = rawText;
  }
  marqueeEl.style.setProperty('--peek-marquee-shift', shiftStr);
  marqueeEl.style.setProperty('--peek-marquee-dur', durStr);
  if (cachedPeekTextEl) cachedPeekTextEl.classList.add('is-overflowing');
  if (!marqueeEl.classList.contains('is-marquee')) {
    marqueeEl.classList.add('is-marquee', 'has-marquee');
  }
  return true;
}

function setPeekLyricState(txt, nextTxt = '', cueDurationSec = 0) {
  cachedPeekTextEl = getLyricsDomEl(cachedPeekTextEl, 'hv-lyric-peek-text');
  cachedPeekMarqueeEl = getLyricsDomEl(cachedPeekMarqueeEl, 'hv-lyric-peek-marquee');
  cachedPeekPrimaryEl = getLyricsDomEl(cachedPeekPrimaryEl, 'hv-lyric-peek-primary');
  cachedPeekCloneEl = getLyricsDomEl(cachedPeekCloneEl, 'hv-lyric-peek-clone');
  cachedPeekNextEl = getLyricsDomEl(cachedPeekNextEl, 'hv-lyric-peek-next');
  cachedPeekGhostEl = getLyricsDomEl(cachedPeekGhostEl, 'hv-lyric-peek-ghost');

  const el = cachedPeekTextEl;
  const marqueeEl = cachedPeekMarqueeEl;
  const primaryEl = cachedPeekPrimaryEl;
  const cloneEl = cachedPeekCloneEl;
  const nextEl = cachedPeekNextEl;
  const ghostEl = cachedPeekGhostEl;
  const curStr = String(txt || '');
  const nxtStr = String(nextTxt || '');

  if (nextEl && nextEl.textContent !== nxtStr) {
    nextEl.textContent = nxtStr;
    nextEl.style.display = nxtStr ? '' : 'none';
  }
  if (!el) return;

  const prevStr = (el.dataset && typeof el.dataset.rawText === 'string')
    ? el.dataset.rawText
    : (primaryEl ? (primaryEl.textContent || '') : (el.textContent || ''));
  if (prevStr === curStr) return;

  if (el.dataset) {
    el.dataset.rawText = curStr;
    el.dataset.cueDur = (isFinite(cueDurationSec) && cueDurationSec > 0) ? String(cueDurationSec.toFixed(2)) : '';
  }
  resetPeekMarqueeAnimation(marqueeEl, cloneEl);
  if (primaryEl) {
    primaryEl.textContent = curStr;
  } else {
    el.textContent = curStr;
  }

  const inSystemPip = isSystemPipLocalPeekVisible();
  const isHalfVinylVisible = isHalfVinylPeekVisible();
  if (!inSystemPip && !isHalfVinylVisible) return;

  if (peekGhostTimer !== null) {
    clearTimeout(peekGhostTimer);
    peekGhostTimer = null;
  }

  const perfCfg = getLyricsPerfConfig();
  el.classList.remove('lyric-enter', 'lyric-enter-alt');
  if (nextEl) nextEl.classList.remove('lyric-enter', 'lyric-enter-alt');
  if (ghostEl) {
    ghostEl.classList.remove('lyric-leave', 'lyric-leave-alt');
    ghostEl.textContent = '';
  }

  if (!perfCfg.reducedMotion && (inSystemPip || !document.hidden)) {
    peekEnterAltToggle = !peekEnterAltToggle;
    const enterCls = peekEnterAltToggle ? 'lyric-enter' : 'lyric-enter-alt';
    const leaveCls = peekEnterAltToggle ? 'lyric-leave' : 'lyric-leave-alt';
    // Avoid overlapping dual-ghost layer inside Android PiP to prevent stuck/clipped lines
    const useDualGhost = !!(ghostEl && isHalfVinylVisible && !inSystemPip && prevStr && prevStr !== curStr);
    if (useDualGhost) {
      ghostEl.textContent = prevStr;
    }
    el.classList.add(enterCls);
    if (nextEl && nxtStr && !inSystemPip) nextEl.classList.add(enterCls);
    if (useDualGhost && ghostEl.textContent) {
      ghostEl.classList.add(leaveCls);
      peekGhostTimer = setTimeout(() => {
        peekGhostTimer = null;
        ghostEl.classList.remove('lyric-leave', 'lyric-leave-alt');
        ghostEl.textContent = '';
      }, 540);
    }
  }

  if (isHalfVinylVisible || inSystemPip) {
    refreshPeekLyricMarquee(true);
  }
}

function resolvePeekCueAtIndex(data, idx) {
  if (!Array.isArray(data) || !data.length) {
    return { text: '', nextText: '', duration: 0 };
  }
  if (idx < 0) {
    const firstTime = Number(data[0]?.time || 0);
    const secondTime = Number(data[1]?.time || 0);
    return {
      text: data[0]?.text || '',
      nextText: data[1]?.text || '',
      duration: (secondTime > firstTime) ? (secondTime - firstTime) : 0
    };
  }
  let nextText = '';
  let nextCueTime = 0;
  for (let k = idx + 1; k < data.length; k++) {
    const candidate = String(data[k]?.text || '').trim();
    if (candidate) {
      nextText = candidate;
      nextCueTime = Number(data[k]?.time || 0);
      break;
    }
  }
  const curCueTime = Number(data[idx]?.time || 0);
  return {
    text: data[idx]?.text || '',
    nextText,
    duration: (nextCueTime > curCueTime) ? (nextCueTime - curCueTime) : 0
  };
}

function setPeekLyricText(txt) {
  setPeekLyricState(txt, '');
}

function resolveYouTubePlayerLyricsState() {
  const loadState = typeof window !== 'undefined' && typeof window.ymsLyricsLoadState === 'string'
    ? window.ymsLyricsLoadState
    : 'idle';
  const data = getSafeLrcData();
  if (loadState === 'loading') {
    return { state: 'loading', current: 'Đang tải lời...', isEmpty: true };
  }
  if (!data.length) {
    return { state: 'empty', current: 'Chưa có lời', isEmpty: true };
  }

  const curTime = typeof getActivePlaybackCurrentTime === 'function' ? getActivePlaybackCurrentTime() : 0;
  const aIdx = findActiveLyricIndex(curTime + getSafeLrcOffset());
  let current = '';
  let isEmpty = false;

  if (aIdx < 0) {
    let hasNonEmpty = false;
    for (let k = 0; k < data.length; k++) {
      if (String(data[k]?.text || '').trim()) {
        hasNonEmpty = true;
        break;
      }
    }
    current = hasNonEmpty ? '♪' : '';
    isEmpty = true;
  } else {
    current = String(data[aIdx]?.text || '').trim();
    if (!current) {
      current = '♪';
      isEmpty = true;
    }
  }
  return { state: 'active', current, isEmpty };
}

function cancelYtLrcSlotAnim(el) {
  if (el && el._ymsAnim) {
    try { el._ymsAnim.cancel(); } catch (e) {}
    el._ymsAnim = null;
  }
}

function updateYouTubePlayerLyricsDOM(stateObj = null, opts = {}) {
  cachedYtLyricsWrapEl = getLyricsDomEl(cachedYtLyricsWrapEl, 'yt-player-lyrics');
  cachedYtLrcCurEl = getLyricsDomEl(cachedYtLrcCurEl, 'yt-lrc-current');
  cachedYtLrcAltEl = getLyricsDomEl(cachedYtLrcAltEl, 'yt-lrc-slot-alt');
  const wrapEl = cachedYtLyricsWrapEl;
  const slotA = cachedYtLrcCurEl;
  const slotB = cachedYtLrcAltEl;
  if (!wrapEl || !slotA) return;

  const isYtSource = typeof document !== 'undefined' && document.body && document.body.classList.contains('source-youtube');
  cachedPlayerTabEl = getLyricsDomEl(cachedPlayerTabEl, 'tab-player');
  const isHalfVinyl = !!(cachedPlayerTabEl && cachedPlayerTabEl.classList.contains('layout-half-vinyl')) || window.playerLayout === 'half-vinyl';
  const inSystemPip = !!(typeof document !== 'undefined' && document.body && document.body.classList.contains('yms-in-pip'));
  const onPlayer = !!(typeof document !== 'undefined' && document.body && document.body.classList.contains('on-player-tab'));

  const shouldEnable = isYtSource && !isHalfVinyl && !inSystemPip;
  const nextAriaHidden = shouldEnable ? 'false' : 'true';
  if (wrapEl.getAttribute('aria-hidden') !== nextAriaHidden) {
    wrapEl.setAttribute('aria-hidden', nextAriaHidden);
  }
  if (!shouldEnable) return;

  const resolved = stateObj || resolveYouTubePlayerLyricsState();
  const curTxt = String(resolved.current || '');
  const isEmpty = !!resolved.isEmpty;

  const curChanged = lastYtLrcRenderState.current !== curTxt;
  const emptyChanged = lastYtLrcRenderState.empty !== isEmpty;
  if (!curChanged && !emptyChanged) return;

  const prevTxt = lastYtLrcRenderState.current;
  const prevEmpty = !!lastYtLrcRenderState.empty;
  const hadVisiblePrev = prevTxt !== '\u0000' && prevTxt.trim().length > 0 && !prevEmpty;

  lastYtLrcRenderState.state = resolved.state || '';
  lastYtLrcRenderState.current = curTxt;
  lastYtLrcRenderState.empty = isEmpty;

  const hasDualSlots = !!slotB;
  const slots = hasDualSlots ? [slotA, slotB] : [slotA];
  const outEl = slots[ytLrcActiveSlotIdx % slots.length];
  const perfCfg = getLyricsPerfConfig();
  const allowAnimate = hasDualSlots
    && !opts.instant
    && !perfCfg.reducedMotion
    && onPlayer
    && !document.hidden
    && resolved.state === 'active'
    && !isEmpty
    && curChanged
    && hadVisiblePrev;

  if (!allowAnimate) {
    for (let i = 0; i < slots.length; i++) {
      const el = slots[i];
      cancelYtLrcSlotAnim(el);
      el.classList.remove('yt-lrc-enter', 'yt-lrc-exit');
    }
    const targetEl = outEl;
    const otherEl = hasDualSlots ? slots[(ytLrcActiveSlotIdx + 1) % 2] : null;
    if (otherEl) {
      otherEl.classList.remove('is-active-slot');
      otherEl.classList.add('is-idle-slot');
      otherEl.setAttribute('aria-hidden', 'true');
      otherEl.textContent = '';
    }
    targetEl.classList.toggle('is-empty-state', isEmpty);
    if (targetEl.textContent !== curTxt) targetEl.textContent = curTxt;
    targetEl.classList.remove('is-idle-slot');
    targetEl.classList.add('is-active-slot');
    targetEl.removeAttribute('aria-hidden');
    return;
  }

  // Ping-pong simultaneous dual-slot slide & crossfade (~400ms, zero blank gap)
  const nextSlotIdx = (ytLrcActiveSlotIdx + 1) % 2;
  const inEl = slots[nextSlotIdx];
  ytLrcActiveSlotIdx = nextSlotIdx;

  // Capture live visual state of outgoing line if a previous transition was mid-flight
  let outOpacity = 1;
  let outTransform = 'translate3d(0, 0, 0)';
  if (outEl._ymsAnim) {
    try {
      const cs = getComputedStyle(outEl);
      outOpacity = cs.opacity || '1';
      outTransform = (cs.transform && cs.transform !== 'none') ? cs.transform : 'translate3d(0, 0, 0)';
    } catch (e) {}
    cancelYtLrcSlotAnim(outEl);
  }
  cancelYtLrcSlotAnim(inEl);
  outEl.classList.remove('yt-lrc-enter', 'yt-lrc-exit', 'is-idle-slot');
  inEl.classList.remove('yt-lrc-enter', 'yt-lrc-exit', 'is-idle-slot');

  inEl.classList.toggle('is-empty-state', isEmpty);
  if (inEl.textContent !== curTxt) inEl.textContent = curTxt;
  inEl.classList.add('is-active-slot');
  inEl.removeAttribute('aria-hidden');
  outEl.classList.remove('is-active-slot');
  outEl.setAttribute('aria-hidden', 'true');

  if (typeof outEl.animate === 'function' && typeof inEl.animate === 'function') {
    const YT_SWAP_DUR = 400;
    const YT_SWAP_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

    const parsedOutOpacity = parseFloat(outOpacity);
    const safeOutOpacity = isFinite(parsedOutOpacity) ? parsedOutOpacity : 1;
    const exitAnim = outEl.animate(
      [
        { opacity: safeOutOpacity, transform: outTransform },
        { opacity: 0, transform: 'translate3d(0, -14px, 0)' }
      ],
      { duration: YT_SWAP_DUR, easing: YT_SWAP_EASE, fill: 'both' }
    );
    outEl._ymsAnim = exitAnim;
    exitAnim.onfinish = () => {
      if (outEl._ymsAnim === exitAnim) {
        outEl._ymsAnim = null;
        outEl.classList.add('is-idle-slot');
        outEl.textContent = '';
        try { exitAnim.cancel(); } catch (e) {}
      }
    };

    const enterAnim = inEl.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 14px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' }
      ],
      { duration: YT_SWAP_DUR, easing: YT_SWAP_EASE, fill: 'both' }
    );
    inEl._ymsAnim = enterAnim;
    enterAnim.onfinish = () => {
      if (inEl._ymsAnim === enterAnim) {
        inEl._ymsAnim = null;
        try { enterAnim.cancel(); } catch (e) {}
      }
    };
  } else {
    outEl.classList.add('yt-lrc-exit');
    inEl.classList.add('yt-lrc-enter');
  }
}

function refreshYouTubePlayerLyrics(instant = true) {
  updateYouTubePlayerLyricsDOM(null, { instant: !!instant });
}

let _lastYtLrcStyleSig = '';
function applyYouTubeLyricsStyleUI() {
  const rawAlign = typeof window.ytLyricsAlign === 'string' ? window.ytLyricsAlign : 'center';
  const align = (rawAlign === 'left' || rawAlign === 'right') ? rawAlign : 'center';
  const justify = align === 'left' ? 'flex-start' : (align === 'right' ? 'flex-end' : 'center');

  const rawOffset = Number(window.ytLyricsOffsetX);
  const offsetX = isFinite(rawOffset) ? Math.max(-60, Math.min(60, Math.round(rawOffset / 2) * 2)) : 0;

  const rawOffsetY = Number(window.ytLyricsOffsetY);
  const offsetY = isFinite(rawOffsetY) ? Math.max(-60, Math.min(60, Math.round(rawOffsetY / 2) * 2)) : 0;

  const rawFz = Number(window.ytLyricsFontSize);
  const fontSize = isFinite(rawFz) ? Math.max(12, Math.min(24, Math.round(rawFz))) : 16;

  window.ytLyricsAlign = align;
  window.ytLyricsOffsetX = offsetX;
  window.ytLyricsOffsetY = offsetY;
  window.ytLyricsFontSize = fontSize;

  const styleSig = `${align}|${offsetX}|${offsetY}|${fontSize}`;
  const docRoot = document.documentElement;
  if (docRoot && docRoot.style) {
    if (typeof setRootCssVarIfChanged === 'function') {
      setRootCssVarIfChanged(docRoot, '--yt-lrc-align', align);
      setRootCssVarIfChanged(docRoot, '--yt-lrc-justify', justify);
      setRootCssVarIfChanged(docRoot, '--yt-lrc-offset-x', offsetX + 'px');
      setRootCssVarIfChanged(docRoot, '--yt-lrc-offset-y', offsetY + 'px');
      setRootCssVarIfChanged(docRoot, '--yt-lrc-font-size', fontSize + 'px');
    } else if (_lastYtLrcStyleSig !== styleSig) {
      docRoot.style.setProperty('--yt-lrc-align', align);
      docRoot.style.setProperty('--yt-lrc-justify', justify);
      docRoot.style.setProperty('--yt-lrc-offset-x', offsetX + 'px');
      docRoot.style.setProperty('--yt-lrc-offset-y', offsetY + 'px');
      docRoot.style.setProperty('--yt-lrc-font-size', fontSize + 'px');
    }
  }

  if (typeof setSegmentedActive === 'function') {
    setSegmentedActive('seg-yt-lrc-align', align);
    setSegmentedActive('seg-yt-lrc-offset-presets', String(offsetX));
    setSegmentedActive('seg-yt-lrc-offset-y-presets', String(offsetY));
    setSegmentedActive('seg-yt-lrc-fontsize-presets', String(fontSize));
  }

  const offSlider = document.getElementById('yt-lrc-offset-x-slider');
  const offBadge = document.getElementById('yt-lrc-offset-x-badge');
  if (offSlider && parseInt(offSlider.value, 10) !== offsetX) offSlider.value = String(offsetX);
  const offLabel = (offsetX > 0 ? '+' : '') + offsetX + 'px';
  if (offBadge && offBadge.innerText !== offLabel) offBadge.innerText = offLabel;

  const offYSlider = document.getElementById('yt-lrc-offset-y-slider');
  const offYBadge = document.getElementById('yt-lrc-offset-y-badge');
  if (offYSlider && parseInt(offYSlider.value, 10) !== offsetY) offYSlider.value = String(offsetY);
  const offYLabel = (offsetY > 0 ? '+' : '') + offsetY + 'px';
  if (offYBadge && offYBadge.innerText !== offYLabel) offYBadge.innerText = offYLabel;

  const fzSlider = document.getElementById('yt-lrc-fontsize-slider');
  const fzBadge = document.getElementById('yt-lrc-fontsize-badge');
  if (fzSlider && parseInt(fzSlider.value, 10) !== fontSize) fzSlider.value = String(fontSize);
  const fzLabel = fontSize + 'px';
  if (fzBadge && fzBadge.innerText !== fzLabel) fzBadge.innerText = fzLabel;

  if (typeof syncYtLyricsCollapsibleUI === 'function') {
    syncYtLyricsCollapsibleUI();
  }
  if (_lastYtLrcStyleSig !== styleSig) {
    _lastYtLrcStyleSig = styleSig;
    if (typeof updateYouTubeDockGeometry === 'function') {
      updateYouTubeDockGeometry();
    }
  }
}

function setYouTubeLyricsAlign(align, skipPersist = false) {
  const nextAlign = (align === 'left' || align === 'right') ? align : 'center';
  const changed = window.ytLyricsAlign !== nextAlign;
  window.ytLyricsAlign = nextAlign;
  if (!skipPersist && typeof safeSetStorage === 'function') safeSetStorage('yms_yt_lrc_align', nextAlign);
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function setYouTubeLyricsOffsetX(val, skipPersist = false) {
  const parsed = Number(val);
  const clamped = isFinite(parsed) ? Math.max(-60, Math.min(60, Math.round(parsed / 2) * 2)) : 0;
  const changed = window.ytLyricsOffsetX !== clamped;
  window.ytLyricsOffsetX = clamped;
  if (!skipPersist && typeof safeSetStorage === 'function') safeSetStorage('yms_yt_lrc_offset_x', String(clamped));
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function setYouTubeLyricsOffsetY(val, skipPersist = false) {
  const parsed = Number(val);
  const clamped = isFinite(parsed) ? Math.max(-60, Math.min(60, Math.round(parsed / 2) * 2)) : 0;
  const changed = window.ytLyricsOffsetY !== clamped;
  window.ytLyricsOffsetY = clamped;
  if (!skipPersist && typeof safeSetStorage === 'function') safeSetStorage('yms_yt_lrc_offset_y', String(clamped));
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function setYouTubeLyricsFontSize(val, skipPersist = false) {
  const parsed = Number(val);
  const clamped = isFinite(parsed) ? Math.max(12, Math.min(24, Math.round(parsed))) : 16;
  const changed = window.ytLyricsFontSize !== clamped;
  window.ytLyricsFontSize = clamped;
  if (!skipPersist && typeof safeSetStorage === 'function') safeSetStorage('yms_yt_lrc_fontsize', String(clamped));
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

async function fetchLyrics(song, targetToken = getSafePlaybackToken()) {
  const activeToken = targetToken;
  if (activeToken !== getSafePlaybackToken() || !song) return;

  const songIdentityKey = getLyricsCacheKey(song);
  if (songIdentityKey && window.ymsLyricsTrackKey === songIdentityKey) {
    if ((window.ymsLyricsLoadState === 'loaded' || window.ymsLyricsLoadState === 'ready') && getSafeLrcData().length > 0) {
      window.ymsLyricsOwnerToken = activeToken;
      if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
      return;
    }
    if (window.ymsLyricsLoadState === 'empty') {
      window.ymsLyricsOwnerToken = activeToken;
      return;
    }
    if (window.ymsLyricsLoadState === 'loading' && window.activeLyricsAbortCtrl) {
      window.ymsLyricsOwnerToken = activeToken;
      return;
    }
  }

  if (typeof window !== 'undefined' && window.activeLyricsAbortCtrl) {
    try { window.activeLyricsAbortCtrl.abort(); } catch (e) {}
  }
  if (typeof window !== 'undefined' && window.activeTranslateAbortCtrl) {
    try { window.activeTranslateAbortCtrl.abort(); } catch (e) {}
    window.activeTranslateAbortCtrl = null;
  }
  inFlightTranslationGuard = null;

  resetLyricScrollController();

  if (song.lrcText) {
    const parsedSync = parseLyricsText(song.lrcText);
    if (Array.isArray(parsedSync) && parsedSync.length > 0) {
      window.ymsLyricsTrackKey = songIdentityKey;
      window.ymsLyricsOwnerToken = activeToken;
      window.lrcData = parsedSync;
      renderLyricsView(getSafeLrcData(), activeToken);
      return;
    }
  }

  const trackMain = document.getElementById('lyrics-track');
  if (trackMain) {
    trackMain.style.transform = 'translate3d(0, 0, 0)';
    trackMain.innerHTML = '<div class="lrc-line-card lyric-line active" style="top:38%;transform:translate3d(0,-50%,0);opacity:1;"><div class="lrc-line">Đang tải lời...</div></div>';
  }
  setPeekLyricState('Đang tải lời...', '');
  window.lrcData = [];
  window.ymsLyricsLoadState = 'loading';
  window.ymsLyricsTrackKey = songIdentityKey;
  window.ymsLyricsOwnerToken = activeToken;
  updateYouTubePlayerLyricsDOM({ state: 'loading', current: 'Đang tải lời...', next: '', isEmpty: true }, { instant: true });
  dehydrateActiveLineChars();
  cachedLrcCards = [];
  cachedActiveWordSpans = [];
  lastActiveLrcIdx = -1;
  lyricsViewSyncDirty = false;
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('loading');
  }

  const cacheKey = songIdentityKey;

  if (!song.lrcText && song.hasLrc && song.key) {
    const dbLrc = await getSongLrcFromDB(song.key);
    if (activeToken !== getSafePlaybackToken()) return;
    if (dbLrc) {
      window.lrcData = parseLyricsText(dbLrc);
      if (getSafeLrcData().length > 0) { renderLyricsView(getSafeLrcData(), activeToken); return; }
    }
  }

  if (!getSafeLrcData().length && song.lrcUri && typeof window.YMSNative !== 'undefined' && typeof window.YMSNative.getTrackLyrics === 'function') {
    try {
      const nativeLrcRes = await window.YMSNative.getTrackLyrics({ lrcUri: song.lrcUri, uri: song.uri });
      if (activeToken !== getSafePlaybackToken()) return;
      if (nativeLrcRes && nativeLrcRes.success && nativeLrcRes.lrcText) {
        window.lrcData = parseLyricsText(nativeLrcRes.lrcText);
        if (getSafeLrcData().length > 0) {
          song.hasLrc = true;
          if (cacheKey) saveCachedLyricsToDB(cacheKey, getSafeLrcData(), { title: song.title, artist: song.artist || '' });
          renderLyricsView(getSafeLrcData(), activeToken);
          return;
        }
      }
    } catch (e) {}
  }

  let cached = await getCachedLyricsFromDB(cacheKey);
  if (activeToken !== getSafePlaybackToken()) return;
  if (!cached && song.fileName && song.fileName !== cacheKey) {
    const legacyCached = await getCachedLyricsFromDB(song.fileName);
    if (activeToken !== getSafePlaybackToken()) return;
    if (legacyCached && Array.isArray(legacyCached.data) && legacyCached.data.length > 0) {
      if (!legacyCached.meta || !legacyCached.meta.title || legacyCached.meta.title === song.title) {
        cached = legacyCached;
      }
    }
  }
  if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
    window.lrcData = cached.data;
    renderLyricsView(getSafeLrcData(), activeToken);
    return;
  }

  const missTs = cacheKey ? lyricsMissCache.get(cacheKey) : null;
  const recentlyMissed = missTs && (Date.now() - missTs) < LYRICS_MISS_TTL_MS;

  if (navigator.onLine && !recentlyMissed && song.title) {
    const reqCtrl = new AbortController();
    window.activeLyricsAbortCtrl = reqCtrl;
    const timed = createTimedAbortSignal(reqCtrl, 9000);
    try {
      const rawArtist = String(song.artist || '');
      const cleanArtist = rawArtist.includes('chưa biết') ? '' : rawArtist;
      const query = encodeURIComponent(`${song.title || ''} ${cleanArtist}`.trim());
      const res = await fetch(`https://lrclib.net/api/search?q=${query}`, { signal: timed.signal });
      if (activeToken !== getSafePlaybackToken()) return;
      if (res && res.ok) {
        const data = await res.json();
        if (activeToken !== getSafePlaybackToken()) return;
        if (Array.isArray(data) && data.length > 0) {
          const track = data.find(d => d && d.syncedLyrics) || data[0];
          if (track && track.syncedLyrics) window.lrcData = parseLyricsText(track.syncedLyrics);
          else if (track && track.plainLyrics) {
            window.lrcData = track.plainLyrics.split('\n').filter(l => l.trim()).map((l, i) => ({
              time: i * 4,
              text: l.trim(),
              words: null,
              isUntimed: true
            }));
          }
          if (getSafeLrcData().length > 0 && cacheKey) {
            lyricsMissCache.delete(cacheKey);
            saveCachedLyricsToDB(cacheKey, getSafeLrcData(), { title: song.title, artist: song.artist || '' });
          }
        }
      }
      if (!getSafeLrcData().length && cacheKey && activeToken === getSafePlaybackToken()) {
        if (lyricsMissCache.size >= LYRICS_MISS_CACHE_MAX) {
          const firstKey = lyricsMissCache.keys().next().value;
          if (firstKey !== undefined) lyricsMissCache.delete(firstKey);
        }
        lyricsMissCache.set(cacheKey, Date.now());
      }
    } catch (e) {
    } finally {
      timed.cleanup();
      if (window.activeLyricsAbortCtrl === reqCtrl) window.activeLyricsAbortCtrl = null;
    }
  }
  if (activeToken !== getSafePlaybackToken()) return;
  renderLyricsView(getSafeLrcData(), activeToken);
}

/* ==========================================
   TRANSLATION ENGINE
   ========================================== */
function updateTranslationButtonsUI() {
  const btn = document.getElementById('btn-trans-lrc');
  const cb = document.getElementById('toggle-auto-trans');
  const enabled = isSafeTransEnabled();
  if (btn) btn.classList.toggle('active', enabled);
  if (cb) cb.checked = enabled;
}

function setAutoTranslate(enabled) {
  window.isTranslationEnabled = !!enabled;
  if (typeof safeSetStorage === 'function') safeSetStorage('yms_trans_enabled', isSafeTransEnabled());
  updateTranslationButtonsUI();
  if (isSafeTransEnabled()) {
    translateLyricsToVietnamese(getSafePlaybackToken());
  } else {
    cancelTranslatedReflow();
    if (typeof window !== 'undefined' && window.activeTranslateAbortCtrl) {
      try { window.activeTranslateAbortCtrl.abort(); } catch (e) {}
      window.activeTranslateAbortCtrl = null;
    }
    inFlightTranslationGuard = null;
    for (let i = 0; i < cachedLrcCards.length; i++) {
      const sub = cachedLrcCards[i] ? cachedLrcCards[i].querySelector('.lrc-sub-trans') : null;
      if (sub) sub.classList.remove('visible');
    }
    lrcStack.metricsDirty = true;
    lyricsViewSyncDirty = true;
    if (lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
      reflowVirtualStack(true);
    } else if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => reflowVirtualStack(true));
    }
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function toggleTranslation() {
  setAutoTranslate(!isSafeTransEnabled());
  if (typeof showToast === 'function') {
    showToast(isSafeTransEnabled() ? 'Bật dịch lời' : 'Tắt dịch lời');
  }
}

let translatedReflowRafId = 0;
let translatedReflowToken = null;

function cancelTranslatedReflow() {
  if (translatedReflowRafId) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(translatedReflowRafId);
    translatedReflowRafId = 0;
  }
  translatedReflowToken = null;
}

function scheduleTranslatedReflow(targetToken) {
  translatedReflowToken = targetToken;
  if (translatedReflowRafId) return;
  if (typeof requestAnimationFrame !== 'function') return;
  translatedReflowRafId = requestAnimationFrame(() => {
    translatedReflowRafId = 0;
    const tok = translatedReflowToken;
    translatedReflowToken = null;
    if (tok !== getSafePlaybackToken() || !isSafeTransEnabled() || !cachedLrcCards.length) return;
    lrcStack.metricsDirty = true;
    cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
    const onLyricsTab = !!(cachedLyricsTabEl && cachedLyricsTabEl.classList.contains('active'));
    if (!onLyricsTab || !lrcStack.viewport || lrcStack.viewport.clientHeight <= 0) {
      lyricsViewSyncDirty = true;
      return;
    }
    if (!measureLyricMetrics()) {
      lyricsViewSyncDirty = true;
      return;
    }
    if (lrcStack.userInteracting) {
      lrcStack.manualOffsetY = hardClampManualOffsetY(lrcStack.manualOffsetY, Math.max(0, lastActiveLrcIdx));
      renderScrubFrame();
    } else {
      applyVirtualStackLayout(lastActiveLrcIdx, { instant: false, prevIdx: lastActiveLrcIdx });
    }
  });
}

function applyTranslatedDom(idx, text, markGlobalDirty = true) {
  if (cachedLrcCards[idx]) {
    const sub = cachedLrcCards[idx].querySelector('.lrc-sub-trans');
    if (sub) {
      if (sub.textContent === text && sub.classList.contains('visible')) return false;
      if (sub.textContent !== text) sub.textContent = text;
      sub.classList.add('visible');
      const track = lrcStack.track;
      const isMounted = !!(track && cachedLrcCards[idx].parentNode === track);
      if (isMounted) {
        if (markGlobalDirty) lrcStack.metricsDirty = true;
        return true;
      }
      if (lrcStack.metrics[idx] && !lrcStack.metrics[idx].measured) {
        lrcStack.metrics[idx].height = estimateUnmountedCardHeight(idx, getSafeFontSize(), lrcStack.vpWidth || 320);
      }
    }
  }
  return false;
}

let lastFailedTransToastKey = '';

function hasAnyTranslatedLyric() {
  const data = getSafeLrcData();
  for (let i = 0; i < data.length; i++) {
    if (data[i] && typeof data[i].translatedText === 'string' && data[i].translatedText.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function parseGoogleTranslateResponseLines(data, expectedCount) {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
  const splitLines = data[0]
    .map(seg => (seg && seg[0]) ? seg[0] : '')
    .join('')
    .replace(/\r\n/g, '\n')
    .split('\n');
  if (!splitLines.length) return null;
  const out = new Array(expectedCount);
  let any = false;
  for (let i = 0; i < expectedCount; i++) {
    const val = (i < splitLines.length && splitLines[i]) ? splitLines[i].trim() : '';
    if (val) any = true;
    out[i] = val;
  }
  return any ? out : null;
}

async function translateBatchViaWebFallback(cleanLines, transCtrl) {
  const joined = cleanLines.join('\n');
  if (!joined.trim()) return null;

  // 1. Google Translate POST (avoids URL length issues)
  const timedPost = createTimedAbortSignal(transCtrl, 8500);
  try {
    const postUrl = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t';
    const res = await fetch(postUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: 'q=' + encodeURIComponent(joined),
      signal: timedPost.signal
    });
    if (res && res.ok) {
      const parsed = parseGoogleTranslateResponseLines(await res.json(), cleanLines.length);
      if (parsed) return parsed;
    }
  } catch (e) {
    if (transCtrl && transCtrl.signal && transCtrl.signal.aborted) return null;
  } finally {
    timedPost.cleanup();
  }

  // 2. Google Translate GET fallback
  if (joined.length <= 1400) {
    const timedGet = createTimedAbortSignal(transCtrl, 7500);
    try {
      const getUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t&q=${encodeURIComponent(joined)}`;
      const res = await fetch(getUrl, { signal: timedGet.signal });
      if (res && res.ok) {
        const parsed = parseGoogleTranslateResponseLines(await res.json(), cleanLines.length);
        if (parsed) return parsed;
      }
    } catch (e) {
      if (transCtrl && transCtrl.signal && transCtrl.signal.aborted) return null;
    } finally {
      timedGet.cleanup();
    }
  }

  // 3. MyMemory per-line fallback
  const out = new Array(cleanLines.length).fill('');
  let any = false;
  for (let i = 0; i < cleanLines.length; i++) {
    if (transCtrl && transCtrl.signal && transCtrl.signal.aborted) return null;
    const text = cleanLines[i];
    if (!text) continue;
    const timedMm = createTimedAbortSignal(transCtrl, 6000);
    try {
      const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|vi`;
      const res = await fetch(mmUrl, { signal: timedMm.signal });
      if (res && res.ok) {
        const json = await res.json();
        const txt = String(json?.responseData?.translatedText || '').trim();
        if (txt && !/MYMEMORY WARNING/i.test(txt)) {
          out[i] = txt;
          any = true;
        }
      }
    } catch (e) {
      if (transCtrl && transCtrl.signal && transCtrl.signal.aborted) return null;
    } finally {
      timedMm.cleanup();
    }
  }
  return any ? out : null;
}

async function translateLyricsToVietnamese(targetToken = getSafePlaybackToken()) {
  const activeToken = targetToken;
  const dataList = getSafeLrcData();
  if (!dataList.length || !isSafeTransEnabled() || activeToken !== getSafePlaybackToken()) return;
  const ytActive = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube')
    ? (typeof YouTubeEngine !== 'undefined' ? YouTubeEngine.getCurrentTrack() : null)
    : null;
  const safeCurIdx = typeof window.curIndex === 'number' ? window.curIndex : -1;
  const safeAllSongs = Array.isArray(window.allSongs) ? window.allSongs : [];
  const activeLocal = (!ytActive && safeCurIdx !== -1 && safeAllSongs[safeCurIdx]) ? safeAllSongs[safeCurIdx] : null;
  const songKey = ytActive ? `yt_${ytActive.videoId}` : (activeLocal ? getLyricsCacheKey(activeLocal) : '');
  const guardKey = `${activeToken}:${songKey}`;
  if (inFlightTranslationGuard === guardKey) return;
  inFlightTranslationGuard = guardKey;

  if (typeof window !== 'undefined' && window.activeTranslateAbortCtrl) {
    try { window.activeTranslateAbortCtrl.abort(); } catch (e) {}
  }
  const transCtrl = new AbortController();
  window.activeTranslateAbortCtrl = transCtrl;

  const hasNativeTranslate = !!(
    typeof window !== 'undefined' &&
    window.YMSNative &&
    typeof window.YMSNative.translateLyrics === 'function' &&
    (typeof window.YMSNative.isNativeAndroid !== 'function' || window.YMSNative.isNativeAndroid())
  );

  const batchSize = 12;
  let updatedAny = false;
  let showedCachedSub = false;
  let attemptedNetwork = false;

  try {
    for (let start = 0; start < dataList.length; start += batchSize) {
      if (!isSafeTransEnabled() || activeToken !== getSafePlaybackToken()) return;
      const batch = dataList.slice(start, start + batchSize);
      const uncachedIndices = [];
      const textsToTranslate = [];
      let batchMountedChanged = false;

      batch.forEach((item, offset) => {
        const idx = start + offset;
        if (item.translatedText) {
          if (applyTranslatedDom(idx, item.translatedText, false)) batchMountedChanged = true;
          showedCachedSub = true;
        } else if (item.text) {
          const cleanText = String(item.text).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
          if (cleanText) {
            uncachedIndices.push(idx);
            textsToTranslate.push(cleanText);
          }
        }
      });

      if (batchMountedChanged) {
        scheduleTranslatedReflow(activeToken);
      }

      if (textsToTranslate.length > 0 && (hasNativeTranslate || navigator.onLine !== false)) {
        attemptedNetwork = true;
        let translatedLines = null;

        if (hasNativeTranslate) {
          try {
            const nativeRes = await window.YMSNative.translateLyrics({
              lines: textsToTranslate,
              sourceLang: 'auto',
              targetLang: 'vi'
            });
            if (!isSafeTransEnabled() || activeToken !== getSafePlaybackToken()) return;
            if (nativeRes && nativeRes.success && Array.isArray(nativeRes.translations) && nativeRes.translations.length > 0) {
              translatedLines = nativeRes.translations;
            }
          } catch (e) {}
        }

        if (!translatedLines && isSafeTransEnabled() && activeToken === getSafePlaybackToken()) {
          translatedLines = await translateBatchViaWebFallback(textsToTranslate, transCtrl);
          if (!isSafeTransEnabled() || activeToken !== getSafePlaybackToken()) return;
        }

        if (Array.isArray(translatedLines) && translatedLines.length > 0) {
          let fetchedMountedChanged = false;
          uncachedIndices.forEach((realIdx, k) => {
            const transLine = (translatedLines[k] || '').trim();
            if (transLine && dataList[realIdx]) {
              dataList[realIdx].translatedText = transLine;
              if (applyTranslatedDom(realIdx, transLine, false)) fetchedMountedChanged = true;
              updatedAny = true;
            }
          });
          if (fetchedMountedChanged) {
            scheduleTranslatedReflow(activeToken);
          }
        }
      }
    }
    if (updatedAny && songKey && activeToken === getSafePlaybackToken()) {
      lastFailedTransToastKey = '';
      saveCachedLyricsToDB(songKey, dataList, activeLocal ? { title: activeLocal.title, artist: activeLocal.artist } : null);
    }
    if ((updatedAny || showedCachedSub) && activeToken === getSafePlaybackToken()) {
      scheduleTranslatedReflow(activeToken);
    } else if (attemptedNetwork && !updatedAny && !showedCachedSub && isSafeTransEnabled() && activeToken === getSafePlaybackToken()) {
      const failKey = `${activeToken}:${songKey}`;
      if (lastFailedTransToastKey !== failKey) {
        lastFailedTransToastKey = failKey;
        if (typeof showToast === 'function') {
          showToast('Lỗi tải lời dịch');
        }
      }
      lrcStack.metricsDirty = true;
    }
  } finally {
    if (inFlightTranslationGuard === guardKey) inFlightTranslationGuard = null;
    if (window.activeTranslateAbortCtrl === transCtrl) window.activeTranslateAbortCtrl = null;
  }
}

/* ==========================================
   RENDER & OPTIONAL WORD-BY-WORD SYNC
   ========================================== */
function resolveLineWordsForKaraoke(lineObj, nextLineObj) {
  if (!lineObj) return null;
  if (Array.isArray(lineObj.words) && lineObj.words.length > 0) {
    return lineObj.words;
  }
  const text = String(lineObj.text || '');
  if (!text.trim() || isInstrumentalLyricText(text)) return null;

  const startTime = Math.max(0, Number(lineObj.time) || 0);
  const rawNextTime = (nextLineObj && Number.isFinite(Number(nextLineObj.time))) ? Number(nextLineObj.time) : NaN;
  const cacheKey = Number.isFinite(rawNextTime) ? `${startTime}:${rawNextTime}` : `${startTime}:auto`;
  if (lineObj._synthWords && lineObj._synthWordsKey === cacheKey) {
    return lineObj._synthWords;
  }

  const tokens = text.match(/\S+\s*/g);
  if (!tokens || tokens.length === 0) return null;

  const estNaturalDur = Math.max(1.8, Math.min(7.5, tokens.length * 0.42 + text.length * 0.035));
  const rawDur = Number.isFinite(rawNextTime) ? Math.max(0.55, rawNextTime - startTime) : estNaturalDur;
  // Finish sweep slightly before next line arrives so the full line glows cleanly before scrolling
  const sweepDur = Math.max(0.45, Math.min(estNaturalDur * 1.15, rawDur - Math.min(0.22, rawDur * 0.14)));

  const weights = new Array(tokens.length);
  let totalWeight = 0;
  for (let i = 0; i < tokens.length; i++) {
    const core = tokens[i].trim();
    const alphaLen = core.replace(/[.,!?;:…'"()[\]{}\-—–]/g, '').length;
    let w = Math.max(1.15, alphaLen);
    if (/[.!?…]$/.test(core)) w += 1.5;
    else if (/[,;:—–-]$/.test(core)) w += 0.8;
    weights[i] = w;
    totalWeight += w;
  }

  let acc = 0;
  const synthesized = tokens.map((tok, i) => {
    const t = startTime + (acc / Math.max(1, totalWeight)) * sweepDur;
    acc += weights[i];
    return { text: tok, time: t, _synthEnd: startTime + (acc / Math.max(1, totalWeight)) * sweepDur };
  });

  lineObj._synthWords = synthesized;
  lineObj._synthWordsKey = cacheKey;
  return synthesized;
}

function buildWordKaraokeHtml(words) {
  return words.map((w, wi) => {
    const raw = w.text;
    const match = raw.match(/^(\s*)(.*?)(\s*)$/);
    const leadSpace = match ? match[1] : '';
    const core = match ? match[2] : raw;
    const trailSpace = match ? match[3] : '';
    const cleanLen = core.replace(/[.,!?;:…'"()[\]{}\-—–]/g, '').length;
    const cls = cleanLen >= 5 ? 'lrc-word is-long-word' : 'lrc-word';
    const spanHtml = core ? `<span class="${cls}" data-w-idx="${wi}">${escapeHtml(core)}</span>` : '';
    return `${leadSpace}${spanHtml}${trailSpace}`;
  }).join('');
}

function isInstrumentalLyricText(txt) {
  const t = (txt || '').trim();
  return !t || /^[♪♫•·\.\-~\s]+$/.test(t);
}

function updateWordSyncButtonsUI() {
  const enabled = !!window.isWordSyncEnabled;
  const gran = window.wordSyncGranularity === 'char' ? 'char' : 'word';
  const cb = document.getElementById('toggle-word-sync');
  if (cb) cb.checked = enabled;
  const chip = document.getElementById('btn-word-sync-chip');
  if (chip) {
    chip.classList.toggle('active', enabled);
    chip.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    chip.dataset.wsMode = gran;
  }
  const label = document.getElementById('lrc-word-sync-label');
  const nextTxt = enabled ? 'Word' : 'Line';
  if (label && label.innerText !== nextTxt) label.innerText = nextTxt;
  const menu = document.getElementById('word-sync-mode-popover');
  if (menu) {
    const opts = menu.querySelectorAll('[data-ws-mode]');
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const isSel = opt.dataset.wsMode === gran;
      opt.classList.toggle('is-selected', isSel);
      opt.setAttribute('aria-checked', isSel ? 'true' : 'false');
    }
  }
}

function toggleWordByWordSync(enabled) {
  window.isWordSyncEnabled = !!enabled;
  if (typeof safeSetStorage === 'function') {
    safeSetStorage('yms_word_sync', window.isWordSyncEnabled);
  }
  updateWordSyncButtonsUI();
  const data = getSafeLrcData();
  if (data.length > 0) {
    renderLyricsView(data, getSafePlaybackToken());
  }
  if (typeof showToast === 'function') {
    const granLabel = window.wordSyncGranularity === 'char' ? 'từng chữ cái' : 'từng từ';
    showToast(window.isWordSyncEnabled ? `Word: ${granLabel}` : 'Chế độ Line');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function setWordSyncGranularity(mode) {
  const nextMode = mode === 'char' ? 'char' : 'word';
  const prevMode = window.wordSyncGranularity === 'char' ? 'char' : 'word';
  const wasWordEnabled = !!window.isWordSyncEnabled;

  window.wordSyncGranularity = nextMode;
  if (typeof safeSetStorage === 'function') {
    safeSetStorage('yms_word_sync_granularity', nextMode);
  }

  // If user chose a Word style while in Line mode, automatically switch to Word mode and apply it right away
  if (!wasWordEnabled) {
    window.isWordSyncEnabled = true;
    if (typeof safeSetStorage === 'function') {
      safeSetStorage('yms_word_sync', true);
    }
    updateWordSyncButtonsUI();
    const data = getSafeLrcData();
    if (data.length > 0) {
      renderLyricsView(data, getSafePlaybackToken());
    }
  } else {
    updateWordSyncButtonsUI();
    if (prevMode !== nextMode) {
      cacheWordSpansForLine(lastActiveLrcIdx);
      syncLyricsRealTime(true);
    }
  }

  if (typeof showToast === 'function') {
    showToast(nextMode === 'char' ? 'Word: Từng chữ cái' : 'Word: Từng từ');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function renderLyricsView(data, activeToken = getSafePlaybackToken()) {
  if (activeToken !== getSafePlaybackToken()) return;
  window.ymsLyricsOwnerToken = activeToken;
  window.ymsLyricsLoadState = (Array.isArray(data) && data.length > 0) ? 'loaded' : 'empty';
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged(window.ymsLyricsLoadState);
  }
  const trackMain = document.getElementById('lyrics-track');
  if (!trackMain) return;

  dehydrateActiveLineChars();
  initLyricScrollController();
  resetLyricScrollController();
  trackMain.innerHTML = '';
  trackMain.style.transform = 'translate3d(0, 0, 0)';
  cachedLrcCards = [];
  cachedActiveWordSpans = [];
  lrcStack.metrics = [];
  lrcStack.lineTops = [];
  lrcStack.positions = [];
  lrcStack.animState = [];
  lrcStack.metricsDirty = true;
  lrcStack.needsInitialLayout = false;
  lastActiveLrcIdx = -1;
  lastRenderedWordIdx = -1;
  lastRenderedWordPct = -1;
  lastRenderedWavePos = -999;
  lyricsViewSyncDirty = false;

  if (!data || !data.length) {
    const msg = navigator.onLine ? 'Không có lời' : 'Ngoại tuyến — chưa có lời';
    trackMain.innerHTML = `<div class="lrc-line-card lyric-line active" style="top:38%;transform:translate3d(0,-50%,0);opacity:1;"><div class="lrc-line">${msg}</div></div>`;
    setPeekLyricState(msg, '');
    updateYouTubePlayerLyricsDOM({ state: 'empty', current: 'Chưa có lời', next: '', isEmpty: true }, { instant: true });
    return;
  }

  if (document.body.classList.contains('yms-in-pip') && !document.body.classList.contains('source-youtube')) {
    const initialIdx = findActiveLyricIndex(getActivePlaybackCurrentTime() + getSafeLrcOffset());
    const initialCue = resolvePeekCueAtIndex(data, initialIdx);
    setPeekLyricState(initialCue.text, initialCue.nextText, initialCue.duration);
  } else {
    setPeekLyricState(data[0].text, data[1]?.text || '');
  }
  refreshYouTubePlayerLyrics(true);

  const allowWordMode = !!window.isWordSyncEnabled;
  updateWordSyncButtonsUI();
  const perf = getLyricsPerfConfig();
  const useWindowing = data.length > (perf.windowRadius * 2 + 8);
  const initialEnd = useWindowing ? Math.min(data.length - 1, perf.windowRadius * 2) : (data.length - 1);
  cachedLrcCards = new Array(data.length);
  lrcStack.allowWordMode = allowWordMode;
  const vFrag = document.createDocumentFragment();
  for (let i = 0; i <= initialEnd; i++) {
    const card = ensureLyricCard(i);
    if (card) vFrag.appendChild(card);
  }
  trackMain.appendChild(vFrag);
  lrcStack.isWindowed = useWindowing;
  lrcStack.windowStart = 0;
  lrcStack.windowEnd = initialEnd;
  lrcStack.metricsDirty = true;
  lrcStack.needsInitialLayout = true;

  if (lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
    syncLyricsRealTime(true);
    if (isSafeTransEnabled()) translateLyricsToVietnamese(activeToken);
  } else {
    syncLyricsRealTime(true);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (activeToken !== getSafePlaybackToken()) return;
        if (isSafeTransEnabled()) translateLyricsToVietnamese(activeToken);
      });
    }
  }
}

/* ============================================================
   UNIFIED LYRICS ENGINE: 38% ANCHOR, SPRING PHYSICS & DOF BLUR
   ============================================================ */
const LYRIC_SPRING_STIFFNESS = 260;
const LYRIC_SPRING_DAMPING = 30;
const LYRIC_SPRING_MASS = 1;
const LYRIC_SPRING_OMEGA0_SQ = LYRIC_SPRING_STIFFNESS / LYRIC_SPRING_MASS;
const LYRIC_SPRING_GAMMA = LYRIC_SPRING_DAMPING / (2 * LYRIC_SPRING_MASS);
const LYRIC_SPRING_OMEGA_D = Math.sqrt(Math.max(1e-6, LYRIC_SPRING_OMEGA0_SQ - LYRIC_SPRING_GAMMA * LYRIC_SPRING_GAMMA));

function computeLineGap() {
  const fz = getSafeFontSize();
  const baseGap = Math.round(Math.max(12, Math.min(22, fz * 0.72)));
  if (!isSafeTransEnabled() || !hasAnyTranslatedLyric()) return baseGap;
  return baseGap + Math.round(Math.max(6, Math.min(12, fz * 0.38)));
}

function estimateUnmountedCardHeight(idx, fz, vpWidth) {
  const item = getSafeLrcData()[idx];
  const txtLen = item && item.text ? item.text.length : 18;
  const isSpotifyMode = isSafeLyricAnimEnabled();
  const usableW = Math.max(190, ((vpWidth || 320) - (isSpotifyMode ? 36 : 32)) * (isSpotifyMode ? 0.93 : 0.94));
  const avgCharPx = fz * 0.56;
  const charsPerLine = Math.max(10, Math.floor(usableW / avgCharPx));
  const wrappedLines = Math.max(1, Math.min(5, Math.ceil(txtLen / charsPerLine)));
  const lh = isSpotifyMode ? 1.36 : 1.44;
  const mainH = Math.round(wrappedLines * fz * lh + 20);
  const transText = (item && item.translatedText && isSafeTransEnabled()) ? String(item.translatedText).trim() : '';
  if (!transText) return mainH;
  const transFz = fz * 0.68;
  const transCharsPerLine = Math.max(12, Math.floor(usableW / (transFz * 0.56)));
  const transWrappedLines = Math.max(1, Math.min(4, Math.ceil(transText.length / transCharsPerLine)));
  return mainH + Math.round(transWrappedLines * transFz * 1.38 + 6);
}

function ensureLyricCard(i) {
  if (cachedLrcCards[i]) return cachedLrcCards[i];
  const allData = getSafeLrcData();
  const item = allData[i];
  if (!item) return null;
  const card = document.createElement('div');
  card.dataset.lrcIdx = String(i);
  const allowWordMode = !!lrcStack.allowWordMode;
  const lineWords = allowWordMode ? resolveLineWordsForKaraoke(item, allData[i + 1]) : null;
  const hasWords = !!(lineWords && lineWords.length > 0);
  card.className = hasWords ? 'lrc-line-card lyric-line has-word-sync' : 'lrc-line-card lyric-line';
  const isInterlude = !hasWords && isInstrumentalLyricText(item.text);
  const lineHtml = hasWords
    ? buildWordKaraokeHtml(lineWords)
    : (isInterlude
        ? `<span class="lrc-interlude-dots" aria-label="Nhạc dạo"><span></span><span></span><span></span></span>`
        : escapeHtml(item.text));

  card.innerHTML = `<div class="lrc-line">${lineHtml}</div><div class="lrc-sub-trans ${item.translatedText && isSafeTransEnabled() ? 'visible' : ''}">${escapeHtml(item.translatedText || '')}</div>`;
  cachedLrcCards[i] = card;
  return card;
}

function collectLyricLineVisualRows(lineEl, cardRect, safeScaleX, safeScaleY) {
  const rawRects = [];
  const wordEls = lineEl.querySelectorAll('.lrc-word');
  if (wordEls && wordEls.length > 0) {
    for (let i = 0; i < wordEls.length; i++) {
      const r = wordEls[i].getBoundingClientRect();
      if (r && r.width > 1 && r.height > 1) rawRects.push(r);
    }
  } else {
    try {
      const range = document.createRange();
      range.selectNodeContents(lineEl);
      const list = range.getClientRects();
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (r && r.width > 1 && r.height > 1) rawRects.push(r);
      }
    } catch (e) {}
  }

  if (!rawRects.length) return [];

  const rows = [];
  for (let i = 0; i < rawRects.length; i++) {
    const r = rawRects[i];
    const left = (r.left - cardRect.left) / safeScaleX;
    const right = (r.right - cardRect.left) / safeScaleX;
    const top = (r.top - cardRect.top) / safeScaleY;
    const bottom = (r.bottom - cardRect.top) / safeScaleY;
    const height = bottom - top;
    const midY = (top + bottom) * 0.5;

    let merged = false;
    for (let j = 0; j < rows.length; j++) {
      const row = rows[j];
      const tol = Math.max(row.height, height) * 0.48;
      if (Math.abs(midY - row.midY) <= tol) {
        if (left < row.left) row.left = left;
        if (right > row.right) row.right = right;
        if (top < row.top) row.top = top;
        if (bottom > row.bottom) row.bottom = bottom;
        row.height = row.bottom - row.top;
        row.midY = (row.top + row.bottom) * 0.5;
        merged = true;
        break;
      }
    }
    if (!merged) {
      rows.push({ left, right, top, bottom, height, midY });
    }
  }
  return rows;
}

function syncLineGlowBounds(card, force = false) {
  if (!card || !card.isConnected) return;
  const lineEl = card.querySelector('.lrc-line');
  if (!lineEl) return;

  const isSpotify = !!(card.closest && card.closest('.spotify-lyric-mode'));
  const isWordSyncLine = !!(window.isWordSyncEnabled && card.classList.contains('has-word-sync'));
  const vpW = lrcStack.vpWidth || 0;
  const fz = typeof getSafeFontSize === 'function' ? getSafeFontSize() : 20;
  const sig = `v5|${vpW}|${fz}|${isSpotify ? 1 : 0}|${isWordSyncLine ? 1 : 0}`;
  if (!force && card.dataset && card.dataset.glowSig === sig) return;

  const cardRect = card.getBoundingClientRect();
  const cardOffW = card.offsetWidth || cardRect.width || 0;
  const cardOffH = card.offsetHeight || cardRect.height || 0;
  if (cardOffW <= 0 || cardOffH <= 0) return;

  const scaleX = cardRect.width > 0 ? (cardRect.width / cardOffW) : 1;
  const scaleY = cardRect.height > 0 ? (cardRect.height / cardOffH) : 1;
  const safeScaleX = scaleX > 0.2 ? scaleX : 1;
  const safeScaleY = scaleY > 0.2 ? scaleY : 1;

  const vp = lrcStack.viewport || document.getElementById('lyrics-view');
  let vpLeftLocal = -Infinity;
  let vpRightLocal = Infinity;
  if (vp) {
    const vpRect = vp.getBoundingClientRect();
    if (vpRect && vpRect.width > 0) {
      vpLeftLocal = (vpRect.left - cardRect.left) / safeScaleX + 2;
      vpRightLocal = (vpRect.right - cardRect.left) / safeScaleX - 2;
    }
  }

  const rows = collectLyricLineVisualRows(lineEl, cardRect, safeScaleX, safeScaleY);
  if (!rows.length) return;

  let glowHost = card.querySelector(':scope > .lrc-line-glows');
  if (!glowHost) {
    glowHost = document.createElement('div');
    glowHost.className = 'lrc-line-glows';
    glowHost.setAttribute('aria-hidden', 'true');
    card.insertBefore(glowHost, card.firstChild);
  }

  while (glowHost.children.length > rows.length) {
    glowHost.removeChild(glowHost.lastChild);
  }
  while (glowHost.children.length < rows.length) {
    const seg = document.createElement('span');
    seg.className = 'lrc-row-glow';
    glowHost.appendChild(seg);
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowW = Math.max(12, row.right - row.left);
    const rowH = Math.max(16, row.bottom - row.top);
    const padX = isWordSyncLine
      ? Math.max(26, Math.min(54, Math.round(rowH * 1.15)))
      : Math.max(36, Math.min(68, Math.round(rowH * 1.42)));
    const glowL = Math.round(Math.max(vpLeftLocal, row.left - padX));
    const glowR = Math.round(Math.min(vpRightLocal, row.right + padX));
    const glowW = Math.max(16, glowR - glowL);
    const glowH = isWordSyncLine
      ? Math.max(36, Math.round(rowH * 1.24))
      : Math.max(46, Math.round(rowH * 1.56));
    // Anchor the soft glow center slightly beneath the glyphs' middle baseline
    const glowT = Math.round(row.top + rowH * 0.64 - glowH * 0.5);

    // Keep radial center locked to real text center and force radius to hit 0% before the nearest viewport edge
    const centerX = (row.left + row.right) * 0.5;
    const rawCenterPct = ((centerX - glowL) / glowW) * 100;
    const centerPct = Math.max(12, Math.min(88, rawCenterPct));
    const maxRad = Math.min(centerPct - 2, (100 - centerPct) - 2);
    const radXPct = Math.max(16, Math.min(48, maxRad));

    const seg = glowHost.children[i];
    seg.style.left = `${glowL}px`;
    seg.style.top = `${glowT}px`;
    seg.style.width = `${glowW}px`;
    seg.style.height = `${glowH}px`;
    seg.style.setProperty('--g-cx', `${centerPct.toFixed(1)}%`);
    seg.style.setProperty('--g-rx', `${radXPct.toFixed(1)}%`);
  }

  if (card.dataset) card.dataset.glowSig = sig;
}

function measureLyricMetrics() {
  const vp = lrcStack.viewport || document.getElementById('lyrics-view');
  const track = lrcStack.track || document.getElementById('lyrics-track');
  if (!vp) return false;
  const vpH = vp.clientHeight;
  const vpW = vp.clientWidth || 320;
  const len = cachedLrcCards.length;
  if (vpH <= 0 || len === 0) return false;

  lrcStack.vpHeight = vpH;
  lrcStack.vpWidth = vpW;
  lrcStack.lineGap = computeLineGap();
  const fz = getSafeFontSize();

  const nextMetrics = new Array(len);
  let activeCard = null;
  for (let i = 0; i < len; i++) {
    const card = cachedLrcCards[i];
    if (card && track && card.parentNode === track) {
      const h = card.offsetHeight;
      nextMetrics[i] = { height: h > 0 ? h : 44, measured: true };
      if (card.classList.contains('active')) activeCard = card;
    } else {
      nextMetrics[i] = { height: estimateUnmountedCardHeight(i, fz, vpW), measured: false };
    }
  }

  lrcStack.metrics = nextMetrics;
  lrcStack.metricsDirty = false;
  computeLineTops();
  if (activeCard) syncLineGlowBounds(activeCard, true);
  return true;
}

function computeLineTops() {
  const len = cachedLrcCards.length;
  if (!len || lrcStack.metrics.length !== len) return false;
  const gap = lrcStack.lineGap;
  const metrics = lrcStack.metrics;
  const tops = lrcStack.lineTops.length === len ? lrcStack.lineTops : new Array(len);

  tops[0] = 0;
  for (let i = 1; i < len; i++) {
    tops[i] = tops[i - 1] + metrics[i - 1].height + gap;
  }

  lrcStack.lineTops = tops;
  lrcStack.positions = tops;
  return true;
}

function computeTargetTrackY(anchorIdx) {
  const len = cachedLrcCards.length;
  if (!len || lrcStack.vpHeight <= 0 || lrcStack.lineTops.length !== len || lrcStack.metrics.length !== len) return 0;
  const safeIdx = Math.max(0, Math.min(len - 1, anchorIdx));
  const anchorY = lrcStack.vpHeight * 0.38;
  const activeLineTop = lrcStack.lineTops[safeIdx];
  const activeLineHeight = lrcStack.metrics[safeIdx].height;
  return anchorY - (activeLineTop + activeLineHeight * 0.5);
}

function getFocusVisualProfile(absDist) {
  switch (absDist) {
    case 0: return { opacity: 1.0, blur: 0, scale: 1.06 };
    case 1: return { opacity: 0.62, blur: 0, scale: 1.00 };
    case 2: return { opacity: 0.38, blur: 2.0, scale: 0.98 };
    case 3: return { opacity: 0.18, blur: 4.2, scale: 0.96 };
    default: return { opacity: 0.06, blur: 6.0, scale: 0.95 };
  }
}

function getNormalFocusVisualProfile(absDist) {
  switch (absDist) {
    case 0: return { opacity: 1.0, blur: 0, scale: 1.0 };
    case 1: return { opacity: 0.56, blur: 0, scale: 1.0 };
    case 2: return { opacity: 0.34, blur: 1.2, scale: 1.0 };
    case 3: return { opacity: 0.22, blur: 2.0, scale: 1.0 };
    case 4: return { opacity: 0.15, blur: 2.5, scale: 1.0 };
    case 5: return { opacity: 0.11, blur: 2.9, scale: 1.0 };
    case 6: return { opacity: 0.08, blur: 3.2, scale: 1.0 };
    default: return { opacity: 0.06, blur: 3.4, scale: 1.0 };
  }
}

/* Exact analytical sampler for cubic-bezier(0.16, 1, 0.3, 1) without forced DOM reads */
function sampleFluidEaseOut(progress) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let lo = 0;
  let hi = 1;
  let u = progress;
  for (let iter = 0; iter < 8; iter++) {
    const inv = 1 - u;
    const x = 3 * inv * inv * u * 0.16 + 3 * inv * u * u * 0.30 + u * u * u;
    if (Math.abs(x - progress) < 0.001) break;
    if (x < progress) lo = u;
    else hi = u;
    u = (lo + hi) * 0.5;
  }
  const invU = 1 - u;
  return 1 - invU * invU * invU;
}

/* Exact analytical damped harmonic oscillator (stiffness 260, damping 30, mass 1) */
function stepLyricSpring(x, v, target, dt) {
  if (dt <= 0) return { x, v };
  const e0 = x - target;
  const decay = Math.exp(-LYRIC_SPRING_GAMMA * dt);
  const cosTerm = Math.cos(LYRIC_SPRING_OMEGA_D * dt);
  const sinTerm = Math.sin(LYRIC_SPRING_OMEGA_D * dt);
  const nextE = decay * (e0 * cosTerm + ((v + LYRIC_SPRING_GAMMA * e0) / LYRIC_SPRING_OMEGA_D) * sinTerm);
  const nextV = decay * (v * cosTerm - ((LYRIC_SPRING_GAMMA * v + LYRIC_SPRING_OMEGA0_SQ * e0) / LYRIC_SPRING_OMEGA_D) * sinTerm);
  return {
    x: target + nextE,
    v: nextV
  };
}

function applyTrackTransformToDOM() {
  const track = lrcStack.track;
  if (!track) return;
  const yQ = isSafeLyricAnimEnabled() ? (Math.round(lrcStack.trackY * 50) / 50) : 0;
  if (lrcStack.lastDomTrackY !== yQ) {
    track.style.transform = yQ === 0 ? 'translate3d(0, 0, 0)' : `translate3d(0, ${yQ.toFixed(2)}px, 0)`;
    lrcStack.lastDomTrackY = yQ;
  }
}

function applyCardTopToDOM(card, st, topVal) {
  if (!card || !st) return;
  const topQ = Math.round(topVal * 10) / 10;
  if (st.lastDomTop !== topQ) {
    card.style.top = topQ === 0 ? '0px' : `${topQ.toFixed(1)}px`;
    st.lastDomTop = topQ;
  }
}

function isAndroidWebViewLyricsEnv() {
  if (typeof document !== 'undefined' && document.body && document.body.classList.contains('is-android-webview')) {
    return true;
  }
  return typeof navigator !== 'undefined' && /; wv\)|Android.*Version\/[0-9.]+/i.test(navigator.userAgent || '');
}

function applyCardVisualStateToDOM(card, st, idx) {
  if (!card || !st) return;
  const isNormal = st.layoutMode === 'normal';
  const h = lrcStack.metrics[idx] ? lrcStack.metrics[idx].height : 44;
  const screenY = isNormal
    ? (typeof st.y === 'number' ? st.y : 0)
    : ((lrcStack.lineTops[idx] || 0) + lrcStack.trackY);
  const inViewport = (screenY + h >= -180) && (screenY <= lrcStack.vpHeight + 180);
  st.inViewport = inViewport;

  const vis = inViewport ? 'visible' : 'hidden';
  if (st.lastDomVis !== vis) {
    card.style.visibility = vis;
    st.lastDomVis = vis;
  }

  if (!inViewport) {
    if (st.lastDomBlur !== 0) {
      card.style.filter = 'none';
      st.lastDomBlur = 0;
    }
    return;
  }

  if (isNormal) {
    const yQ = Math.round(screenY * 50) / 50;
    if (st.lastDomY !== yQ || st.lastDomScale !== 1) {
      card.style.transform = `translate3d(0, ${yQ.toFixed(2)}px, 0)`;
      st.lastDomY = yQ;
      st.lastDomScale = 1;
    }
  } else {
    const scaleQ = Math.round(st.scale * 2000) / 2000;
    if (st.lastDomScale !== scaleQ || !Number.isNaN(st.lastDomY)) {
      card.style.transform = `translate3d(0, 0, 0) scale(${scaleQ.toFixed(4)})`;
      st.lastDomScale = scaleQ;
      st.lastDomY = NaN;
    }
  }

  const opQ = Math.round(st.op * 500) / 500;
  if (st.lastDomOp !== opQ) {
    card.style.opacity = String(opQ);
    st.lastDomOp = opQ;
  }

  const rawBlur = (st.blurEnabled && st.blur > 0.03) ? st.blur : 0;
  let blurQ = Number.isNaN(st.lastDomBlur) ? 0 : st.lastDomBlur;
  if (!st.blurEnabled) {
    blurQ = 0;
  } else if (st.settled && (isNormal || lrcStack.trackSettled)) {
    blurQ = st.targetBlur > 0.03 ? Math.round(st.targetBlur * 20) / 20 : 0;
  } else if (rawBlur === 0) {
    blurQ = 0;
  } else {
    const stepThreshold = isAndroidWebViewLyricsEnv() ? 0.12 : 0.08;
    if (Number.isNaN(st.lastDomBlur) || Math.abs(rawBlur - st.lastDomBlur) >= stepThreshold) {
      blurQ = Math.round(rawBlur * 20) / 20;
    }
  }
  if (st.lastDomBlur !== blurQ) {
    card.style.filter = blurQ > 0 ? `blur(${blurQ.toFixed(2)}px)` : 'none';
    st.lastDomBlur = blurQ;
  }
}

function cancelLyricsPhysicsLoop() {
  if (lrcStack.animRafId !== null) {
    cancelAnimationFrame(lrcStack.animRafId);
    lrcStack.animRafId = null;
  }
  lrcStack.lastAnimFrameMs = 0;
  lrcStack.lastTransitionFrameNow = 0;
}

function startLyricsPhysicsLoop(anchorNowMs = 0) {
  if (lrcStack.animRafId !== null || lrcStack.userInteracting) return;
  lrcStack.lastAnimFrameMs = (typeof anchorNowMs === 'number' && isFinite(anchorNowMs) && anchorNowMs > 0)
    ? anchorNowMs
    : (typeof performance !== 'undefined' ? performance.now() : Date.now());
  lrcStack.animRafId = requestAnimationFrame(stepLyricsPhysicsFrame);
}

function stepLyricsPhysicsFrame(rafNow) {
  lrcStack.animRafId = null;
  if (lrcStack.userInteracting || !lrcStack.viewport || !cachedLrcCards.length) {
    lrcStack.lastAnimFrameMs = 0;
    lrcStack.lastTransitionFrameNow = 0;
    return;
  }
  cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
  if ((typeof document !== 'undefined' && document.hidden) || (cachedLyricsTabEl && !cachedLyricsTabEl.classList.contains('active'))) {
    lyricsViewSyncDirty = true;
    lrcStack.lastAnimFrameMs = 0;
    lrcStack.lastTransitionFrameNow = 0;
    return;
  }

  const nowMs = (typeof rafNow === 'number' && isFinite(rafNow) && rafNow > 0)
    ? rafNow
    : (typeof performance !== 'undefined' ? performance.now() : Date.now());
  if (lrcStack.lastTransitionFrameNow > 0 && Math.abs(nowMs - lrcStack.lastTransitionFrameNow) < 1) {
    lrcStack.lastTransitionFrameNow = 0;
    lrcStack.lastAnimFrameMs = nowMs;
    lrcStack.animRafId = requestAnimationFrame(stepLyricsPhysicsFrame);
    return;
  }
  lrcStack.lastTransitionFrameNow = 0;

  let rawDt = lrcStack.lastAnimFrameMs > 0 ? (nowMs - lrcStack.lastAnimFrameMs) / 1000 : (1 / 60);
  lrcStack.lastAnimFrameMs = nowMs;
  if (!(rawDt > 0)) rawDt = 1 / 60;
  const frameDt = Math.min(0.064, rawDt);

  const animSpeed = getSafeLyricAnimSpeed();
  const effectiveSpeed = lrcStack.isFastSeekMode ? Math.max(0.85, animSpeed) : animSpeed;
  const isSpotifyMode = isSafeLyricAnimEnabled();
  const springDt = frameDt * effectiveSpeed;
  const fadeRate = 9.5 * effectiveSpeed;
  const fadeFactor = 1 - Math.exp(-fadeRate * frameDt);
  const dtMs = frameDt * 1000 * effectiveSpeed;

  let anyActive = false;
  const wasTrackSettled = lrcStack.trackSettled;

  if (isSpotifyMode) {
    const trackDy = lrcStack.targetTrackY - lrcStack.trackY;
    if (Math.abs(trackDy) < 0.06 && Math.abs(lrcStack.trackVy) < 0.4) {
      if (!lrcStack.trackSettled) {
        lrcStack.trackY = lrcStack.targetTrackY;
        lrcStack.trackVy = 0;
        lrcStack.trackSettled = true;
      }
    } else {
      const nextTrack = stepLyricSpring(lrcStack.trackY, lrcStack.trackVy, lrcStack.targetTrackY, springDt);
      lrcStack.trackY = nextTrack.x;
      lrcStack.trackVy = nextTrack.v;
      lrcStack.trackSettled = false;
      anyActive = true;
    }
    applyTrackTransformToDOM(lrcStack.trackSettled);
  } else {
    lrcStack.trackY = 0;
    lrcStack.trackVy = 0;
    lrcStack.targetTrackY = 0;
    lrcStack.trackSettled = true;
    applyTrackTransformToDOM(true);
  }
  const trackJustSettled = !wasTrackSettled && lrcStack.trackSettled;

  const len = cachedLrcCards.length;
  const winStart = Math.max(0, lrcStack.windowStart);
  const winEnd = Math.min(len - 1, lrcStack.windowEnd);

  for (let i = winStart; i <= winEnd; i++) {
    const card = cachedLrcCards[i];
    const st = lrcStack.animState[i];
    if (!card || !st || !st.initialized) continue;

    if (!isSpotifyMode && st.layoutMode === 'normal') {
      if (st.settled) continue;

      let lineMoving = false;
      if (!st.moveDone) {
        st.moveElapsed += dtMs;
        if (st.moveDur <= 0 || st.moveElapsed >= st.moveDelay + st.moveDur) {
          st.y = st.targetY;
          st.moveDone = true;
        } else if (st.moveElapsed <= st.moveDelay) {
          st.y = st.startY;
          lineMoving = true;
        } else {
          const p = sampleFluidEaseOut((st.moveElapsed - st.moveDelay) / st.moveDur);
          st.y = st.startY + (st.targetY - st.startY) * p;
          lineMoving = true;
        }
      }

      if (!st.opDone) {
        st.opElapsed += dtMs;
        if (st.opDur <= 0 || st.opElapsed >= st.opDelay + st.opDur) {
          st.op = st.targetOp;
          st.opDone = true;
        } else if (st.opElapsed <= st.opDelay) {
          st.op = st.startOp;
          lineMoving = true;
        } else {
          const p = sampleFluidEaseOut((st.opElapsed - st.opDelay) / st.opDur);
          st.op = st.startOp + (st.targetOp - st.startOp) * p;
          lineMoving = true;
        }
      }

      if (!st.blurDone) {
        if (!lineMoving) {
          st.blur = st.targetBlur;
          st.blurDone = true;
        } else {
          st.blurElapsed += dtMs;
          if (st.blurDur <= 0 || st.blurElapsed >= st.blurDelay + st.blurDur) {
            st.blur = st.targetBlur;
            st.blurDone = true;
          } else if (st.blurElapsed <= st.blurDelay) {
            st.blur = st.startBlur;
          } else {
            const rawP = Math.max(0, Math.min(1, (st.blurElapsed - st.blurDelay) / st.blurDur));
            const easeOut = 1 - (1 - rawP) * (1 - rawP);
            st.blur = Math.max(0, st.startBlur + (st.targetBlur - st.startBlur) * easeOut);
          }
        }
      }

      st.settled = !lineMoving;
      if (lineMoving) anyActive = true;
      applyCardVisualStateToDOM(card, st, i);
      continue;
    }

    const dScale = st.targetScale - st.scale;
    const dOp = st.targetOp - st.op;
    const dBlur = st.targetBlur - st.blur;

    if (
      Math.abs(dScale) < 0.0004 &&
      Math.abs(st.vScale) < 0.004 &&
      Math.abs(dOp) < 0.003 &&
      (!st.blurEnabled || Math.abs(dBlur) < 0.04)
    ) {
      if (!st.settled || !lrcStack.trackSettled || trackJustSettled) {
        st.scale = st.targetScale;
        st.vScale = 0;
        st.op = st.targetOp;
        st.blur = st.targetBlur;
        st.settled = true;
        applyCardVisualStateToDOM(card, st, i);
      }
      continue;
    }

    st.settled = false;
    anyActive = true;

    const nextScale = stepLyricSpring(st.scale, st.vScale, st.targetScale, springDt);
    st.scale = nextScale.x;
    st.vScale = nextScale.v;
    st.op += dOp * fadeFactor;
    st.blur = Math.max(0, st.blur + dBlur * fadeFactor);

    applyCardVisualStateToDOM(card, st, i);
  }

  if (anyActive) {
    lrcStack.animRafId = requestAnimationFrame(stepLyricsPhysicsFrame);
  } else {
    lrcStack.isFastSeekMode = false;
    lrcStack.lastAnimFrameMs = 0;
    applyTrackTransformToDOM(true);
  }
}

function syncMountedLyricWindow(centerIdx, winRadius, anchorIdxOverride) {
  const track = lrcStack.track;
  const len = cachedLrcCards.length;
  if (!track || !len) return { start: 0, end: -1 };

  const safeCenter = Math.max(0, Math.min(len - 1, centerIdx));
  const safeAnchor = Math.max(0, Math.min(len - 1, typeof anchorIdxOverride === 'number' ? anchorIdxOverride : safeCenter));
  const fullMountThreshold = winRadius * 2 + 8;

  if (len <= fullMountThreshold) {
    lrcStack.isWindowed = false;
    const start = 0;
    const end = len - 1;
    if (lrcStack.windowStart === start && lrcStack.windowEnd === end && cachedLrcCards[0] && cachedLrcCards[0].parentNode === track) {
      return { start, end };
    }
  } else {
    const prevStart = lrcStack.windowStart;
    const prevEnd = lrcStack.windowEnd;
    const margin = Math.max(6, Math.floor(winRadius * 0.4));
    const hasValidWindow = lrcStack.isWindowed && prevEnd >= prevStart && prevStart >= 0 && prevEnd < len;
    if (hasValidWindow) {
      const topOk = (prevStart === 0) || ((safeCenter - prevStart) >= margin);
      const botOk = (prevEnd === len - 1) || ((prevEnd - safeCenter) >= margin);
      if (topOk && botOk) {
        return { start: prevStart, end: prevEnd };
      }
    }
  }

  const start = (len <= fullMountThreshold) ? 0 : Math.max(0, safeCenter - winRadius);
  const end = (len <= fullMountThreshold) ? (len - 1) : Math.min(len - 1, safeCenter + winRadius);
  lrcStack.isWindowed = !(start === 0 && end === len - 1);

  if (lrcStack.isWindowed && lrcStack.windowEnd >= lrcStack.windowStart) {
    const prevS = Math.max(0, lrcStack.windowStart);
    const prevE = Math.min(len - 1, lrcStack.windowEnd);
    for (let i = prevS; i <= prevE; i++) {
      if (i >= start && i <= end) continue;
      const card = cachedLrcCards[i];
      if (card && card.parentNode === track) {
        if (lrcStack.cardResizeObserver && typeof lrcStack.cardResizeObserver.unobserve === 'function') {
          try { lrcStack.cardResizeObserver.unobserve(card); } catch (e) {}
        }
        card.style.filter = 'none';
        if (lrcStack.animState[i]) {
          lrcStack.animState[i].lastDomBlur = 0;
        }
        track.removeChild(card);
      }
    }
  }

  const frag = document.createDocumentFragment();
  const newlyAppended = [];
  const tops = lrcStack.lineTops;
  const isSpotifyMode = isSafeLyricAnimEnabled();
  const mountTrackY = isSpotifyMode ? 0 : (computeTargetTrackY(safeAnchor) + (lrcStack.userInteracting ? lrcStack.manualOffsetY : 0));
  for (let i = start; i <= end; i++) {
    const card = ensureLyricCard(i);
    if (card && card.parentNode !== track) {
      const topVal = (tops && tops[i] !== undefined) ? tops[i] : 0;
      if (isSpotifyMode) {
        card.style.top = `${(Math.round(topVal * 10) / 10).toFixed(1)}px`;
        if (lrcStack.animState[i]) {
          lrcStack.animState[i].lastDomTop = Math.round(topVal * 10) / 10;
        }
      } else {
        const yVal = Math.round((topVal + mountTrackY) * 10) / 10;
        card.style.top = '0px';
        card.style.transform = `translate3d(0, ${yVal.toFixed(1)}px, 0)`;
        if (lrcStack.animState[i]) {
          lrcStack.animState[i].lastDomTop = 0;
          lrcStack.animState[i].lastDomY = yVal;
          lrcStack.animState[i].lastDomScale = 1;
        }
      }
      frag.appendChild(card);
      newlyAppended.push(i);
    }
  }
  if (newlyAppended.length) {
    track.appendChild(frag);
    let heightChanged = false;
    const metrics = lrcStack.metrics;
    const syncMeasureLimit = Math.max(safeAnchor, safeCenter) + 6;
    for (let k = 0; k < newlyAppended.length; k++) {
      const idx = newlyAppended[k];
      const card = cachedLrcCards[idx];
      if (!card) continue;
      if (lrcStack.cardResizeObserver && typeof lrcStack.cardResizeObserver.observe === 'function') {
        try { lrcStack.cardResizeObserver.observe(card); } catch (e) {}
      }
      if (metrics[idx] && !metrics[idx].measured && idx <= syncMeasureLimit) {
        const realH = card.offsetHeight;
        if (realH > 0) {
          if (Math.abs(realH - metrics[idx].height) >= 1) heightChanged = true;
          metrics[idx].height = realH;
          metrics[idx].measured = true;
        }
      }
    }
    if (heightChanged) {
      const oldFocusScreenY = (lrcStack.userInteracting && lrcStack.lineTops.length === len)
        ? (lrcStack.trackY + lrcStack.lineTops[safeCenter] + metrics[safeCenter].height * 0.5)
        : null;
      computeLineTops();
      if (oldFocusScreenY !== null && lrcStack.lineTops.length === len) {
        const newBaseTrackY = computeTargetTrackY(safeAnchor);
        const newFocusCenter = lrcStack.lineTops[safeCenter] + metrics[safeCenter].height * 0.5;
        lrcStack.manualOffsetY = (oldFocusScreenY - newFocusCenter) - newBaseTrackY;
      }
    }
  }

  lrcStack.windowStart = start;
  lrcStack.windowEnd = end;
  return { start, end };
}

function applyVirtualStackLayout(activeIdx, opts = {}) {
  const vp = lrcStack.viewport;
  const track = lrcStack.track;
  const len = cachedLrcCards.length;
  if (!vp || !track || !len) return;

  if (lrcStack.metricsDirty || lrcStack.metrics.length !== len || lrcStack.vpHeight <= 0) {
    if (!measureLyricMetrics()) return;
  }

  const isIntro = activeIdx < 0;
  const safeAnchor = isIntro ? 0 : Math.max(0, Math.min(len - 1, activeIdx));
  if (!computeLineTops()) return;

  const perf = getLyricsPerfConfig();
  const win = syncMountedLyricWindow(safeAnchor, perf.windowRadius);
  const nextTargetTrackY = computeTargetTrackY(safeAnchor);

  const isSpotifyMode = isSafeLyricAnimEnabled();
  const instant = !!opts.instant || !!perf.reducedMotion;
  const prevIdx = typeof opts.prevIdx === 'number' ? opts.prevIdx : -1;
  const stepDelta = prevIdx >= 0 ? (safeAnchor - prevIdx) : 0;
  const isFastSeek = !instant && (prevIdx < 0 || Math.abs(stepDelta) > 1);
  const animSpeed = getSafeLyricAnimSpeed();
  const durKey = instant ? 'instant' : String(animSpeed);

  if (!instant && lrcStack.lastCssDurKey !== durKey) {
    lrcStack.lastCssDurKey = durKey;
    const scaleDur = (ms) => Math.max(60, Math.round(ms / animSpeed));
    vp.style.setProperty('--lrc-color-dur', `${scaleDur(340)}ms`);
    vp.style.setProperty('--lrc-shadow-dur', `${scaleDur(340)}ms`);
    vp.style.setProperty('--lrc-color-delay', '0ms');
    vp.style.setProperty('--lrc-sub-dur', `${scaleDur(340)}ms`);
    vp.style.setProperty('--lrc-word-op-dur', `${scaleDur(220)}ms`);
    vp.style.setProperty('--lrc-word-tf-dur', `${scaleDur(280)}ms`);
  }

  if (!isSpotifyMode) {
    if (instant) cancelLyricsPhysicsLoop();
    lrcStack.isFastSeekMode = isFastSeek;
    lrcStack.trackY = 0;
    lrcStack.trackVy = 0;
    lrcStack.targetTrackY = 0;
    lrcStack.trackSettled = true;
    applyTrackTransformToDOM(true);
  } else if (instant) {
    cancelLyricsPhysicsLoop();
    lrcStack.isFastSeekMode = false;
    lrcStack.trackY = nextTargetTrackY;
    lrcStack.trackVy = 0;
    lrcStack.targetTrackY = nextTargetTrackY;
    lrcStack.trackSettled = true;
    applyTrackTransformToDOM(true);
  } else {
    lrcStack.isFastSeekMode = isFastSeek;
    lrcStack.targetTrackY = nextTargetTrackY;
    if (Math.abs(nextTargetTrackY - lrcStack.trackY) >= 0.06 || Math.abs(lrcStack.trackVy) >= 0.4) {
      lrcStack.trackSettled = false;
    } else {
      lrcStack.trackY = nextTargetTrackY;
      lrcStack.trackVy = 0;
      lrcStack.trackSettled = true;
    }
    applyTrackTransformToDOM(lrcStack.trackSettled);
  }

  const tops = lrcStack.lineTops;
  const maxBlurWindow = isSpotifyMode ? Math.min(5, perf.blurWindow) : perf.blurWindow;
  if (lrcStack.animState.length !== len) {
    lrcStack.animState = new Array(len);
  }

  let anyNeedAnim = isSpotifyMode && !lrcStack.trackSettled;

  const STAGGER_STEP_MS = 54;
  const STAGGER_MAX_MS = 680;
  const normalMoveDurMs = instant ? 0 : (isFastSeek ? 380 : 800);
  const normalOpDurMs = instant ? 0 : (isFastSeek ? 280 : 430);
  const normalBlurDurMs = instant ? 0 : (isFastSeek ? 260 : 400);

  for (let i = win.start; i <= win.end; i++) {
    const card = cachedLrcCards[i];
    const dist = i - safeAnchor;
    const absDist = Math.abs(dist);
    const prof = isSpotifyMode
      ? (isIntro
          ? (i === 0 ? { opacity: 0.62, blur: 0, scale: 1.00 } : getFocusVisualProfile(absDist + 1))
          : getFocusVisualProfile(absDist))
      : (isIntro
          ? (i === 0 ? { opacity: 0.56, blur: 0, scale: 1.0 } : getNormalFocusVisualProfile(absDist + 1))
          : getNormalFocusVisualProfile(absDist));

    const withinBlurWindow = perf.blurEnabled && absDist <= maxBlurWindow;
    const targetOp = prof.opacity;
    const targetScale = prof.scale;
    const targetBlur = withinBlurWindow ? Number((prof.blur * perf.blurScale).toFixed(2)) : 0;

    const shouldBeActive = !isIntro && dist === 0;
    if (shouldBeActive) {
      syncLineGlowBounds(card, false);
    }
    if (card.classList.contains('active') !== shouldBeActive) {
      card.classList.toggle('active', shouldBeActive);
    }

    if (!isSpotifyMode) {
      const targetY = tops[i] + nextTargetTrackY;
      const prevSt = lrcStack.animState[i];
      const canAnimateFromPrev = !instant && prevSt && prevSt.initialized && prevSt.layoutMode === 'normal';
      const curY = canAnimateFromPrev && typeof prevSt.y === 'number' ? prevSt.y : targetY;
      const curOp = canAnimateFromPrev && typeof prevSt.op === 'number' ? prevSt.op : targetOp;
      const curBlur = canAnimateFromPrev && typeof prevSt.blur === 'number' ? prevSt.blur : targetBlur;

      let moveDelay = 0;
      if (canAnimateFromPrev && !isFastSeek) {
        if (stepDelta === 1) {
          if (i !== safeAnchor && i !== prevIdx && dist >= 1) {
            const d = dist - 1;
            moveDelay = Math.min(STAGGER_MAX_MS, Math.max(0, (d + 1) * STAGGER_STEP_MS));
          }
        } else if (stepDelta === -1) {
          if (i !== safeAnchor && i !== prevIdx && dist >= 2) {
            const d = dist - 2;
            moveDelay = Math.min(STAGGER_MAX_MS, Math.max(0, (d + 1) * STAGGER_STEP_MS));
          }
        }
        const isMovingInFlight = !prevSt.moveDone && prevSt.moveElapsed > prevSt.moveDelay;
        if (isMovingInFlight && moveDelay > 0) {
          moveDelay = Math.min(moveDelay, Math.min(96, absDist * 18));
        }
      }

      let opDelay = 0;
      let blurDelay = 0;
      if (canAnimateFromPrev) {
        if (isFastSeek) {
          opDelay = (i === safeAnchor) ? 25 : 0;
          blurDelay = (i === safeAnchor) ? 20 : 0;
        } else if (i === safeAnchor) {
          opDelay = 45;
          blurDelay = 40;
        } else if (i === prevIdx) {
          opDelay = 0;
          blurDelay = 20;
        } else {
          opDelay = Math.min(140, Math.round(moveDelay * 0.45));
          blurDelay = Math.min(130, Math.round(moveDelay * 0.42));
        }
      }

      const needMove = canAnimateFromPrev && Math.abs(targetY - curY) >= 0.08;
      const needOp = canAnimateFromPrev && Math.abs(targetOp - curOp) >= 0.003;
      const needBlur = canAnimateFromPrev && Math.abs(targetBlur - curBlur) >= 0.04;
      const needAny = needMove || needOp || needBlur;

      const st = {
        layoutMode: 'normal',
        y: needMove ? curY : targetY,
        startY: needMove ? curY : targetY,
        targetY,
        moveElapsed: 0,
        moveDelay: needMove ? moveDelay : 0,
        moveDur: needMove ? normalMoveDurMs : 0,
        moveDone: !needMove,
        scale: 1.0,
        vScale: 0,
        targetScale: 1.0,
        op: needOp ? curOp : targetOp,
        startOp: needOp ? curOp : targetOp,
        targetOp,
        opElapsed: 0,
        opDelay: needOp ? opDelay : 0,
        opDur: needOp ? normalOpDurMs : 0,
        opDone: !needOp,
        blur: needBlur ? curBlur : targetBlur,
        startBlur: needBlur ? curBlur : targetBlur,
        targetBlur,
        blurElapsed: 0,
        blurDelay: needBlur ? blurDelay : 0,
        blurDur: needBlur ? normalBlurDurMs : 0,
        blurDone: !needBlur,
        inViewport: false,
        blurEnabled: withinBlurWindow && (targetBlur > 0 || curBlur > 0.04),
        settled: !needAny,
        initialized: true,
        lastDomTop: prevSt && typeof prevSt.lastDomTop === 'number' ? prevSt.lastDomTop : NaN,
        lastDomY: prevSt && typeof prevSt.lastDomY === 'number' ? prevSt.lastDomY : NaN,
        lastDomScale: prevSt && typeof prevSt.lastDomScale === 'number' ? prevSt.lastDomScale : NaN,
        lastDomOp: prevSt && typeof prevSt.lastDomOp === 'number' ? prevSt.lastDomOp : NaN,
        lastDomBlur: prevSt && typeof prevSt.lastDomBlur === 'number' ? prevSt.lastDomBlur : NaN,
        lastDomVis: prevSt ? prevSt.lastDomVis : ''
      };
      lrcStack.animState[i] = st;
      if (needAny) anyNeedAnim = true;
      applyCardTopToDOM(card, st, 0);
      applyCardVisualStateToDOM(card, st, i);
      continue;
    }

    let st = lrcStack.animState[i];
    if (instant || !st || !st.initialized || st.layoutMode !== 'spotify') {
      st = {
        layoutMode: 'spotify',
        scale: targetScale,
        vScale: 0,
        targetScale,
        op: targetOp,
        targetOp,
        blur: targetBlur,
        targetBlur,
        inViewport: false,
        blurEnabled: withinBlurWindow && targetBlur > 0,
        settled: true,
        initialized: true,
        lastDomTop: st && typeof st.lastDomTop === 'number' ? st.lastDomTop : NaN,
        lastDomY: NaN,
        lastDomScale: NaN,
        lastDomOp: NaN,
        lastDomBlur: st && typeof st.lastDomBlur === 'number' ? st.lastDomBlur : (targetBlur === 0 ? 0 : NaN),
        lastDomVis: ''
      };
      lrcStack.animState[i] = st;
      applyCardTopToDOM(card, st, tops[i]);
      applyCardVisualStateToDOM(card, st, i);
    } else {
      st.targetScale = targetScale;
      st.targetOp = targetOp;
      st.targetBlur = targetBlur;
      st.blurEnabled = withinBlurWindow && (targetBlur > 0 || st.blur > 0.04);
      applyCardTopToDOM(card, st, tops[i]);

      const needsMotion =
        Math.abs(targetScale - st.scale) >= 0.0004 ||
        Math.abs(st.vScale) >= 0.004 ||
        Math.abs(targetOp - st.op) >= 0.003 ||
        Math.abs(targetBlur - st.blur) >= 0.04;

      if (needsMotion || !lrcStack.trackSettled) {
        st.settled = !needsMotion;
        anyNeedAnim = true;
        applyCardVisualStateToDOM(card, st, i);
      } else {
        st.scale = targetScale;
        st.vScale = 0;
        st.op = targetOp;
        st.blur = targetBlur;
        st.settled = true;
        applyCardVisualStateToDOM(card, st, i);
      }
    }
  }

  if (!instant && anyNeedAnim) {
    if (opts.frameNow > 0) {
      lrcStack.lastTransitionFrameNow = opts.frameNow;
      lrcStack.lastAnimFrameMs = opts.frameNow;
    }
    startLyricsPhysicsLoop(opts.frameNow || 0);
  }
}

function getManualOffsetBounds(activeIdx) {
  const len = cachedLrcCards.length;
  if (!len || lrcStack.lineTops.length !== len || lrcStack.metrics.length !== len) {
    return { minOffset: 0, maxOffset: 0, baseTrackY: 0 };
  }
  const safeActive = Math.max(0, Math.min(len - 1, activeIdx));
  const baseTrackY = computeTargetTrackY(safeActive);
  const anchorY = lrcStack.vpHeight * 0.38;
  const maxTrackY = anchorY - (lrcStack.lineTops[0] + lrcStack.metrics[0].height * 0.5);
  const minTrackY = anchorY - (lrcStack.lineTops[len - 1] + lrcStack.metrics[len - 1].height * 0.5);
  return {
    baseTrackY,
    minOffset: minTrackY - baseTrackY,
    maxOffset: maxTrackY - baseTrackY
  };
}

function getCurrentScrubOffsetFromRest(activeIdx) {
  const baseTrackY = computeTargetTrackY(Math.max(0, activeIdx));
  if (isSafeLyricAnimEnabled()) {
    return lrcStack.trackY - baseTrackY;
  }
  const len = cachedLrcCards.length;
  if (!len || lrcStack.lineTops.length !== len) return 0;
  const safeIdx = Math.max(0, Math.min(len - 1, activeIdx));
  const restY = lrcStack.lineTops[safeIdx] + baseTrackY;
  const st = lrcStack.animState[safeIdx];
  return (st && st.initialized && typeof st.y === 'number') ? (st.y - restY) : 0;
}

function clampManualOffsetY(rawOffset, activeIdx) {
  const { minOffset, maxOffset } = getManualOffsetBounds(activeIdx);
  if (rawOffset < minOffset) return minOffset + (rawOffset - minOffset) * 0.25;
  if (rawOffset > maxOffset) return maxOffset + (rawOffset - maxOffset) * 0.25;
  return rawOffset;
}

function hardClampManualOffsetY(rawOffset, activeIdx) {
  const { minOffset, maxOffset } = getManualOffsetBounds(activeIdx);
  return Math.max(minOffset, Math.min(maxOffset, rawOffset));
}

function renderScrubFrame() {
  lrcStack.scrubRafId = null;
  cancelLyricsPhysicsLoop();
  const vp = lrcStack.viewport;
  const track = lrcStack.track;
  const len = cachedLrcCards.length;
  if (!vp || !track || !len || lrcStack.lineTops.length !== len || lrcStack.vpHeight <= 0) return;

  const isSpotifyMode = isSafeLyricAnimEnabled();
  const vpH = lrcStack.vpHeight;
  const activeIdx = Math.max(0, Math.min(len - 1, lastActiveLrcIdx));
  const baseTrackY = computeTargetTrackY(activeIdx);
  const currentTrackY = baseTrackY + lrcStack.manualOffsetY;
  const anchorY = vpH * 0.38;

  let focusApproxIdx = activeIdx;
  let bestDist = Infinity;
  for (let i = 0; i < len; i++) {
    const cY = lrcStack.lineTops[i] + lrcStack.metrics[i].height * 0.5 + currentTrackY;
    const d = Math.abs(cY - anchorY);
    if (d < bestDist) {
      bestDist = d;
      focusApproxIdx = i;
    }
  }

  const perf = getLyricsPerfConfig();
  const win = syncMountedLyricWindow(focusApproxIdx, perf.windowRadius, activeIdx);
  const updatedBaseTrackY = computeTargetTrackY(activeIdx);
  const effectiveTrackY = updatedBaseTrackY + lrcStack.manualOffsetY;

  if (isSpotifyMode) {
    lrcStack.trackY = effectiveTrackY;
    lrcStack.trackVy = 0;
    lrcStack.targetTrackY = effectiveTrackY;
    lrcStack.trackSettled = false;
    applyTrackTransformToDOM(false);
  } else {
    lrcStack.trackY = 0;
    lrcStack.trackVy = 0;
    lrcStack.targetTrackY = 0;
    lrcStack.trackSettled = true;
    applyTrackTransformToDOM(true);
  }

  const anchorHeight = lrcStack.metrics[activeIdx]?.height || 44;
  const stepPitch = Math.max(42, anchorHeight + lrcStack.lineGap);
  if (lrcStack.animState.length !== len) {
    lrcStack.animState = new Array(len);
  }

  for (let i = win.start; i <= win.end; i++) {
    const card = cachedLrcCards[i];
    const h = lrcStack.metrics[i].height;
    const screenY = lrcStack.lineTops[i] + effectiveTrackY;
    const lineCenterY = screenY + h * 0.5;
    const distSteps = Math.abs(lineCenterY - anchorY) / stepPitch;
    const scrubOp = Math.max(0.42, 1 - Math.pow(Math.min(1, distSteps / 5.0), 0.85) * 0.55);

    const prevSt = lrcStack.animState[i];
    const st = {
      layoutMode: isSpotifyMode ? 'spotify' : 'normal',
      y: screenY,
      startY: screenY,
      targetY: screenY,
      moveElapsed: 0,
      moveDelay: 0,
      moveDur: 0,
      moveDone: true,
      scale: 1.0,
      vScale: 0,
      targetScale: 1.0,
      op: scrubOp,
      startOp: scrubOp,
      targetOp: scrubOp,
      opElapsed: 0,
      opDelay: 0,
      opDur: 0,
      opDone: true,
      blur: 0,
      startBlur: 0,
      targetBlur: 0,
      blurElapsed: 0,
      blurDelay: 0,
      blurDur: 0,
      blurDone: true,
      inViewport: false,
      blurEnabled: false,
      settled: true,
      initialized: true,
      lastDomTop: prevSt ? prevSt.lastDomTop : NaN,
      lastDomY: prevSt ? prevSt.lastDomY : NaN,
      lastDomScale: prevSt ? prevSt.lastDomScale : NaN,
      lastDomOp: prevSt ? prevSt.lastDomOp : NaN,
      lastDomBlur: prevSt ? prevSt.lastDomBlur : NaN,
      lastDomVis: prevSt ? prevSt.lastDomVis : ''
    };
    lrcStack.animState[i] = st;
    applyCardTopToDOM(card, st, isSpotifyMode ? lrcStack.lineTops[i] : 0);
    applyCardVisualStateToDOM(card, st, i);
  }
}

function scheduleScrubRender() {
  if (lrcStack.scrubRafId !== null) return;
  lrcStack.scrubRafId = requestAnimationFrame(renderScrubFrame);
}

function reflowVirtualStack(instant = true) {
  if (!lrcStack.viewport || !cachedLrcCards.length) return;
  if (!measureLyricMetrics()) return;
  if (lrcStack.userInteracting) {
    lrcStack.manualOffsetY = hardClampManualOffsetY(lrcStack.manualOffsetY, Math.max(0, lastActiveLrcIdx));
    renderScrubFrame();
    return;
  }
  lrcStack.needsInitialLayout = false;
  applyVirtualStackLayout(lastActiveLrcIdx, { instant, prevIdx: lastActiveLrcIdx });
}

function scheduleScrubAutoResume() {
  if (lrcStack.resumeTimer) clearTimeout(lrcStack.resumeTimer);
  lrcStack.resumeTimer = setTimeout(() => {
    lrcStack.resumeTimer = null;
    resumeAutoScroll(false);
  }, 2500);
}

function setUserScrollingState(active) {
  const flag = !!active;
  lrcStack.isUserScrolling = flag;
  lrcStack.userInteracting = flag;
  if (typeof window !== 'undefined') {
    window.isUserScrollingLyrics = flag;
  }
  if (lrcStack.viewport) {
    lrcStack.viewport.classList.toggle('is-user-scrolling', flag);
  }
  if (lrcStack.pill) {
    lrcStack.pill.classList.toggle('visible', flag);
  }
}

function onViewportPointerDown(e) {
  const data = getSafeLrcData();
  if (!data.length || !cachedLrcCards.length) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;

  if (lrcStack.metricsDirty || lrcStack.vpHeight <= 0) {
    if (!measureLyricMetrics()) return;
  }

  if (lrcStack.resumeTimer) {
    clearTimeout(lrcStack.resumeTimer);
    lrcStack.resumeTimer = null;
  }

  lrcStack.activePointerId = e.pointerId;
  lrcStack.startClientY = e.clientY;
  lrcStack.startManualOffsetY = lrcStack.isUserScrolling
    ? lrcStack.manualOffsetY
    : getCurrentScrubOffsetFromRest(lastActiveLrcIdx);
  lrcStack.scrubMoved = false;

  cancelLyricsPhysicsLoop();
  lrcStack.viewport.classList.add('is-scrubbing');
}

function onViewportPointerMove(e) {
  if (lrcStack.activePointerId === null || e.pointerId !== lrcStack.activePointerId) return;
  const dy = e.clientY - lrcStack.startClientY;
  if (!lrcStack.scrubMoved && Math.abs(dy) > 5) {
    lrcStack.scrubMoved = true;
    lrcStack.isScrubbing = true;
    setUserScrollingState(true);
    try { lrcStack.viewport.setPointerCapture(e.pointerId); } catch (err) {}
  }
  if (!lrcStack.scrubMoved) return;

  lrcStack.manualOffsetY = clampManualOffsetY(lrcStack.startManualOffsetY + dy, Math.max(0, lastActiveLrcIdx));
  scheduleScrubRender();
}

function onViewportPointerUp(e) {
  if (lrcStack.activePointerId === null || e.pointerId !== lrcStack.activePointerId) return;
  const wasMoved = lrcStack.scrubMoved;
  lrcStack.activePointerId = null;
  lrcStack.isScrubbing = false;

  try {
    if (lrcStack.viewport && lrcStack.viewport.hasPointerCapture && lrcStack.viewport.hasPointerCapture(e.pointerId)) {
      lrcStack.viewport.releasePointerCapture(e.pointerId);
    }
  } catch (err) {}

  if (!wasMoved) {
    if (!lrcStack.userInteracting && lrcStack.viewport) {
      lrcStack.viewport.classList.remove('is-scrubbing');
    }
    if (lrcStack.isUserScrolling) {
      scheduleScrubAutoResume();
    }
    return;
  }

  lrcStack.manualOffsetY = hardClampManualOffsetY(lrcStack.manualOffsetY, Math.max(0, lastActiveLrcIdx));
  scheduleScrubRender();
  scheduleScrubAutoResume();

  setTimeout(() => { lrcStack.scrubMoved = false; }, 60);
}

function onViewportWheel(e) {
  const data = getSafeLrcData();
  if (!data.length || !cachedLrcCards.length) return;
  if (lrcStack.metricsDirty || lrcStack.vpHeight <= 0) {
    if (!measureLyricMetrics()) return;
  }
  if (!lrcStack.isUserScrolling) {
    lrcStack.manualOffsetY = getCurrentScrubOffsetFromRest(lastActiveLrcIdx);
  }
  setUserScrollingState(true);
  lrcStack.viewport.classList.add('is-scrubbing');
  lrcStack.manualOffsetY = hardClampManualOffsetY(lrcStack.manualOffsetY - e.deltaY, Math.max(0, lastActiveLrcIdx));
  scheduleScrubRender();
  scheduleScrubAutoResume();
}

function onTrackCardClick(e) {
  if (lrcStack.scrubMoved) return;
  const data = getSafeLrcData();
  const card = e.target && typeof e.target.closest === 'function' ? e.target.closest('.lrc-line-card[data-lrc-idx]') : null;
  if (!card) return;
  const idx = Number(card.dataset.lrcIdx);
  if (!Number.isInteger(idx) || idx < 0 || idx >= data.length) return;
  const item = data[idx];
  const dur = getActivePlaybackDuration();
  if (dur > 0 && item) {
    const seekTarget = isFinite(item.time) ? item.time - getSafeLrcOffset() : 0;
    seekActivePlayback(Math.max(0, seekTarget));
    resumeAutoScroll(false, idx);
    if (typeof vibrate === 'function') vibrate();
  }
}

function initLyricScrollController() {
  lrcStack.viewport = document.getElementById('lyrics-view');
  lrcStack.track = document.getElementById('lyrics-track');
  lrcStack.pill = document.getElementById('btn-resync-lyrics');
  const vp = lrcStack.viewport;
  const track = lrcStack.track;
  if (track && track.dataset.lrcClickBound !== '1') {
    track.dataset.lrcClickBound = '1';
    track.addEventListener('click', onTrackCardClick);
  }
  if (!lrcStack.fontsReadyBound && typeof document !== 'undefined' && document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
    lrcStack.fontsReadyBound = true;
    document.fonts.ready.then(() => {
      lrcStack.metricsDirty = true;
      lyricsViewSyncDirty = true;
      cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
      if (cachedLyricsTabEl && cachedLyricsTabEl.classList.contains('active') && cachedLrcCards.length > 0) {
        reflowVirtualStack(true);
      }
    }).catch(() => {});
  }
  if (!vp || vp.dataset.lrcVirtualBound === '1') return;
  vp.dataset.lrcVirtualBound = '1';

  vp.addEventListener('pointerdown', onViewportPointerDown, { passive: true });
  vp.addEventListener('pointermove', onViewportPointerMove, { passive: true });
  vp.addEventListener('pointerup', onViewportPointerUp, { passive: true });
  vp.addEventListener('pointercancel', onViewportPointerUp, { passive: true });
  vp.addEventListener('wheel', onViewportWheel, { passive: true });

  if (typeof window !== 'undefined' && window.ResizeObserver) {
    if (!lrcStack.resizeObserver) {
      lrcStack.resizeObserver = new ResizeObserver(() => {
        const nextW = vp.clientWidth || 320;
        const nextH = vp.clientHeight;
        if (nextH <= 0) return;
        if (!lrcStack.metricsDirty && nextW === lrcStack.vpWidth && nextH === lrcStack.vpHeight && cachedLrcCards.length > 0 && lrcStack.metrics.length === cachedLrcCards.length) {
          return;
        }
        lrcStack.metricsDirty = true;
        cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
        if (cachedLyricsTabEl?.classList.contains('active') && cachedLrcCards.length > 0) {
          reflowVirtualStack(true);
        }
      });
      lrcStack.resizeObserver.observe(vp);
    }
    if (!lrcStack.cardResizeObserver) {
      let resizeBatchRaf = 0;
      let resizeBatchMinIdx = Infinity;
      const flushCardResizeBatch = () => {
        resizeBatchRaf = 0;
        const minChangedIdx = resizeBatchMinIdx;
        resizeBatchMinIdx = Infinity;
        if (!cachedLrcCards.length || !lrcStack.metrics.length) return;
        cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
        if (cachedLyricsTabEl?.classList.contains('active')) {
          const safeAnchor = Math.max(0, Math.min(cachedLrcCards.length - 1, lastActiveLrcIdx));
          const prevBaseTrackY = (lrcStack.lineTops.length === cachedLrcCards.length) ? computeTargetTrackY(safeAnchor) : 0;
          if (!lrcStack.userInteracting && computeLineTops()) {
            const winStart = Math.max(0, lrcStack.windowStart);
            const winEnd = Math.min(cachedLrcCards.length - 1, lrcStack.windowEnd);
            const nextTrackY = computeTargetTrackY(safeAnchor);
            const deltaTrackY = nextTrackY - prevBaseTrackY;
            if (isSafeLyricAnimEnabled()) {
              for (let i = winStart; i <= winEnd; i++) {
                applyCardTopToDOM(cachedLrcCards[i], lrcStack.animState[i], lrcStack.lineTops[i]);
              }
              if (minChangedIdx <= safeAnchor && Math.abs(deltaTrackY) > 0.05) {
                lrcStack.trackY += deltaTrackY;
                lrcStack.targetTrackY = nextTrackY;
                applyTrackTransformToDOM(lrcStack.trackSettled);
              }
            } else {
              for (let i = winStart; i <= winEnd; i++) {
                const st = lrcStack.animState[i];
                if (st && st.initialized && st.layoutMode === 'normal') {
                  const nextY = lrcStack.lineTops[i] + nextTrackY;
                  st.targetY = nextY;
                  if (st.moveDone) {
                    st.y = nextY;
                    applyCardVisualStateToDOM(cachedLrcCards[i], st, i);
                  }
                }
              }
            }
            lrcStack.metricsDirty = false;
          } else {
            lrcStack.metricsDirty = true;
            reflowVirtualStack(true);
          }
        } else {
          lrcStack.metricsDirty = true;
        }
      };
      lrcStack.cardResizeObserver = new ResizeObserver((entries) => {
        if (!cachedLrcCards.length || !lrcStack.metrics.length) return;
        let changed = false;
        for (let k = 0; k < entries.length; k++) {
          const el = entries[k].target;
          const idx = Number(el && el.dataset ? el.dataset.lrcIdx : -1);
          if (!Number.isInteger(idx) || idx < 0 || idx >= lrcStack.metrics.length) continue;
          const crH = entries[k].contentRect ? Math.round(entries[k].contentRect.height) : 0;
          const h = crH > 0 ? crH : el.offsetHeight;
          if (h > 0 && Math.abs(h - lrcStack.metrics[idx].height) >= 1) {
            lrcStack.metrics[idx].height = h;
            lrcStack.metrics[idx].measured = true;
            changed = true;
            if (idx < resizeBatchMinIdx) resizeBatchMinIdx = idx;
          }
        }
        if (changed && !resizeBatchRaf) {
          resizeBatchRaf = (typeof requestAnimationFrame === 'function')
            ? requestAnimationFrame(flushCardResizeBatch)
            : (flushCardResizeBatch(), 0);
        }
      });
    }
  }

  if (!lrcStack.cleanupBound && typeof window !== 'undefined') {
    lrcStack.cleanupBound = true;
    window.addEventListener('pagehide', cleanupLyricsEngine);
  }
}

function onLyricsTabDeactivated() {
  cancelLyricsPhysicsLoop();
  if (lrcStack.resumeTimer) { clearTimeout(lrcStack.resumeTimer); lrcStack.resumeTimer = null; }
  if (lrcStack.scrubRafId !== null) { cancelAnimationFrame(lrcStack.scrubRafId); lrcStack.scrubRafId = null; }
  lrcStack.isScrubbing = false;
  setUserScrollingState(false);
  lrcStack.manualOffsetY = 0;
  lrcStack.activePointerId = null;
  lrcStack.scrubMoved = false;
  if (lrcStack.viewport) {
    lrcStack.viewport.classList.remove('is-scrubbing');
  }
}

function cleanupLyricsEngine() {
  stopPlaybackSyncLoop();
  cancelLyricsPhysicsLoop();
  if (lrcStack.resumeTimer) { clearTimeout(lrcStack.resumeTimer); lrcStack.resumeTimer = null; }
  if (lrcStack.scrubRafId !== null) { cancelAnimationFrame(lrcStack.scrubRafId); lrcStack.scrubRafId = null; }
  if (peekGhostTimer !== null) { clearTimeout(peekGhostTimer); peekGhostTimer = null; }
  if (lrcStack.resizeObserver) {
    try { lrcStack.resizeObserver.disconnect(); } catch (e) {}
    lrcStack.resizeObserver = null;
  }
  if (lrcStack.cardResizeObserver) {
    try { lrcStack.cardResizeObserver.disconnect(); } catch (e) {}
    lrcStack.cardResizeObserver = null;
  }
  if (lrcStack.track && lrcStack.track.dataset.lrcClickBound === '1') {
    lrcStack.track.removeEventListener('click', onTrackCardClick);
    delete lrcStack.track.dataset.lrcClickBound;
  }
  const vp = lrcStack.viewport;
  if (vp && vp.dataset.lrcVirtualBound === '1') {
    vp.removeEventListener('pointerdown', onViewportPointerDown);
    vp.removeEventListener('pointermove', onViewportPointerMove);
    vp.removeEventListener('pointerup', onViewportPointerUp);
    vp.removeEventListener('pointercancel', onViewportPointerUp);
    vp.removeEventListener('wheel', onViewportWheel);
    delete vp.dataset.lrcVirtualBound;
  }
}

function resetLyricScrollController() {
  cancelLyricsPhysicsLoop();
  if (lrcStack.resumeTimer) { clearTimeout(lrcStack.resumeTimer); lrcStack.resumeTimer = null; }
  cancelTranslatedReflow();
  if (lrcStack.scrubRafId !== null) { cancelAnimationFrame(lrcStack.scrubRafId); lrcStack.scrubRafId = null; }
  if (lrcStack.cardResizeObserver) {
    try { lrcStack.cardResizeObserver.disconnect(); } catch (e) {}
  }
  lrcStack.isScrubbing = false;
  setUserScrollingState(false);
  lrcStack.manualOffsetY = 0;
  lrcStack.startManualOffsetY = 0;
  lrcStack.activePointerId = null;
  lrcStack.scrubMoved = false;
  lrcStack.lastTransitionFrameNow = 0;
  lrcStack.isFastSeekMode = false;
  lrcStack.metrics = [];
  lrcStack.lineTops = [];
  lrcStack.positions = [];
  lrcStack.animState = [];
  lrcStack.trackY = 0;
  lrcStack.trackVy = 0;
  lrcStack.targetTrackY = 0;
  lrcStack.trackSettled = true;
  lrcStack.lastDomTrackY = NaN;
  lrcStack.lastCssDurKey = '';
  lrcStack.windowStart = 0;
  lrcStack.windowEnd = -1;
  lrcStack.isWindowed = false;
  lrcStack.metricsDirty = true;
  if (lrcStack.track) {
    lrcStack.track.style.transform = 'translate3d(0, 0, 0)';
  }
  if (lrcStack.viewport) {
    lrcStack.viewport.classList.remove('is-scrubbing', 'is-user-scrolling', 'is-instant-snap');
  }
  if (lrcStack.pill) lrcStack.pill.classList.remove('visible');
}

function resumeAutoScroll(instant = false, targetIdxOverride = null) {
  const vp = lrcStack.viewport || document.getElementById('lyrics-view');
  if (!vp) return;
  if (lrcStack.resumeTimer) { clearTimeout(lrcStack.resumeTimer); lrcStack.resumeTimer = null; }
  if (lrcStack.scrubRafId !== null) { cancelAnimationFrame(lrcStack.scrubRafId); lrcStack.scrubRafId = null; }

  const wasInteracting = lrcStack.userInteracting;
  lrcStack.isScrubbing = false;
  setUserScrollingState(false);
  lrcStack.manualOffsetY = 0;
  lrcStack.activePointerId = null;
  lrcStack.scrubMoved = false;
  vp.classList.remove('is-scrubbing');

  if (!cachedLrcCards.length) return;

  // Re-sync activeIndex with current playback timestamp before gliding back
  const data = getSafeLrcData();
  if (data.length) {
    const syncedIdx = (typeof targetIdxOverride === 'number' && Number.isInteger(targetIdxOverride))
      ? Math.max(-1, Math.min(data.length - 1, targetIdxOverride))
      : findActiveLyricIndex(getActivePlaybackCurrentTime() + getSafeLrcOffset());
    if (syncedIdx !== lastActiveLrcIdx) {
      lastActiveLrcIdx = syncedIdx;
      cacheWordSpansForLine(syncedIdx);
      const peekCue = resolvePeekCueAtIndex(data, syncedIdx);
      setPeekLyricState(peekCue.text, peekCue.nextText, peekCue.duration);
      refreshYouTubePlayerLyrics(true);
    }
  }

  const activeIdx = lastActiveLrcIdx;
  lrcStack.needsInitialLayout = false;
  lyricsViewSyncDirty = false;
  applyVirtualStackLayout(activeIdx, { instant: !!instant, prevIdx: (wasInteracting || typeof targetIdxOverride === 'number') ? -1 : activeIdx });
}

function splitWordToGraphemes(text) {
  const s = String(text || '').normalize('NFC');
  if (!s) return [];
  if (_lrcGraphemeSegmenter) {
    const out = [];
    for (const seg of _lrcGraphemeSegmenter.segment(s)) {
      if (seg.segment) out.push(seg.segment);
    }
    return out;
  }
  return s.match(/\P{M}\p{M}*|\p{M}+/gu) || Array.from(s);
}

function estimateCharWidthWeight(grapheme) {
  const ch = String(grapheme || '');
  if (!ch) return 1;
  const base = ch.normalize('NFD').charAt(0);
  if (/[iljtIf1.,!;:'’"`|()[\]{}]/.test(base)) return 0.56;
  if (base === 'r') return 0.72;
  if (/[mwMW]/.test(base)) return 1.48;
  if (/[A-ZĐ]/.test(base)) return 1.18;
  if (/\s/.test(base)) return 0.5;
  return 1.0;
}

function dehydrateActiveLineChars() {
  if (cachedHydratedLineCard) {
    const hydrated = cachedHydratedLineCard.querySelectorAll('.lrc-word[data-char-hydrated="1"]');
    for (let i = 0; i < hydrated.length; i++) {
      const wEl = hydrated[i];
      if (typeof wEl._ymsOrigWordText === 'string') {
        wEl.textContent = wEl._ymsOrigWordText;
      }
      delete wEl.dataset.charHydrated;
      wEl.style.removeProperty('--w-prog');
      wEl.style.removeProperty('--w-lift');
      wEl.style.removeProperty('--w-scale');
      wEl._ymsWaveZero = true;
    }
  }
  cachedActiveCharEntries = [];
  cachedActiveWordRanges = [];
  cachedHydratedLineCard = null;
}

function hydrateCharsForActiveCard(card, wordSpans) {
  cachedActiveCharEntries = [];
  cachedActiveWordRanges = [];
  cachedHydratedLineCard = null;
  if (!card || !wordSpans || !wordSpans.length) return;

  let cursor = 0;
  for (let wi = 0; wi < wordSpans.length; wi++) {
    const wEl = wordSpans[wi];
    if (!wEl) {
      cachedActiveWordRanges.push(null);
      continue;
    }
    const origText = (typeof wEl._ymsOrigWordText === 'string') ? wEl._ymsOrigWordText : (wEl.textContent || '');
    wEl._ymsOrigWordText = origText;
    const graphemes = splitWordToGraphemes(origText);
    if (!graphemes.length) {
      cachedActiveWordRanges.push(null);
      continue;
    }

    const weights = new Array(graphemes.length);
    let totalW = 0;
    for (let ci = 0; ci < graphemes.length; ci++) {
      const wt = estimateCharWidthWeight(graphemes[ci]);
      weights[ci] = wt;
      totalW += wt;
    }
    if (totalW <= 0) totalW = graphemes.length;

    const frag = document.createDocumentFragment();
    const firstCenter = cursor + 0.5;
    let accW = 0;
    for (let ci = 0; ci < graphemes.length; ci++) {
      const wFrac = weights[ci] / totalW;
      const sFrac = accW / totalW;
      accW += weights[ci];

      const chSpan = document.createElement('span');
      chSpan.className = 'lrc-char';
      chSpan.textContent = graphemes[ci];
      const bgSizePct = `${(100 / Math.max(0.01, wFrac)).toFixed(2)}% 100%`;
      const bgPosPct = wFrac >= 0.999 ? '0% 0' : `${((sFrac / (1 - wFrac)) * 100).toFixed(2)}% 0`;
      chSpan.style.setProperty('--c-bg-size', bgSizePct);
      chSpan.style.setProperty('--c-bg-pos', bgPosPct);
      frag.appendChild(chSpan);

      cachedActiveCharEntries.push({
        el: chSpan,
        wordIdx: wi,
        pos: cursor + 0.5,
        zeroed: true
      });
      cursor += 1;
    }
    const lastCenter = cursor - 0.5;
    cachedActiveWordRanges.push({ firstCenter, lastCenter, count: graphemes.length });
    // Small virtual spacing between words so the wave drifts smoothly across word boundaries
    cursor += 0.75;

    wEl.textContent = '';
    wEl.appendChild(frag);
    wEl.dataset.charHydrated = '1';
    wEl.style.removeProperty('--w-lift');
    wEl.style.removeProperty('--w-scale');
    wEl._ymsWaveZero = true;
  }
  cachedHydratedLineCard = card;
}

function cacheWordSpansForLine(idx) {
  if (cachedActiveWordSpans.length > 0) {
    for (let wi = 0; wi < cachedActiveWordSpans.length; wi++) {
      const prevSpan = cachedActiveWordSpans[wi];
      if (!prevSpan) continue;
      prevSpan.style.removeProperty('--w-lift');
      prevSpan.style.removeProperty('--w-scale');
      prevSpan.style.removeProperty('--w-prog');
      prevSpan._ymsWaveZero = true;
    }
  }
  dehydrateActiveLineChars();
  cachedActiveWordSpans = [];
  lastRenderedWordIdx = -1;
  lastRenderedWordPct = -1;
  lastRenderedWavePos = -999;
  const card = idx >= 0 ? cachedLrcCards[idx] : null;
  if (card && window.isWordSyncEnabled) {
    cachedActiveWordSpans = Array.from(card.querySelectorAll('.lrc-word'));
    if (window.wordSyncGranularity === 'char' && cachedActiveWordSpans.length > 0) {
      hydrateCharsForActiveCard(card, cachedActiveWordSpans);
    }
  }
}

function findActiveLyricIndex(effectiveTime) {
  const data = getSafeLrcData();
  if (!data.length) return -1;
  const t = isFinite(effectiveTime) ? effectiveTime : 0;
  if (t < data[0].time) return -1;
  let lo = 0;
  let hi = data.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t >= data[mid].time) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function syncLyricsRealTime(instantScroll = false, frameNow = 0) {
  const data = getSafeLrcData();
  if (!data.length) return;
  const currentTime = getActivePlaybackCurrentTime();
  const effectiveTime = currentTime + getSafeLrcOffset();
  const aIdx = findActiveLyricIndex(effectiveTime);

  const inSystemPip = document.body.classList.contains('yms-in-pip');
  cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
  const lyricsTabActive = !!cachedLyricsTabEl?.classList.contains('active');
  const allowFullDomUpdate = lyricsTabActive || !!instantScroll;

  if (aIdx !== lastActiveLrcIdx) {
    const prevIdx = lastActiveLrcIdx;
    lastActiveLrcIdx = aIdx;

    const peekCue = resolvePeekCueAtIndex(data, aIdx);
    setPeekLyricState(peekCue.text, peekCue.nextText, peekCue.duration);
    updateYouTubePlayerLyricsDOM(null, { instant: !!instantScroll });
    if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
      const fpipState = typeof window.YMSFloatingPiP.getState === 'function' ? window.YMSFloatingPiP.getState() : null;
      const needsLivePipNotify = inSystemPip || document.hidden || !!(fpipState && fpipState.active);
      if (needsLivePipNotify) {
        setTimeout(() => {
          try {
            if (window.YMSFloatingPiP && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
              window.YMSFloatingPiP.notifyLyricsStateChanged('line');
            }
          } catch (e) {}
        }, 0);
      }
    }

    if (!allowFullDomUpdate) {
      lyricsViewSyncDirty = true;
      if (inSystemPip) ensurePlaybackSyncLoop();
      return;
    }

    lyricsViewSyncDirty = false;
    lrcStack.needsInitialLayout = false;
    cacheWordSpansForLine(aIdx);

    if (!lrcStack.userInteracting && lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
      applyVirtualStackLayout(aIdx, { instant: !!instantScroll, prevIdx, frameNow });
    } else if (lrcStack.userInteracting) {
      const sStart = lrcStack.isWindowed ? Math.max(0, lrcStack.windowStart) : 0;
      const sEnd = lrcStack.isWindowed ? Math.min(cachedLrcCards.length - 1, lrcStack.windowEnd) : (cachedLrcCards.length - 1);
      for (let i = sStart; i <= sEnd; i++) {
        if (cachedLrcCards[i]) cachedLrcCards[i].classList.toggle('active', aIdx >= 0 && i === aIdx);
      }
    }
  } else if ((lyricsViewSyncDirty || lrcStack.needsInitialLayout || lrcStack.metricsDirty) && allowFullDomUpdate) {
    lyricsViewSyncDirty = false;
    lrcStack.needsInitialLayout = false;
    cacheWordSpansForLine(aIdx);
    if (!lrcStack.userInteracting && lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
      const keepGliding = (lrcStack.animRafId !== null || !lrcStack.trackSettled) && !instantScroll;
      if (keepGliding && measureLyricMetrics()) {
        applyVirtualStackLayout(aIdx, { instant: false, prevIdx: aIdx, frameNow });
      } else {
        applyVirtualStackLayout(aIdx, { instant: true, prevIdx: aIdx, frameNow });
      }
    }
  }

  if (!allowFullDomUpdate || lastActiveLrcIdx < 0) return;
  const lineObj = data[lastActiveLrcIdx];
  const nextLineObj = data[lastActiveLrcIdx + 1];
  if (!lineObj) return;

  const lineWords = window.isWordSyncEnabled ? resolveLineWordsForKaraoke(lineObj, nextLineObj) : null;
  if (lineWords && lineWords.length > 0 && cachedActiveWordSpans.length > 0) {
    const useCharWave = cachedActiveCharEntries.length > 0 && cachedActiveWordRanges.length > 0;
    let activeWordIdx = -1;
    for (let w = 0; w < lineWords.length; w++) {
      if (effectiveTime >= lineWords[w].time) activeWordIdx = w;
      else break;
    }

    let wordFillPct = 124;
    let wavePos = -999;
    const lastIdx = lineWords.length - 1;
    const WAVE_CHAR_RADIUS = 4.5;
    const WAVE_WORD_RADIUS = 2.16;

    if (activeWordIdx >= 0) {
      const wStart = lineWords[activeWordIdx].time;
      const wEnd = (activeWordIdx + 1 < lineWords.length)
        ? lineWords[activeWordIdx + 1].time
        : (Number.isFinite(lineWords[activeWordIdx]._synthEnd)
            ? lineWords[activeWordIdx]._synthEnd
            : (nextLineObj ? nextLineObj.time : wStart + 0.65));
      const wDur = Math.max(0.09, wEnd - wStart);
      const rawProg = Math.max(0, Math.min(1, (effectiveTime - wStart) / wDur));
      // Sweep from -24% to +124% so the wide soft-feather edge glides cleanly across the whole word
      wordFillPct = Math.round((-24 + rawProg * 148) * 2) / 2;

      if (useCharWave) {
        const curRange = cachedActiveWordRanges[activeWordIdx];
        if (curRange) {
          let prevLast = null;
          for (let p = activeWordIdx - 1; p >= 0; p--) {
            if (cachedActiveWordRanges[p]) { prevLast = cachedActiveWordRanges[p].lastCenter; break; }
          }
          let nextFirst = null;
          for (let n = activeWordIdx + 1; n <= lastIdx; n++) {
            if (cachedActiveWordRanges[n]) { nextFirst = cachedActiveWordRanges[n].firstCenter; break; }
          }
          const segStart = prevLast !== null ? (prevLast + curRange.firstCenter) * 0.5 : (curRange.firstCenter - 0.6);
          const segEnd = nextFirst !== null ? (curRange.lastCenter + nextFirst) * 0.5 : (curRange.lastCenter + 0.55);
          wavePos = segStart + rawProg * (segEnd - segStart);
          // Smoothly carry the wider wave crest past the final character so the line ends relaxed at 0px
          if (activeWordIdx === lastIdx && rawProg > 0.65) {
            const tailT = (rawProg - 0.65) / 0.35;
            wavePos += tailT * (WAVE_CHAR_RADIUS * 0.96);
          }
        }
      } else {
        if (activeWordIdx === lastIdx && rawProg >= 0.5) {
          const tailT = (rawProg - 0.5) / 0.5;
          wavePos = lastIdx + tailT * WAVE_WORD_RADIUS;
        } else {
          wavePos = activeWordIdx + (rawProg - 0.5);
        }
      }
    } else {
      const lead = lineWords[0].time - effectiveTime;
      if (lead >= 0 && lead < 0.35) {
        if (useCharWave && cachedActiveWordRanges[0]) {
          const firstPos = cachedActiveWordRanges[0].firstCenter;
          wavePos = (firstPos - 0.6) - (lead / 0.35) * (WAVE_CHAR_RADIUS * 0.85);
        } else {
          wavePos = -0.5 - 1.35 * (lead / 0.35);
        }
      }
    }

    const lastWordDone = (activeWordIdx === lastIdx && wordFillPct >= 122);
    const effectiveDoneIdx = lastWordDone ? lineWords.length : activeWordIdx;
    const reducedMotion = document.body.classList.contains('yms-reduced-motion');
    const isLowTier = document.body.classList.contains('perf-tier-low');
    const quantStep = isLowTier ? 12 : 24;
    const qWavePos = (reducedMotion || wavePos < -50) ? -999 : Math.round(wavePos * quantStep) / quantStep;

    if (effectiveDoneIdx === lastRenderedWordIdx && wordFillPct === lastRenderedWordPct && qWavePos === lastRenderedWavePos) return;

    const wordChanged = effectiveDoneIdx !== lastRenderedWordIdx;
    if (wordChanged) {
      for (let wi = 0; wi < cachedActiveWordSpans.length; wi++) {
        const span = cachedActiveWordSpans[wi];
        span.classList.toggle('sung', wi < effectiveDoneIdx);
        span.classList.toggle('active-word', wi === effectiveDoneIdx);
      }
      lastRenderedWordIdx = effectiveDoneIdx;
    }

    if (wordFillPct !== lastRenderedWordPct || wordChanged) {
      lastRenderedWordPct = wordFillPct;
      if (effectiveDoneIdx >= 0 && effectiveDoneIdx < cachedActiveWordSpans.length && cachedActiveWordSpans[effectiveDoneIdx]) {
        cachedActiveWordSpans[effectiveDoneIdx].style.setProperty('--w-prog', `${wordFillPct}%`);
      }
    }

    if (qWavePos !== lastRenderedWavePos) {
      lastRenderedWavePos = qWavePos;
      if (useCharWave) {
        const peakLiftPx = 2.0;
        const peakScale = 0.012;
        for (let ci = 0; ci < cachedActiveCharEntries.length; ci++) {
          const entry = cachedActiveCharEntries[ci];
          const chEl = entry && entry.el;
          if (!chEl) continue;
          const dist = qWavePos < -50 ? WAVE_CHAR_RADIUS : Math.abs(entry.pos - qWavePos);
          if (dist < WAVE_CHAR_RADIUS) {
            const lift = 0.5 * (1 + Math.cos((dist / WAVE_CHAR_RADIUS) * Math.PI));
            const yPx = (-peakLiftPx * lift).toFixed(2);
            const sc = (1 + peakScale * lift).toFixed(4);
            chEl.style.setProperty('--c-lift', `${yPx}px`);
            chEl.style.setProperty('--c-scale', sc);
            entry.zeroed = false;
          } else if (!entry.zeroed) {
            chEl.style.setProperty('--c-lift', '0px');
            chEl.style.setProperty('--c-scale', '1');
            entry.zeroed = true;
          }
        }
      } else {
        for (let wi = 0; wi < cachedActiveWordSpans.length; wi++) {
          const span = cachedActiveWordSpans[wi];
          if (!span) continue;
          const dist = qWavePos < -50 ? WAVE_WORD_RADIUS : Math.abs(wi - qWavePos);
          if (dist < WAVE_WORD_RADIUS) {
            const lift = 0.5 * (1 + Math.cos((dist / WAVE_WORD_RADIUS) * Math.PI));
            const yPx = (-2.0 * lift).toFixed(2);
            const sc = (1 + 0.012 * lift).toFixed(4);
            span.style.setProperty('--w-lift', `${yPx}px`);
            span.style.setProperty('--w-scale', sc);
            span._ymsWaveZero = false;
          } else if (!span._ymsWaveZero) {
            span.style.setProperty('--w-lift', '0px');
            span.style.setProperty('--w-scale', '1');
            span._ymsWaveZero = true;
          }
        }
      }
    }
  }
}

function shouldRunPlaybackSyncLoop() {
  const inSystemPip = document.body.classList.contains('yms-in-pip');
  if (document.hidden && !inSystemPip) return false;
  const isYtActivePlaying = typeof isYouTubePlaybackActiveSafe === 'function' ? isYouTubePlaybackActiveSafe() : false;
  const isNativeLocalPlaying = !!(typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative && window.NativeAudioBridgeState.isPlaying);
  const isPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused) || isNativeLocalPlaying || isYtActivePlaying;
  const onPlayer = document.body.classList.contains('on-player-tab');
  cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
  const onLyrics = !!cachedLyricsTabEl?.classList.contains('active');
  return !!(isPlaying && !window.isSeekScrubbing && (onPlayer || onLyrics || inSystemPip));
}

let _lastLyricsRafRawTs = 0;
let _lyricsRafWarmupFrames = 0;

function stopPlaybackSyncLoop() {
  if (playbackSyncRafId !== null) {
    cancelAnimationFrame(playbackSyncRafId);
    playbackSyncRafId = null;
  }
  lastPlaybackSyncTickTs = 0;
  _lastLyricsRafRawTs = 0;
  _lyricsRafWarmupFrames = 0;
}

function ensurePlaybackSyncLoop() {
  if (!shouldRunPlaybackSyncLoop()) {
    stopPlaybackSyncLoop();
    return;
  }
  if (playbackSyncRafId !== null) return;
  lastPlaybackSyncTickTs = 0;
  _lastLyricsRafRawTs = 0;
  _lyricsRafWarmupFrames = 0;
  playbackSyncRafId = requestAnimationFrame(update120fpsLoop);
}

function update120fpsLoop(now) {
  playbackSyncRafId = null;
  const inSystemPip = document.body.classList.contains('yms-in-pip');
  if (document.hidden && !inSystemPip) {
    _lastLyricsRafRawTs = 0;
    _lyricsRafWarmupFrames = 0;
    return;
  }

  const isYtActivePlaying = typeof isYouTubePlaybackActiveSafe === 'function' ? isYouTubePlaybackActiveSafe() : false;
  const isNativeLocalPlaying = !!(typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative && window.NativeAudioBridgeState.isPlaying);
  const isPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused) || isNativeLocalPlaying || isYtActivePlaying;
  const onPlayer = document.body.classList.contains('on-player-tab');
  cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
  cachedPlayerTabEl = getLyricsDomEl(cachedPlayerTabEl, 'tab-player');
  const onLyrics = !!cachedLyricsTabEl?.classList.contains('active');

  if (!isPlaying || window.isSeekScrubbing || (!onPlayer && !onLyrics && !inSystemPip)) {
    _lastLyricsRafRawTs = 0;
    _lyricsRafWarmupFrames = 0;
    return;
  }

  const frameNow = now || (typeof performance !== 'undefined' ? performance.now() : Date.now());
  if (!inSystemPip && !document.hidden && (onLyrics || onPlayer)) {
    _lyricsRafWarmupFrames++;
    if (_lyricsRafWarmupFrames > 3 && _lastLyricsRafRawTs > 0) {
      const rawGap = frameNow - _lastLyricsRafRawTs;
      if (rawGap > 0 && rawGap < 90 && typeof window.YMSPerf !== 'undefined' && typeof window.YMSPerf.reportRuntimeFrame === 'function') {
        window.YMSPerf.reportRuntimeFrame(rawGap);
      }
    }
    _lastLyricsRafRawTs = frameNow;
  } else {
    _lastLyricsRafRawTs = 0;
    _lyricsRafWarmupFrames = 0;
  }

  const perf = getLyricsPerfConfig();
  const targetFps = onLyrics ? perf.syncFps : (inSystemPip ? Math.min(30, perf.syncFps) : perf.waveformFps);
  const minFrameMs = targetFps >= 60 ? 13.5 : (1000 / targetFps) * 0.92;
  if (minFrameMs > 0 && lastPlaybackSyncTickTs && (frameNow - lastPlaybackSyncTickTs) < minFrameMs) {
    playbackSyncRafId = requestAnimationFrame(update120fpsLoop);
    return;
  }
  lastPlaybackSyncTickTs = frameNow;

  if (onPlayer && !inSystemPip) {
    const activeDur = getActivePlaybackDuration();
    const activeCurr = getActivePlaybackCurrentTime();
    if (activeDur > 0 && typeof updateWaveformProgress === 'function') {
      updateWaveformProgress(activeCurr / activeDur);
    }
  }
  const isYtBelowLyrics = onPlayer && !inSystemPip && document.body.classList.contains('source-youtube') && !cachedPlayerTabEl?.classList.contains('layout-half-vinyl');
  if (getSafeLrcData().length > 0 && (onLyrics || inSystemPip || (onPlayer && cachedPlayerTabEl?.classList.contains('layout-half-vinyl')) || isYtBelowLyrics)) {
    syncLyricsRealTime(false, frameNow);
  }

  playbackSyncRafId = requestAnimationFrame(update120fpsLoop);
}

function toggleLyricAnim(enabled) {
  window.isLyricAnimEnabled = !!enabled;
  if (typeof safeSetStorage === 'function') safeSetStorage('yms_lyric_anim', isSafeLyricAnimEnabled());
  const settingsCb = document.getElementById('toggle-lyric-anim');
  if (settingsCb && settingsCb.checked !== isSafeLyricAnimEnabled()) settingsCb.checked = isSafeLyricAnimEnabled();
  applySpotifyLyricStyleUI(isSafeLyricAnimEnabled());
  lrcStack.metricsDirty = true;
  if (lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
    resumeAutoScroll(true);
    if (window.isWordSyncEnabled) syncLyricsRealTime(true);
  } else {
    lyricsViewSyncDirty = true;
  }
  if (typeof showToast === 'function') {
    showToast(isSafeLyricAnimEnabled() ? 'Spotify Lyric: Bật' : 'Spotify Lyric: Tắt');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function applySpotifyLyricStyleUI(enabled) {
  const vp = document.getElementById('lyrics-view');
  if (vp) vp.classList.toggle('spotify-lyric-mode', !!enabled);
  const pillBtn = document.getElementById('btn-toggle-spotify-lrc');
  const pillIcon = document.getElementById('lrc-mode-pill-icon');
  const pillLabel = document.getElementById('lrc-mode-pill-label');
  if (pillBtn) pillBtn.classList.toggle('active', !!enabled);
  if (pillIcon && !pillIcon.querySelector('svg')) {
    const nextHtml = enabled ? ymsIcon('sparkles', 13) : ymsIcon('lines', 13);
    if (pillIcon.innerHTML !== nextHtml) pillIcon.innerHTML = nextHtml;
  }
  if (pillLabel && pillLabel.innerText !== (enabled ? 'Spotify' : 'Lời thường')) pillLabel.innerText = enabled ? 'Spotify' : 'Lời thường';
}

function updateFontSizeDisplay() {
  const fz = getSafeFontSize();
  document.documentElement.style.setProperty('--lrc-font-size', fz + 'px');
  const el = document.getElementById('font-size-val');
  const txt = fz + 'px';
  if (el && el.innerText !== txt) el.innerText = txt;
}

function changeFontSize(delta) {
  const nextFz = Math.min(32, Math.max(14, getSafeFontSize() + delta));
  if (nextFz === getSafeFontSize()) return;
  window.currentFontSize = nextFz;
  if (typeof safeSetStorage === 'function') safeSetStorage('yms_lrc_fontsize', nextFz);
  updateFontSizeDisplay();
  lrcStack.metricsDirty = true;
  lyricsViewSyncDirty = true;
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
    reflowVirtualStack(true);
  }
  if (typeof vibrate === 'function') vibrate();
}

function updateOffsetDisplayUI(val) {
  const num = Math.round((Number(val) || 0) * 10) / 10;
  const formatted = num === 0 ? '0.0s' : (num > 0 ? '+' : '') + num.toFixed(1) + 's';
  const el = document.getElementById('offset-val');
  if (el && el.innerText !== formatted) el.innerText = formatted;
  const chipVal = document.getElementById('lrc-offset-chip-val');
  if (chipVal && chipVal.innerText !== formatted) chipVal.innerText = formatted;
  const chipBtn = document.getElementById('btn-lrc-quick-settings');
  if (chipBtn) chipBtn.classList.toggle('is-offset-active', num !== 0);
}

function adjustOffset(val) {
  const nextOff = Math.round((getSafeLrcOffset() + val) * 10) / 10;
  window.lrcOffset = nextOff;
  if (typeof safeSetStorage === 'function') safeSetStorage('yms_lrc_offset', nextOff);
  updateOffsetDisplayUI(nextOff);
  syncLyricsRealTime(false);
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('offset');
  }
  if (typeof vibrate === 'function') vibrate();
}

function resetOffset() {
  window.lrcOffset = 0;
  if (typeof safeSetStorage === 'function') safeSetStorage('yms_lrc_offset', 0);
  updateOffsetDisplayUI(0);
  syncLyricsRealTime(false);
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('offset');
  }
  if (typeof vibrate === 'function') vibrate();
}

function formatLyricAnimSpeedLabel(speed) {
  const s = Math.max(0.5, Math.min(2.0, Math.round((Number(speed) || 1) * 20) / 20));
  return (Math.round(s * 100) % 10 === 0 ? s.toFixed(1) : s.toFixed(2)) + 'x';
}

function applyLyricAnimSpeedUI(speed) {
  const s = Math.max(0.5, Math.min(2.0, Math.round((Number(speed) || 1) * 20) / 20));
  if (lrcStack.lastAppliedUiSpeed !== s) {
    lrcStack.lastAppliedUiSpeed = s;
    const vp = lrcStack.viewport || document.getElementById('lyrics-view');
    if (vp && vp.style) {
      const scaleDur = (ms) => Math.max(60, Math.round(ms / s));
      lrcStack.lastCssDurKey = String(s);
      vp.style.setProperty('--lrc-color-dur', `${scaleDur(340)}ms`);
      vp.style.setProperty('--lrc-shadow-dur', `${scaleDur(340)}ms`);
      vp.style.setProperty('--lrc-color-delay', '0ms');
      vp.style.setProperty('--lrc-sub-dur', `${scaleDur(340)}ms`);
      vp.style.setProperty('--lrc-word-op-dur', `${scaleDur(220)}ms`);
      vp.style.setProperty('--lrc-word-tf-dur', `${scaleDur(280)}ms`);
    }
  }
  const slider = document.getElementById('lrc-anim-speed-slider');
  const badge = document.getElementById('lrc-anim-speed-val-badge');
  if (slider && Math.abs(parseFloat(slider.value) - s) > 0.001) {
    slider.value = String(s);
  }
  const label = formatLyricAnimSpeedLabel(s);
  if (badge && badge.innerText !== label) {
    badge.innerText = label;
  }
  if (typeof setSegmentedActive === 'function') {
    setSegmentedActive('seg-lrc-anim-speed', String(Number(s.toFixed(2))));
  }
}

function setLyricAnimSpeed(val, skipPersist) {
  const parsed = parseFloat(val);
  const clamped = isFinite(parsed)
    ? Math.max(0.5, Math.min(2.0, Math.round(parsed * 20) / 20))
    : 1.0;
  const changed = window.lyricAnimSpeed !== clamped;
  window.lyricAnimSpeed = clamped;
  if (!skipPersist && typeof safeSetStorage === 'function') {
    safeSetStorage('yms_lrc_anim_speed', String(clamped));
  }
  applyLyricAnimSpeedUI(clamped);
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function initLyricsEngine() {
  initLyricScrollController();
  updateFontSizeDisplay();
  applyLyricAnimSpeedUI(getSafeLyricAnimSpeed());
  applySpotifyLyricStyleUI(isSafeLyricAnimEnabled());
  applyYouTubeLyricsStyleUI();
  updateTranslationButtonsUI();
  updateWordSyncButtonsUI();
  updateOffsetDisplayUI(getSafeLrcOffset());
  if (!peekMarqueeResizeBound && typeof window !== 'undefined' && window.addEventListener) {
    peekMarqueeResizeBound = true;
    window.addEventListener('resize', () => {
      if (peekMarqueeResizeRaf !== null) cancelAnimationFrame(peekMarqueeResizeRaf);
      peekMarqueeResizeRaf = requestAnimationFrame(() => {
        peekMarqueeResizeRaf = null;
        refreshPeekLyricMarquee();
        refreshYouTubePlayerLyrics(true);
      });
    });
  }
  refreshPeekLyricMarquee();
  refreshYouTubePlayerLyrics(true);
  ensurePlaybackSyncLoop();
}

window.initLyricsEngine = initLyricsEngine;
window.cleanupLyricsEngine = cleanupLyricsEngine;
window.onLyricsTabDeactivated = onLyricsTabDeactivated;
window.toggleWordByWordSync = toggleWordByWordSync;
window.setWordSyncGranularity = setWordSyncGranularity;
window.updateWordSyncButtonsUI = updateWordSyncButtonsUI;
window.setLyricAnimSpeed = setLyricAnimSpeed;
window.applyLyricAnimSpeedUI = applyLyricAnimSpeedUI;
window.setPeekLyricState = setPeekLyricState;
window.setPeekLyricText = setPeekLyricText;
window.refreshPeekLyricMarquee = refreshPeekLyricMarquee;
window.refreshYouTubePlayerLyrics = refreshYouTubePlayerLyrics;
window.applyYouTubeLyricsStyleUI = applyYouTubeLyricsStyleUI;
window.setYouTubeLyricsAlign = setYouTubeLyricsAlign;
window.setYouTubeLyricsOffsetX = setYouTubeLyricsOffsetX;
window.setYouTubeLyricsOffsetY = setYouTubeLyricsOffsetY;
window.setYouTubeLyricsFontSize = setYouTubeLyricsFontSize;
window.syncLyricsRealTime = syncLyricsRealTime;
window.resumeAutoScroll = resumeAutoScroll;
