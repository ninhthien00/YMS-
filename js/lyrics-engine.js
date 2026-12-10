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

let cachedLrcCards = [];
let cachedActiveWordSpans = [];

if (typeof window.isWordSyncEnabled !== 'boolean') {
  const savedWordSync = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_word_sync', 'true') : 'true';
  window.isWordSyncEnabled = savedWordSync !== 'false';
}

const lrcStack = {
  viewport: null,
  track: null,
  pill: null,
  vpHeight: 0,
  lineGap: 14,
  metrics: [],
  positions: [],
  animState: [],
  metricsDirty: true,
  isScrubbing: false,
  userInteracting: false,
  manualOffsetY: 0,
  startManualOffsetY: 0,
  startClientY: 0,
  activePointerId: null,
  scrubMoved: false,
  scrubRafId: null,
  resumeTimer: null,
  resizeObserver: null,
  cleanupBound: false,
  windowStart: 0,
  windowEnd: -1,
  isWindowed: false
};

let lastActiveLrcIdx = -1;
let lastActiveLrcSwitchMs = 0;
let lastRenderedWordIdx = -1;
let lastRenderedWordPct = -1;
let lyricsViewSyncDirty = false;
let playbackSyncRafId = null;
let lastPlaybackSyncTickTs = 0;

let cachedLyricsTabEl = null;
let cachedPlayerTabEl = null;
let cachedPeekTextEl = null;
let cachedPeekNextEl = null;
let cachedPeekGhostEl = null;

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
      blurWindow: 6,
      syncFps: 60,
      waveformFps: 60,
      windowRadius: 28
    };
  }
  return {
    blurEnabled: perf.lyricsBlurEnabled !== false,
    blurWindow: typeof perf.lyricsBlurWindow === 'number' ? perf.lyricsBlurWindow : 6,
    syncFps: Number(perf.lyricsSyncFps) || 60,
    waveformFps: Number(perf.waveformTargetFps) || 60,
    windowRadius: Math.max(10, Number(perf.lyricsDomWindowRadius) || 28)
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

function setPeekLyricState(txt, nextTxt = '') {
  cachedPeekTextEl = getLyricsDomEl(cachedPeekTextEl, 'hv-lyric-peek-text');
  cachedPeekNextEl = getLyricsDomEl(cachedPeekNextEl, 'hv-lyric-peek-next');
  cachedPeekGhostEl = getLyricsDomEl(cachedPeekGhostEl, 'hv-lyric-peek-ghost');
  const el = cachedPeekTextEl;
  const nextEl = cachedPeekNextEl;
  const ghostEl = cachedPeekGhostEl;
  const curStr = String(txt || '');
  const nxtStr = String(nextTxt || '');

  if (nextEl && nextEl.textContent !== nxtStr) {
    nextEl.textContent = nxtStr;
    nextEl.style.display = nxtStr ? '' : 'none';
  }
  if (!el) return;
  const prevStr = el.textContent || '';
  if (prevStr === curStr) return;
  el.textContent = curStr;

  const inSystemPip = document.body.classList.contains('yms-in-pip');
  cachedPlayerTabEl = getLyricsDomEl(cachedPlayerTabEl, 'tab-player');
  const tabPlayer = cachedPlayerTabEl;
  const isHalfVinylVisible = !inSystemPip && !document.hidden && tabPlayer && tabPlayer.classList.contains('active') && tabPlayer.classList.contains('layout-half-vinyl');
  if (!inSystemPip && !isHalfVinylVisible) return;

  if (peekGhostTimer !== null) {
    clearTimeout(peekGhostTimer);
    peekGhostTimer = null;
  }

  el.classList.remove('lyric-enter');
  if (nextEl) nextEl.classList.remove('lyric-enter');
  if (ghostEl) {
    ghostEl.classList.remove('lyric-leave');
    if (isHalfVinylVisible && prevStr && prevStr !== curStr) {
      ghostEl.textContent = prevStr;
    } else {
      ghostEl.textContent = '';
    }
  }

  void el.offsetWidth;

  el.classList.add('lyric-enter');
  if (nextEl && nxtStr) nextEl.classList.add('lyric-enter');
  if (ghostEl && isHalfVinylVisible && ghostEl.textContent) {
    ghostEl.classList.add('lyric-leave');
    peekGhostTimer = setTimeout(() => {
      peekGhostTimer = null;
      ghostEl.classList.remove('lyric-leave');
      ghostEl.textContent = '';
    }, 540);
  }
}

function setPeekLyricText(txt) {
  setPeekLyricState(txt, '');
}

async function fetchLyrics(song, targetToken = playbackToken) {
  const activeToken = targetToken;
  if (activeToken !== playbackToken || !song) return;

  if (activeLyricsAbortCtrl) {
    try { activeLyricsAbortCtrl.abort(); } catch (e) {}
  }
  if (activeTranslateAbortCtrl) {
    try { activeTranslateAbortCtrl.abort(); } catch (e) {}
    window.activeTranslateAbortCtrl = null;
  }
  inFlightTranslationGuard = null;

  resetLyricScrollController();

  const trackMain = document.getElementById('lyrics-track');
  if (trackMain) {
    trackMain.innerHTML = '<div class="lrc-line-card lyric-line active" style="transform:translate3d(0,37%,0);top:37%;opacity:1;"><div class="lrc-line">Đang tải lời bài hát...</div></div>';
  }
  setPeekLyricState('Đang tải lời bài hát...', '');
  window.lrcData = [];
  window.ymsLyricsLoadState = 'loading';
  window.ymsLyricsOwnerToken = activeToken;
  cachedLrcCards = [];
  cachedActiveWordSpans = [];
  lastActiveLrcIdx = -1;
  lastActiveLrcSwitchMs = 0;
  lyricsViewSyncDirty = false;
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('loading');
  }

  const cacheKey = getLyricsCacheKey(song);

  if (song.lrcText) {
    window.lrcData = parseLyricsText(song.lrcText);
    if (lrcData.length > 0) { renderLyricsView(lrcData, activeToken); return; }
  }

  if (!song.lrcText && song.hasLrc && song.key) {
    const dbLrc = await getSongLrcFromDB(song.key);
    if (activeToken !== playbackToken) return;
    if (dbLrc) {
      window.lrcData = parseLyricsText(dbLrc);
      if (lrcData.length > 0) { renderLyricsView(lrcData, activeToken); return; }
    }
  }

  if (!lrcData.length && song.lrcUri && typeof window.YMSNative !== 'undefined' && typeof window.YMSNative.getTrackLyrics === 'function') {
    try {
      const nativeLrcRes = await window.YMSNative.getTrackLyrics({ lrcUri: song.lrcUri, uri: song.uri });
      if (activeToken !== playbackToken) return;
      if (nativeLrcRes && nativeLrcRes.success && nativeLrcRes.lrcText) {
        window.lrcData = parseLyricsText(nativeLrcRes.lrcText);
        if (lrcData.length > 0) {
          song.hasLrc = true;
          if (cacheKey) saveCachedLyricsToDB(cacheKey, lrcData, { title: song.title, artist: song.artist || '' });
          renderLyricsView(lrcData, activeToken);
          return;
        }
      }
    } catch (e) {}
  }

  let cached = await getCachedLyricsFromDB(cacheKey);
  if (activeToken !== playbackToken) return;
  if (!cached && song.fileName && song.fileName !== cacheKey) {
    const legacyCached = await getCachedLyricsFromDB(song.fileName);
    if (activeToken !== playbackToken) return;
    if (legacyCached && Array.isArray(legacyCached.data) && legacyCached.data.length > 0) {
      if (!legacyCached.meta || !legacyCached.meta.title || legacyCached.meta.title === song.title) {
        cached = legacyCached;
      }
    }
  }
  if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
    window.lrcData = cached.data;
    renderLyricsView(lrcData, activeToken);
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
      if (activeToken !== playbackToken) return;
      if (res && res.ok) {
        const data = await res.json();
        if (activeToken !== playbackToken) return;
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
          if (lrcData.length > 0 && cacheKey) {
            lyricsMissCache.delete(cacheKey);
            saveCachedLyricsToDB(cacheKey, lrcData, { title: song.title, artist: song.artist || '' });
          }
        }
      }
      if (!lrcData.length && cacheKey && activeToken === playbackToken) {
        if (lyricsMissCache.size >= LYRICS_MISS_CACHE_MAX) {
          const firstKey = lyricsMissCache.keys().next().value;
          if (firstKey !== undefined) lyricsMissCache.delete(firstKey);
        }
        lyricsMissCache.set(cacheKey, Date.now());
      }
    } catch (e) {
    } finally {
      timed.cleanup();
      if (activeLyricsAbortCtrl === reqCtrl) window.activeLyricsAbortCtrl = null;
    }
  }
  if (activeToken !== playbackToken) return;
  renderLyricsView(lrcData, activeToken);
}

/* ==========================================
   TRANSLATION ENGINE
   ========================================== */
function updateTranslationButtonsUI() {
  const btn = document.getElementById('btn-trans-lrc');
  const cb = document.getElementById('toggle-auto-trans');
  if (btn) btn.classList.toggle('active', isTranslationEnabled);
  if (cb) cb.checked = isTranslationEnabled;
}

function setAutoTranslate(enabled) {
  window.isTranslationEnabled = !!enabled;
  safeSetStorage('yms_trans_enabled', isTranslationEnabled);
  updateTranslationButtonsUI();
  if (isTranslationEnabled) {
    translateLyricsToVietnamese(playbackToken);
  } else {
    if (activeTranslateAbortCtrl) {
      try { activeTranslateAbortCtrl.abort(); } catch (e) {}
      window.activeTranslateAbortCtrl = null;
    }
    inFlightTranslationGuard = null;
    for (let i = 0; i < cachedLrcCards.length; i++) {
      const sub = cachedLrcCards[i] ? cachedLrcCards[i].querySelector('.lrc-sub-trans') : null;
      if (sub) sub.classList.remove('visible');
    }
    lrcStack.metricsDirty = true;
    requestAnimationFrame(() => reflowVirtualStack(true));
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  vibrate();
}

function toggleTranslation() {
  setAutoTranslate(!isTranslationEnabled);
  showToast(isTranslationEnabled ? 'Đã bật dịch lời tiếng Việt' : 'Đã tắt dịch lời');
}

function applyTranslatedDom(idx, text) {
  if (cachedLrcCards[idx]) {
    const sub = cachedLrcCards[idx].querySelector('.lrc-sub-trans');
    if (sub) {
      if (sub.textContent !== text) sub.textContent = text;
      sub.classList.add('visible');
      lrcStack.metricsDirty = true;
    }
  }
}

async function translateLyricsToVietnamese(targetToken = playbackToken) {
  const activeToken = targetToken;
  if (!lrcData.length || !isTranslationEnabled || activeToken !== playbackToken) return;
  const ytActive = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube')
    ? (typeof YouTubeEngine !== 'undefined' ? YouTubeEngine.getCurrentTrack() : null)
    : null;
  const activeLocal = (!ytActive && curIndex !== -1 && allSongs[curIndex]) ? allSongs[curIndex] : null;
  const songKey = ytActive ? `yt_${ytActive.videoId}` : (activeLocal ? getLyricsCacheKey(activeLocal) : '');
  const guardKey = `${activeToken}:${songKey}`;
  if (inFlightTranslationGuard === guardKey) return;
  inFlightTranslationGuard = guardKey;

  if (activeTranslateAbortCtrl) {
    try { activeTranslateAbortCtrl.abort(); } catch (e) {}
  }
  const transCtrl = new AbortController();
  window.activeTranslateAbortCtrl = transCtrl;

  const batchSize = 12;
  let updatedAny = false;
  let showedCachedSub = false;

  try {
    for (let start = 0; start < lrcData.length; start += batchSize) {
      if (!isTranslationEnabled || activeToken !== playbackToken) return;
      const batch = lrcData.slice(start, start + batchSize);
      const uncachedIndices = [];
      const textsToTranslate = [];

      batch.forEach((item, offset) => {
        const idx = start + offset;
        if (item.translatedText) {
          applyTranslatedDom(idx, item.translatedText);
          showedCachedSub = true;
        } else if (item.text) {
          uncachedIndices.push(idx);
          textsToTranslate.push(item.text);
        }
      });

      if (textsToTranslate.length > 0 && navigator.onLine) {
        const timed = createTimedAbortSignal(transCtrl, 9000);
        try {
          const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t&q=${encodeURIComponent(textsToTranslate.join('\n'))}`;
          const res = await fetch(url, { signal: timed.signal });
          if (!isTranslationEnabled || activeToken !== playbackToken) return;
          if (!res || !res.ok) continue;
          const data = await res.json();
          if (!isTranslationEnabled || activeToken !== playbackToken) return;
          if (!Array.isArray(data) || !Array.isArray(data[0])) continue;
          const splitLines = data[0].map(seg => (seg && seg[0]) ? seg[0] : '').join('').split('\n');
          uncachedIndices.forEach((realIdx, k) => {
            const transLine = (splitLines[k] || '').trim();
            if (transLine && lrcData[realIdx]) {
              lrcData[realIdx].translatedText = transLine;
              applyTranslatedDom(realIdx, transLine);
              updatedAny = true;
            }
          });
        } catch (e) {
        } finally {
          timed.cleanup();
        }
      }
    }
    if (updatedAny && songKey && activeToken === playbackToken) {
      saveCachedLyricsToDB(songKey, lrcData, activeLocal ? { title: activeLocal.title, artist: activeLocal.artist } : null);
    }
    if ((updatedAny || showedCachedSub) && activeToken === playbackToken) {
      lrcStack.metricsDirty = true;
      if (document.getElementById('tab-lyrics')?.classList.contains('active')) {
        requestAnimationFrame(() => reflowVirtualStack(true));
      }
    }
  } finally {
    if (inFlightTranslationGuard === guardKey) inFlightTranslationGuard = null;
    if (activeTranslateAbortCtrl === transCtrl) window.activeTranslateAbortCtrl = null;
  }
}

/* ==========================================
   RENDER & OPTIONAL WORD-BY-WORD SYNC
   ========================================== */
function buildWordKaraokeHtml(words) {
  return words.map((w, wi) => {
    const raw = w.text;
    const match = raw.match(/^(\s*)(.*?)(\s*)$/);
    const leadSpace = match ? match[1] : '';
    const core = match ? match[2] : raw;
    const trailSpace = match ? match[3] : '';
    const spanHtml = core ? `<span class="lrc-word" data-w-idx="${wi}">${escapeHtml(core)}</span>` : '';
    return `${leadSpace}${spanHtml}${trailSpace}`;
  }).join('');
}

function isInstrumentalLyricText(txt) {
  const t = (txt || '').trim();
  return !t || /^[♪♫•·\.\-~\s]+$/.test(t);
}

function updateWordSyncButtonsUI() {
  const cb = document.getElementById('toggle-word-sync');
  if (cb) cb.checked = !!window.isWordSyncEnabled;
}

function toggleWordByWordSync(enabled) {
  window.isWordSyncEnabled = !!enabled;
  if (typeof safeSetStorage === 'function') {
    safeSetStorage('yms_word_sync', window.isWordSyncEnabled);
  }
  updateWordSyncButtonsUI();
  if (Array.isArray(window.lrcData) && window.lrcData.length > 0) {
    renderLyricsView(window.lrcData, playbackToken);
  }
  if (typeof showToast === 'function') {
    showToast(window.isWordSyncEnabled ? 'Đã bật đồng bộ từng từ (Word-by-Word)' : 'Đã chuyển sang đồng bộ theo câu');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function renderLyricsView(data, activeToken = playbackToken) {
  if (activeToken !== playbackToken) return;
  window.ymsLyricsOwnerToken = activeToken;
  window.ymsLyricsLoadState = (Array.isArray(data) && data.length > 0) ? 'loaded' : 'empty';
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged(ymsLyricsLoadState);
  }
  const trackMain = document.getElementById('lyrics-track');
  if (!trackMain) return;

  initLyricScrollController();
  resetLyricScrollController();
  trackMain.innerHTML = '';
  cachedLrcCards = [];
  cachedActiveWordSpans = [];
  lrcStack.metrics = [];
  lrcStack.positions = [];
  lrcStack.animState = [];
  lrcStack.metricsDirty = true;
  lastActiveLrcIdx = -1;
  lastActiveLrcSwitchMs = 0;
  lastRenderedWordIdx = -1;
  lastRenderedWordPct = -1;
  lyricsViewSyncDirty = false;

  if (!data || !data.length) {
    const msg = navigator.onLine ? 'Không tìm thấy lời cho bài hát này' : 'Ngoại tuyến — Chưa có lời được lưu sẵn';
    trackMain.innerHTML = `<div class="lrc-line-card lyric-line active" style="transform:translate3d(0,0,0);top:37%;opacity:1;"><div class="lrc-line">${msg}</div></div>`;
    setPeekLyricState(msg, '');
    return;
  }

  setPeekLyricState(data[0].text, data[1]?.text || '');

  const allowWordMode = !!window.isWordSyncEnabled;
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

  if (lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
    syncLyricsRealTime(true);
    if (isTranslationEnabled) translateLyricsToVietnamese(activeToken);
  } else {
    syncLyricsRealTime(true);
    requestAnimationFrame(() => {
      if (activeToken !== playbackToken) return;
      if (isTranslationEnabled) translateLyricsToVietnamese(activeToken);
    });
  }
}

/* ============================================================
   VIRTUAL TRANSFORM STACK: DYNAMIC Y-ACCUMULATION & PHYSICS
   ============================================================ */
function computeLineGap() {
  const fz = (typeof window.currentFontSize === 'number' && isFinite(window.currentFontSize)) ? window.currentFontSize : 20;
  return Math.round(Math.max(12, Math.min(22, fz * 0.72)));
}

function estimateUnmountedCardHeight(idx, fz, vpWidth) {
  const item = lrcData[idx];
  const txtLen = item && item.text ? item.text.length : 18;
  const usableW = Math.max(220, (vpWidth || 320) - 44);
  const avgCharPx = fz * 0.54;
  const charsPerLine = Math.max(14, Math.floor(usableW / avgCharPx));
  const wrappedLines = Math.max(1, Math.min(4, Math.ceil(txtLen / charsPerLine)));
  const mainH = Math.round(wrappedLines * fz * 1.44 + 20);
  const hasTrans = !!(item && item.translatedText && isTranslationEnabled);
  return mainH + (hasTrans ? Math.round(fz * 1.1 + 5) : 0);
}

function ensureLyricCard(i) {
  if (cachedLrcCards[i]) return cachedLrcCards[i];
  const item = lrcData[i];
  if (!item) return null;
  const card = document.createElement('div');
  card.className = i === 0 ? 'lrc-line-card lyric-line active' : 'lrc-line-card lyric-line';
  card.dataset.lrcIdx = String(i);
  const allowWordMode = !!lrcStack.allowWordMode;
  const hasWords = allowWordMode && Array.isArray(item.words) && item.words.length > 0;
  const isInterlude = !hasWords && isInstrumentalLyricText(item.text);
  const lineHtml = hasWords
    ? buildWordKaraokeHtml(item.words)
    : (isInterlude
        ? `<span class="lrc-interlude-dots" aria-label="Nhạc dạo"><span></span><span></span><span></span></span>`
        : escapeHtml(item.text));

  card.innerHTML = `<div class="lrc-line">${lineHtml}</div><div class="lrc-sub-trans ${item.translatedText && isTranslationEnabled ? 'visible' : ''}">${escapeHtml(item.translatedText || '')}</div>`;
  cachedLrcCards[i] = card;
  return card;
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
  const fz = (typeof window.currentFontSize === 'number' && isFinite(window.currentFontSize)) ? window.currentFontSize : 20;

  // Measure ONLY currently attached cards in one DOM read pass; analytically estimate unmounted cards
  const nextMetrics = new Array(len);
  for (let i = 0; i < len; i++) {
    const card = cachedLrcCards[i];
    if (card && track && card.parentNode === track) {
      const h = card.offsetHeight;
      nextMetrics[i] = { height: h > 0 ? h : 44, measured: true };
    } else {
      nextMetrics[i] = { height: estimateUnmountedCardHeight(i, fz, vpW), measured: false };
    }
  }

  lrcStack.metrics = nextMetrics;
  lrcStack.metricsDirty = false;
  return true;
}

function computePositionsForAnchor(anchorIdx) {
  const len = cachedLrcCards.length;
  if (!len || lrcStack.vpHeight <= 0 || lrcStack.metrics.length !== len) return false;

  const safeIdx = Math.max(0, Math.min(len - 1, anchorIdx));
  const gap = lrcStack.lineGap;
  const metrics = lrcStack.metrics;
  const positions = lrcStack.positions.length === len ? lrcStack.positions : new Array(len);

  // Anchor at 37% of viewport height
  positions[safeIdx] = Math.round(lrcStack.vpHeight * 0.37);

  // Accumulate downward: prevY + prevHeight + lineGap
  for (let i = safeIdx + 1; i < len; i++) {
    positions[i] = positions[i - 1] + metrics[i - 1].height + gap;
  }

  // Accumulate upward: nextY - currentHeight - lineGap
  for (let i = safeIdx - 1; i >= 0; i--) {
    positions[i] = positions[i + 1] - metrics[i].height - gap;
  }

  lrcStack.positions = positions;
  return true;
}

function getFocusVisualProfile(absDist) {
  switch (absDist) {
    case 0: return { opacity: 1, blur: 0 };
    case 1: return { opacity: 0.56, blur: 0.6 };
    case 2: return { opacity: 0.34, blur: 1.4 };
    case 3: return { opacity: 0.22, blur: 2.2 };
    case 4: return { opacity: 0.15, blur: 2.9 };
    case 5: return { opacity: 0.11, blur: 3.5 };
    case 6: return { opacity: 0.08, blur: 4.0 };
    default: return { opacity: 0.06, blur: 0 };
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

function getCurrentAnalyticalY(idx, nowMs, fallbackY) {
  const st = lrcStack.animState[idx];
  if (!st) return fallbackY;
  if (st.moveDur <= 0 || nowMs >= st.endMs) return st.targetY;
  if (nowMs <= st.startMs + st.moveDelay) return st.startY;
  const elapsed = nowMs - (st.startMs + st.moveDelay);
  const p = sampleFluidEaseOut(elapsed / st.moveDur);
  return st.startY + (st.targetY - st.startY) * p;
}

function syncMountedLyricWindow(centerIdx, winRadius) {
  const track = lrcStack.track;
  const len = cachedLrcCards.length;
  if (!track || !len) return { start: 0, end: -1 };

  const start = (len <= winRadius * 2 + 8) ? 0 : Math.max(0, centerIdx - winRadius);
  const end = (len <= winRadius * 2 + 8) ? (len - 1) : Math.min(len - 1, centerIdx + winRadius);
  lrcStack.isWindowed = !(start === 0 && end === len - 1);

  if (lrcStack.isWindowed) {
    for (let i = 0; i < len; i++) {
      if (i >= start && i <= end) continue;
      const card = cachedLrcCards[i];
      if (card && card.parentNode === track) {
        card.style.willChange = 'auto';
        card.style.filter = 'none';
        track.removeChild(card);
      }
    }
  }

  const frag = document.createDocumentFragment();
  const newlyAppended = [];
  const positions = lrcStack.positions;
  for (let i = start; i <= end; i++) {
    const card = ensureLyricCard(i);
    if (card && card.parentNode !== track) {
      const y = (positions && positions[i] !== undefined) ? positions[i] : 0;
      card.style.transitionDelay = '0ms, 0ms, 0ms';
      card.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
      frag.appendChild(card);
      newlyAppended.push(i);
    }
  }
  if (newlyAppended.length) {
    track.appendChild(frag);
    let heightChanged = false;
    const metrics = lrcStack.metrics;
    for (let k = 0; k < newlyAppended.length; k++) {
      const idx = newlyAppended[k];
      if (metrics[idx] && !metrics[idx].measured && cachedLrcCards[idx]) {
        const realH = cachedLrcCards[idx].offsetHeight;
        if (realH > 0) {
          if (Math.abs(realH - metrics[idx].height) >= 1) heightChanged = true;
          metrics[idx].height = realH;
          metrics[idx].measured = true;
        }
      }
    }
    if (heightChanged) {
      computePositionsForAnchor(centerIdx);
    }
  }

  lrcStack.windowStart = start;
  lrcStack.windowEnd = end;
  return { start, end };
}

function applyVirtualStackLayout(activeIdx, opts = {}) {
  const vp = lrcStack.viewport;
  const len = cachedLrcCards.length;
  if (!vp || !len) return;

  if (lrcStack.metricsDirty || lrcStack.metrics.length !== len || lrcStack.vpHeight <= 0) {
    if (!measureLyricMetrics()) return;
  }

  const safeActive = Math.max(0, Math.min(len - 1, activeIdx));
  if (!computePositionsForAnchor(safeActive)) return;

  const perf = getLyricsPerfConfig();
  const win = syncMountedLyricWindow(safeActive, perf.windowRadius);

  const instant = !!opts.instant;
  const prevIdx = typeof opts.prevIdx === 'number' ? opts.prevIdx : -1;
  const stepDelta = prevIdx >= 0 ? (safeActive - prevIdx) : 0;
  const isFastSeek = !instant && (prevIdx < 0 || Math.abs(stepDelta) > 1);

  const moveDurMs = instant ? 0 : (isFastSeek ? 380 : 800);
  const opacityDurMs = instant ? 0 : (isFastSeek ? 280 : 430);
  const blurDurMs = instant ? 0 : (isFastSeek ? 260 : 400);

  vp.style.setProperty('--lrc-move-dur', `${isFastSeek ? 380 : 800}ms`);
  vp.style.setProperty('--lrc-opacity-dur', `${isFastSeek ? 280 : 430}ms`);
  vp.style.setProperty('--lrc-blur-dur', `${isFastSeek ? 260 : 400}ms`);

  if (instant) {
    vp.classList.add('is-instant-snap');
  }

  const nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const vpH = lrcStack.vpHeight;
  const positions = lrcStack.positions;
  const metrics = lrcStack.metrics;
  if (lrcStack.animState.length !== len) {
    lrcStack.animState = new Array(len);
  }

  const STAGGER_STEP_MS = 54;
  const STAGGER_MAX_MS = 680;

  for (let i = win.start; i <= win.end; i++) {
    const card = cachedLrcCards[i];
    const y = positions[i];
    const h = metrics[i].height;
    const dist = i - safeActive;
    const absDist = Math.abs(dist);
    const inViewport = (y + h >= -160) && (y <= vpH + 160);
    const withinBlurWindow = perf.blurEnabled && absDist <= perf.blurWindow;
    const withinFocusWindow = absDist <= 6;

    const prevAnim = lrcStack.animState[i];
    const currentY = getCurrentAnalyticalY(i, nowMs, y);
    const isMovingInFlight = !!(prevAnim && prevAnim.moveDur > 0 && nowMs > (prevAnim.startMs + prevAnim.moveDelay) && nowMs < prevAnim.endMs);

    let moveDelay = 0;
    if (!instant && !isFastSeek) {
      if (stepDelta === 1) {
        if (i !== safeActive && i !== prevIdx && dist >= 1) {
          const d = dist - 1;
          moveDelay = Math.min(STAGGER_MAX_MS, Math.max(0, (d + 1) * STAGGER_STEP_MS));
        }
      } else if (stepDelta === -1) {
        if (i !== safeActive && i !== prevIdx && dist >= 2) {
          const d = dist - 2;
          moveDelay = Math.min(STAGGER_MAX_MS, Math.max(0, (d + 1) * STAGGER_STEP_MS));
        }
      }
      if (isMovingInFlight && moveDelay > 0) {
        moveDelay = Math.min(moveDelay, Math.min(96, absDist * 18));
      }
    }

    let opDelay = 0;
    let blurDelay = 0;
    if (!instant) {
      if (isFastSeek) {
        opDelay = (i === safeActive) ? 25 : 0;
        blurDelay = (i === safeActive) ? 20 : 0;
      } else if (i === safeActive) {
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

    lrcStack.animState[i] = {
      startY: instant ? y : currentY,
      targetY: y,
      startMs: nowMs,
      moveDelay,
      moveDur: moveDurMs,
      endMs: nowMs + moveDelay + moveDurMs
    };

    card.classList.toggle('active', dist === 0);
    card.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
    card.style.transitionDelay = `${moveDelay}ms, ${opDelay}ms, ${blurDelay}ms`;

    if (!inViewport) {
      card.style.visibility = 'hidden';
      card.style.filter = 'none';
      card.style.willChange = 'auto';
    } else if (!withinFocusWindow) {
      card.style.visibility = 'visible';
      card.style.opacity = '0.07';
      card.style.filter = 'none';
      card.style.willChange = 'auto';
    } else {
      const prof = getFocusVisualProfile(absDist);
      card.style.visibility = 'visible';
      card.style.opacity = String(prof.opacity);
      if (withinBlurWindow && prof.blur > 0) {
        card.style.filter = `blur(${prof.blur}px)`;
        card.style.willChange = 'transform, opacity';
      } else {
        card.style.filter = 'none';
        card.style.willChange = (!instant && absDist <= 4 && perf.blurEnabled) ? 'transform, opacity' : 'auto';
      }
    }
  }

  if (instant) {
    void vp.offsetHeight;
    vp.classList.remove('is-instant-snap');
  }
}

function clampManualOffsetY(rawOffset, activeIdx) {
  const len = cachedLrcCards.length;
  if (!len || lrcStack.positions.length !== len) return 0;
  const safeActive = Math.max(0, Math.min(len - 1, activeIdx));
  const anchorY = lrcStack.positions[safeActive];
  const minOffset = anchorY - lrcStack.positions[len - 1];
  const maxOffset = anchorY - lrcStack.positions[0];
  if (rawOffset < minOffset) return minOffset + (rawOffset - minOffset) * 0.25;
  if (rawOffset > maxOffset) return maxOffset + (rawOffset - maxOffset) * 0.25;
  return rawOffset;
}

function hardClampManualOffsetY(rawOffset, activeIdx) {
  const len = cachedLrcCards.length;
  if (!len || lrcStack.positions.length !== len) return 0;
  const safeActive = Math.max(0, Math.min(len - 1, activeIdx));
  const anchorY = lrcStack.positions[safeActive];
  const minOffset = anchorY - lrcStack.positions[len - 1];
  const maxOffset = anchorY - lrcStack.positions[0];
  return Math.max(minOffset, Math.min(maxOffset, rawOffset));
}

function renderScrubFrame() {
  lrcStack.scrubRafId = null;
  const vp = lrcStack.viewport;
  const len = cachedLrcCards.length;
  if (!vp || !len || lrcStack.positions.length !== len || lrcStack.vpHeight <= 0) return;

  const vpH = lrcStack.vpHeight;
  const activeIdx = Math.max(0, Math.min(len - 1, lastActiveLrcIdx));
  const anchorHeight = lrcStack.metrics[activeIdx]?.height || 44;
  const anchorCenterY = Math.round(vpH * 0.37) + anchorHeight * 0.5;
  const offset = lrcStack.manualOffsetY;

  let focusApproxIdx = activeIdx;
  let bestDist = Infinity;
  for (let i = 0; i < len; i++) {
    const cY = lrcStack.positions[i] + offset + lrcStack.metrics[i].height * 0.5;
    const d = Math.abs(cY - anchorCenterY);
    if (d < bestDist) {
      bestDist = d;
      focusApproxIdx = i;
    }
  }

  const perf = getLyricsPerfConfig();
  const win = syncMountedLyricWindow(focusApproxIdx, perf.windowRadius);

  for (let i = win.start; i <= win.end; i++) {
    const card = cachedLrcCards[i];
    const h = lrcStack.metrics[i].height;
    const y = lrcStack.positions[i] + offset;
    const inViewport = (y + h >= -48) && (y <= vpH + 48);
    const absScrollDist = Math.abs(i - focusApproxIdx);
    const withinBudget = absScrollDist <= 6;

    card.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;

    if (!inViewport) {
      card.style.visibility = 'hidden';
      card.style.filter = 'none';
      card.style.willChange = 'auto';
      continue;
    }

    const lineCenterY = y + h * 0.5;
    const distFromAnchor = Math.abs(lineCenterY - anchorCenterY);
    const stepPitch = Math.max(42, anchorHeight + lrcStack.lineGap);
    const distSteps = distFromAnchor / stepPitch;

    if (!withinBudget) {
      card.style.visibility = 'visible';
      card.style.opacity = '0.07';
      card.style.filter = 'none';
      card.style.willChange = 'auto';
    } else {
      const op = Math.max(0.14, 1 - Math.pow(Math.min(1, distSteps / 4.2), 0.78) * 0.84);
      card.style.visibility = 'visible';
      card.style.opacity = op.toFixed(3);
      if (perf.blurEnabled && absScrollDist <= perf.blurWindow) {
        const blur = distSteps < 0.35 ? 0 : Math.min(3.8, (distSteps - 0.35) * 0.72);
        card.style.filter = blur === 0 ? 'blur(0px)' : `blur(${blur.toFixed(2)}px)`;
        card.style.willChange = 'transform, opacity, filter';
      } else {
        card.style.filter = 'none';
        card.style.willChange = perf.blurEnabled ? 'transform, opacity' : 'auto';
      }
    }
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
    computePositionsForAnchor(Math.max(0, lastActiveLrcIdx));
    lrcStack.manualOffsetY = hardClampManualOffsetY(lrcStack.manualOffsetY, Math.max(0, lastActiveLrcIdx));
    renderScrubFrame();
    return;
  }
  const activeIdx = Math.max(0, lastActiveLrcIdx);
  applyVirtualStackLayout(activeIdx, { instant, prevIdx: activeIdx });
}

function scheduleScrubAutoResume() {
  if (lrcStack.resumeTimer) clearTimeout(lrcStack.resumeTimer);
  lrcStack.resumeTimer = setTimeout(() => {
    lrcStack.resumeTimer = null;
    resumeAutoScroll(false);
  }, 2500);
}

function onViewportPointerDown(e) {
  if (!lrcData.length || !cachedLrcCards.length) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;

  if (lrcStack.metricsDirty || lrcStack.vpHeight <= 0) {
    if (!measureLyricMetrics()) return;
    computePositionsForAnchor(Math.max(0, lastActiveLrcIdx));
  }

  if (lrcStack.resumeTimer) {
    clearTimeout(lrcStack.resumeTimer);
    lrcStack.resumeTimer = null;
  }

  lrcStack.activePointerId = e.pointerId;
  lrcStack.startClientY = e.clientY;
  lrcStack.startManualOffsetY = lrcStack.manualOffsetY;
  lrcStack.scrubMoved = false;

  // Immediately disable transitions on pointerdown
  lrcStack.viewport.classList.add('is-scrubbing');
}

function onViewportPointerMove(e) {
  if (lrcStack.activePointerId === null || e.pointerId !== lrcStack.activePointerId) return;
  const dy = e.clientY - lrcStack.startClientY;
  if (!lrcStack.scrubMoved && Math.abs(dy) > 5) {
    lrcStack.scrubMoved = true;
    lrcStack.isScrubbing = true;
    lrcStack.userInteracting = true;
    lrcStack.viewport.classList.add('is-user-scrolling');
    if (lrcStack.pill) lrcStack.pill.classList.add('visible');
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
    return;
  }

  // Clamp rubber-band rebound softly into valid offset range & hold for 2.5s
  lrcStack.manualOffsetY = hardClampManualOffsetY(lrcStack.manualOffsetY, Math.max(0, lastActiveLrcIdx));
  scheduleScrubRender();
  scheduleScrubAutoResume();

  // Clear scrubMoved after click tick so genuine drag releases never trigger card tap seek
  setTimeout(() => { lrcStack.scrubMoved = false; }, 60);
}

function onViewportWheel(e) {
  if (!lrcData.length || !cachedLrcCards.length) return;
  if (lrcStack.metricsDirty || lrcStack.vpHeight <= 0) {
    if (!measureLyricMetrics()) return;
    computePositionsForAnchor(Math.max(0, lastActiveLrcIdx));
  }
  lrcStack.userInteracting = true;
  lrcStack.viewport.classList.add('is-scrubbing', 'is-user-scrolling');
  if (lrcStack.pill) lrcStack.pill.classList.add('visible');
  lrcStack.manualOffsetY = hardClampManualOffsetY(lrcStack.manualOffsetY - e.deltaY, Math.max(0, lastActiveLrcIdx));
  scheduleScrubRender();
  scheduleScrubAutoResume();
}

function onTrackCardClick(e) {
  if (lrcStack.scrubMoved) return;
  const card = e.target && typeof e.target.closest === 'function' ? e.target.closest('.lrc-line-card[data-lrc-idx]') : null;
  if (!card) return;
  const idx = Number(card.dataset.lrcIdx);
  if (!Number.isInteger(idx) || idx < 0 || idx >= lrcData.length) return;
  const item = lrcData[idx];
  const dur = getActivePlaybackDuration();
  if (dur > 0 && item) {
    const seekTarget = isFinite(item.time) ? item.time + lrcOffset : 0;
    seekActivePlayback(Math.max(0, seekTarget));
    resumeAutoScroll(false);
    syncLyricsRealTime(false);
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
  if (!vp || vp.dataset.lrcVirtualBound === '1') return;
  vp.dataset.lrcVirtualBound = '1';

  vp.addEventListener('pointerdown', onViewportPointerDown, { passive: true });
  vp.addEventListener('pointermove', onViewportPointerMove, { passive: true });
  vp.addEventListener('pointerup', onViewportPointerUp, { passive: true });
  vp.addEventListener('pointercancel', onViewportPointerUp, { passive: true });
  vp.addEventListener('wheel', onViewportWheel, { passive: true });

  if (typeof window !== 'undefined' && window.ResizeObserver && !lrcStack.resizeObserver) {
    lrcStack.resizeObserver = new ResizeObserver(() => {
      lrcStack.metricsDirty = true;
      cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
      if (cachedLyricsTabEl?.classList.contains('active') && cachedLrcCards.length > 0) {
        reflowVirtualStack(true);
      }
    });
    lrcStack.resizeObserver.observe(vp);
  }

  if (!lrcStack.cleanupBound && typeof window !== 'undefined') {
    lrcStack.cleanupBound = true;
    window.addEventListener('pagehide', cleanupLyricsEngine);
  }
}

function cleanupLyricsEngine() {
  stopPlaybackSyncLoop();
  if (lrcStack.resumeTimer) { clearTimeout(lrcStack.resumeTimer); lrcStack.resumeTimer = null; }
  if (lrcStack.scrubRafId !== null) { cancelAnimationFrame(lrcStack.scrubRafId); lrcStack.scrubRafId = null; }
  if (peekGhostTimer !== null) { clearTimeout(peekGhostTimer); peekGhostTimer = null; }
  if (lrcStack.resizeObserver) {
    try { lrcStack.resizeObserver.disconnect(); } catch (e) {}
    lrcStack.resizeObserver = null;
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
  if (lrcStack.resumeTimer) { clearTimeout(lrcStack.resumeTimer); lrcStack.resumeTimer = null; }
  if (lrcStack.scrubRafId !== null) { cancelAnimationFrame(lrcStack.scrubRafId); lrcStack.scrubRafId = null; }
  lrcStack.isScrubbing = false;
  lrcStack.userInteracting = false;
  lrcStack.manualOffsetY = 0;
  lrcStack.startManualOffsetY = 0;
  lrcStack.activePointerId = null;
  lrcStack.scrubMoved = false;
  lrcStack.metrics = [];
  lrcStack.positions = [];
  lrcStack.animState = [];
  lrcStack.windowStart = 0;
  lrcStack.windowEnd = -1;
  lrcStack.isWindowed = false;
  lrcStack.metricsDirty = true;
  if (lrcStack.viewport) {
    lrcStack.viewport.classList.remove('is-scrubbing', 'is-user-scrolling', 'is-instant-snap');
  }
  if (lrcStack.pill) lrcStack.pill.classList.remove('visible');
}

function resumeAutoScroll(instant = false) {
  const vp = lrcStack.viewport || document.getElementById('lyrics-view');
  if (!vp) return;
  if (lrcStack.resumeTimer) { clearTimeout(lrcStack.resumeTimer); lrcStack.resumeTimer = null; }
  if (lrcStack.scrubRafId !== null) { cancelAnimationFrame(lrcStack.scrubRafId); lrcStack.scrubRafId = null; }

  const wasInteracting = lrcStack.userInteracting;
  lrcStack.isScrubbing = false;
  lrcStack.userInteracting = false;
  lrcStack.manualOffsetY = 0;
  lrcStack.activePointerId = null;
  lrcStack.scrubMoved = false;
  vp.classList.remove('is-scrubbing', 'is-user-scrolling');
  if (lrcStack.pill) lrcStack.pill.classList.remove('visible');

  if (!cachedLrcCards.length) return;
  const activeIdx = Math.max(0, lastActiveLrcIdx);
  // Restore transitions before animating back from scrub offset
  if (!instant && wasInteracting) {
    void vp.offsetHeight;
  }
  applyVirtualStackLayout(activeIdx, { instant: !!instant, prevIdx: wasInteracting ? -1 : activeIdx });
}

function cacheWordSpansForLine(idx) {
  cachedActiveWordSpans = [];
  lastRenderedWordIdx = -1;
  lastRenderedWordPct = -1;
  const card = cachedLrcCards[idx];
  if (card && window.isWordSyncEnabled) {
    cachedActiveWordSpans = Array.from(card.querySelectorAll('.lrc-word'));
  }
}

function findActiveLyricIndex(adjTime) {
  if (!lrcData.length) return -1;
  const t = isFinite(adjTime) ? adjTime : 0;
  let lo = 0;
  let hi = lrcData.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t >= lrcData[mid].time) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function syncLyricsRealTime(instantScroll = false) {
  if (!lrcData.length) return;
  const nowTime = getActivePlaybackCurrentTime();
  const adj = nowTime - lrcOffset;
  const rawIdx = findActiveLyricIndex(adj);
  let aIdx = rawIdx;

  const perfNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (
    !instantScroll &&
    !window.isSeekScrubbing &&
    lastActiveLrcIdx >= 0 &&
    rawIdx === lastActiveLrcIdx + 1 &&
    lastActiveLrcSwitchMs > 0
  ) {
    const dwellMs = perfNow - lastActiveLrcSwitchMs;
    const lineElapsed = adj - (lrcData[rawIdx]?.time || 0);
    if (dwellMs < 140 && lineElapsed < 0.18) {
      aIdx = lastActiveLrcIdx;
    }
  }

  const inSystemPip = document.body.classList.contains('yms-in-pip');
  cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
  const lyricsTabActive = !!cachedLyricsTabEl?.classList.contains('active');
  const allowFullDomUpdate = lyricsTabActive || !!instantScroll;

  if (aIdx !== lastActiveLrcIdx && aIdx >= 0) {
    const prevIdx = lastActiveLrcIdx;
    lastActiveLrcIdx = aIdx;
    lastActiveLrcSwitchMs = perfNow;

    let nextPeekTxt = '';
    for (let k = aIdx + 1; k < lrcData.length; k++) {
      const candidate = String(lrcData[k]?.text || '').trim();
      if (candidate) { nextPeekTxt = candidate; break; }
    }
    setPeekLyricState(lrcData[aIdx]?.text || '', nextPeekTxt);
    if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
      window.YMSFloatingPiP.notifyLyricsStateChanged('line');
    }

    if (!allowFullDomUpdate) {
      lyricsViewSyncDirty = true;
      if (inSystemPip) ensurePlaybackSyncLoop();
      return;
    }

    lyricsViewSyncDirty = false;
    cacheWordSpansForLine(aIdx);

    if (!lrcStack.userInteracting && lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
      applyVirtualStackLayout(aIdx, { instant: !!instantScroll, prevIdx });
    } else if (lrcStack.userInteracting) {
      const sStart = lrcStack.isWindowed ? Math.max(0, lrcStack.windowStart) : 0;
      const sEnd = lrcStack.isWindowed ? Math.min(cachedLrcCards.length - 1, lrcStack.windowEnd) : (cachedLrcCards.length - 1);
      for (let i = sStart; i <= sEnd; i++) {
        cachedLrcCards[i].classList.toggle('active', i === aIdx);
      }
    }
  } else if (lyricsViewSyncDirty && allowFullDomUpdate && aIdx >= 0) {
    lyricsViewSyncDirty = false;
    cacheWordSpansForLine(aIdx);
    if (!lrcStack.userInteracting && lrcStack.viewport && lrcStack.viewport.clientHeight > 0) {
      applyVirtualStackLayout(aIdx, { instant: true, prevIdx: aIdx });
    }
  } else if (allowFullDomUpdate && lrcStack.metricsDirty && !lrcStack.userInteracting && lrcStack.viewport && lrcStack.viewport.clientHeight > 0 && aIdx >= 0) {
    applyVirtualStackLayout(aIdx, { instant: true, prevIdx: aIdx });
  }

  if (!allowFullDomUpdate || lastActiveLrcIdx === -1) return;
  const lineObj = lrcData[lastActiveLrcIdx];
  const nextLineObj = lrcData[lastActiveLrcIdx + 1];
  if (!lineObj) return;

  // Optional Word-by-Word Highlight: ONLY when user enabled AND track actually provides word timestamps
  if (window.isWordSyncEnabled && Array.isArray(lineObj.words) && lineObj.words.length > 0 && cachedActiveWordSpans.length > 0) {
    const words = lineObj.words;
    let activeWordIdx = -1;
    for (let w = 0; w < words.length; w++) {
      if (adj >= words[w].time) activeWordIdx = w;
      else break;
    }

    let wordFillPct = 100;
    if (activeWordIdx >= 0) {
      const wStart = words[activeWordIdx].time;
      const wEnd = (activeWordIdx + 1 < words.length)
        ? words[activeWordIdx + 1].time
        : (nextLineObj ? nextLineObj.time : wStart + 0.65);
      const wDur = Math.max(0.08, wEnd - wStart);
      wordFillPct = Math.round(Math.max(0, Math.min(1000, ((adj - wStart) / wDur) * 1000))) / 10;
    }

    if (activeWordIdx === lastRenderedWordIdx && wordFillPct === lastRenderedWordPct) return;

    if (activeWordIdx !== lastRenderedWordIdx) {
      for (let wi = 0; wi < cachedActiveWordSpans.length; wi++) {
        const span = cachedActiveWordSpans[wi];
        span.classList.toggle('sung', wi < activeWordIdx);
        span.classList.toggle('active-word', wi === activeWordIdx);
      }
      lastRenderedWordIdx = activeWordIdx;
    }

    lastRenderedWordPct = wordFillPct;
    if (activeWordIdx >= 0 && cachedActiveWordSpans[activeWordIdx]) {
      cachedActiveWordSpans[activeWordIdx].style.setProperty('--w-prog', `${wordFillPct}%`);
    }
  }
}

function shouldRunPlaybackSyncLoop() {
  const inSystemPip = document.body.classList.contains('yms-in-pip');
  if (document.hidden && !inSystemPip) return false;
  const isYtActivePlaying = typeof isYouTubePlaybackActiveSafe === 'function' ? isYouTubePlaybackActiveSafe() : false;
  const isPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused) || isYtActivePlaying;
  const onPlayer = document.body.classList.contains('on-player-tab');
  cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
  const onLyrics = !!cachedLyricsTabEl?.classList.contains('active');
  return !!(isPlaying && !window.isSeekScrubbing && (onPlayer || onLyrics || inSystemPip));
}

function stopPlaybackSyncLoop() {
  if (playbackSyncRafId !== null) {
    cancelAnimationFrame(playbackSyncRafId);
    playbackSyncRafId = null;
  }
  lastPlaybackSyncTickTs = 0;
}

function ensurePlaybackSyncLoop() {
  if (!shouldRunPlaybackSyncLoop()) {
    stopPlaybackSyncLoop();
    return;
  }
  if (playbackSyncRafId !== null) return;
  lastPlaybackSyncTickTs = 0;
  playbackSyncRafId = requestAnimationFrame(update120fpsLoop);
}

let _lastLyricsRafRawTs = 0;
function update120fpsLoop(now) {
  playbackSyncRafId = null;
  const inSystemPip = document.body.classList.contains('yms-in-pip');
  if (document.hidden && !inSystemPip) return;

  const isYtActivePlaying = typeof isYouTubePlaybackActiveSafe === 'function' ? isYouTubePlaybackActiveSafe() : false;
  const isPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused) || isYtActivePlaying;
  const onPlayer = document.body.classList.contains('on-player-tab');
  cachedLyricsTabEl = getLyricsDomEl(cachedLyricsTabEl, 'tab-lyrics');
  cachedPlayerTabEl = getLyricsDomEl(cachedPlayerTabEl, 'tab-player');
  const onLyrics = !!cachedLyricsTabEl?.classList.contains('active');

  if (!isPlaying || window.isSeekScrubbing || (!onPlayer && !onLyrics && !inSystemPip)) return;

  const frameNow = now || (typeof performance !== 'undefined' ? performance.now() : Date.now());
  if (_lastLyricsRafRawTs > 0 && typeof window.YMSPerf !== 'undefined' && typeof window.YMSPerf.reportRuntimeFrame === 'function') {
    window.YMSPerf.reportRuntimeFrame(frameNow - _lastLyricsRafRawTs);
  }
  _lastLyricsRafRawTs = frameNow;

  const perf = getLyricsPerfConfig();
  const targetFps = onLyrics ? perf.syncFps : (inSystemPip ? Math.min(30, perf.syncFps) : perf.waveformFps);
  const minFrameMs = targetFps >= 60 ? 15.2 : (1000 / targetFps) * 0.92;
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
  if (lrcData.length > 0 && (onLyrics || inSystemPip || (onPlayer && cachedPlayerTabEl?.classList.contains('layout-half-vinyl')))) {
    syncLyricsRealTime(false);
  }

  playbackSyncRafId = requestAnimationFrame(update120fpsLoop);
}

function toggleLyricAnim(enabled) {
  window.isLyricAnimEnabled = !!enabled;
  safeSetStorage('yms_lyric_anim', isLyricAnimEnabled);
  const settingsCb = document.getElementById('toggle-lyric-anim');
  if (settingsCb) settingsCb.checked = isLyricAnimEnabled;
  applySpotifyLyricStyleUI(isLyricAnimEnabled);
  lrcStack.metricsDirty = true;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      resumeAutoScroll(true);
      syncLyricsRealTime(true);
    });
  });
  showToast(isLyricAnimEnabled ? 'Đã bật chế độ Spotify Lyric' : 'Đã chuyển sang lời nhạc thường');
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  vibrate();
}

function applySpotifyLyricStyleUI(enabled) {
  const vp = document.getElementById('lyrics-view');
  if (vp) vp.classList.toggle('spotify-lyric-mode', !!enabled);
  const pillBtn = document.getElementById('btn-toggle-spotify-lrc');
  const pillIcon = document.getElementById('lrc-mode-pill-icon');
  const pillLabel = document.getElementById('lrc-mode-pill-label');
  if (pillBtn) pillBtn.classList.toggle('active', !!enabled);
  if (pillIcon) pillIcon.innerText = enabled ? '✦' : '☰';
  if (pillLabel) pillLabel.innerText = enabled ? 'Spotify' : 'Lời thường';
}

function updateFontSizeDisplay() {
  document.documentElement.style.setProperty('--lrc-font-size', currentFontSize + 'px');
  const el = document.getElementById('font-size-val');
  if (el) el.innerText = currentFontSize + 'px';
}

function changeFontSize(delta) {
  window.currentFontSize = Math.min(32, Math.max(14, currentFontSize + delta));
  safeSetStorage('yms_lrc_fontsize', currentFontSize);
  updateFontSizeDisplay();
  lrcStack.metricsDirty = true;
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  requestAnimationFrame(() => reflowVirtualStack(true));
  vibrate();
}

function adjustOffset(val) {
  window.lrcOffset = Math.round((lrcOffset + val) * 10) / 10;
  safeSetStorage('yms_lrc_offset', lrcOffset);
  const el = document.getElementById('offset-val');
  if (el) el.innerText = (lrcOffset >= 0 ? '+' : '') + lrcOffset.toFixed(1) + 's';
  lastActiveLrcSwitchMs = 0;
  syncLyricsRealTime(false);
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('offset');
  }
  vibrate();
}

function resetOffset() {
  window.lrcOffset = 0;
  safeSetStorage('yms_lrc_offset', 0);
  const el = document.getElementById('offset-val');
  if (el) el.innerText = '0.0s';
  lastActiveLrcSwitchMs = 0;
  syncLyricsRealTime(false);
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('offset');
  }
  vibrate();
}

function initLyricsEngine() {
  initLyricScrollController();
  updateFontSizeDisplay();
  applySpotifyLyricStyleUI(isLyricAnimEnabled);
  updateTranslationButtonsUI();
  updateWordSyncButtonsUI();
  const offsetEl = document.getElementById('offset-val');
  if (offsetEl) {
    offsetEl.innerText = (lrcOffset >= 0 ? '+' : '') + lrcOffset.toFixed(1) + 's';
  }
  ensurePlaybackSyncLoop();
}

window.initLyricsEngine = initLyricsEngine;
window.cleanupLyricsEngine = cleanupLyricsEngine;
window.toggleWordByWordSync = toggleWordByWordSync;
