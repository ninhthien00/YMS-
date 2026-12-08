/* ==========================================================================
   YMS LRC Parser, Multi-Source Lyrics Fetcher, Auto-Translate & 120Hz Engine
   - Parses synced LRC, enhanced word-level timestamps, [offset], & plain text
   - Dual-key IndexedDB cache + memory-safe AbortController & TTL miss cache
   - Deferred DOM & touch scroll setup initialized explicitly via initLyricsEngine()
   ========================================================================== */
'use strict';

const LYRICS_MISS_CACHE_MAX = 60;
const LYRICS_MISS_TTL_MS = 10 * 60 * 1000;
const lyricsMissCache = new Map();
let inFlightTranslationGuard = null;
let peekGhostTimer = null;

let cachedLrcCards = [];
let cachedActiveWordSpans = [];
let cachedActiveLineSweepEl = null;

const lrcScroll = {
  targetY: 0,
  currentY: 0,
  velocityY: 0,
  vpHeight: 0,
  maxScrollY: 0,
  isDragging: false,
  userInteracting: false,
  startTouchY: 0,
  startOffsetY: 0,
  lastTouchY: 0,
  lastTouchTime: 0,
  resumeTimer: null,
  viewport: null,
  track: null,
  pill: null
};

let lastActiveLrcIdx = -1;
let lastActiveLrcSwitchMs = 0;
let lastStyledActiveIdx = -1;
let lastRenderedWordIdx = -1;
let lastRenderedWordPct = -1;
let lastRenderedLineSweepPct = -1;
let lyricsViewSyncDirty = false;
let playbackSyncRafId = null;
let lastFrameTs = typeof performance !== 'undefined' ? performance.now() : Date.now();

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
  const el = document.getElementById('hv-lyric-peek-text');
  const nextEl = document.getElementById('hv-lyric-peek-next');
  const ghostEl = document.getElementById('hv-lyric-peek-ghost');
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
  const tabPlayer = document.getElementById('tab-player');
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

  const trackMain = document.getElementById('lyrics-track');
  if (trackMain) {
    trackMain.innerHTML = '<div class="lrc-line-card active"><div class="lrc-line">Đang tải lời bài hát...</div></div>';
  }
  setPeekLyricState('Đang tải lời bài hát...', '');
  window.lrcData = [];
  window.ymsLyricsLoadState = 'loading';
  window.ymsLyricsOwnerToken = activeToken;
  cachedLrcCards = [];
  cachedActiveWordSpans = [];
  cachedActiveLineSweepEl = null;
  lastActiveLrcIdx = -1;
  lastActiveLrcSwitchMs = 0;
  lastStyledActiveIdx = -1;
  lyricsViewSyncDirty = false;
  resetLyricScrollController();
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
    requestAnimationFrame(() => resumeAutoScroll(false));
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
    if ((updatedAny || showedCachedSub) && activeToken === playbackToken && document.getElementById('tab-lyrics')?.classList.contains('active')) {
      requestAnimationFrame(() => resumeAutoScroll(false));
    }
  } finally {
    if (inFlightTranslationGuard === guardKey) inFlightTranslationGuard = null;
    if (activeTranslateAbortCtrl === transCtrl) window.activeTranslateAbortCtrl = null;
  }
}

/* ==========================================
   RENDER & WORD-BY-WORD KARAOKE VIEW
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

function renderLyricsView(data, activeToken = playbackToken) {
  if (activeToken !== playbackToken) return;
  window.ymsLyricsOwnerToken = activeToken;
  window.ymsLyricsLoadState = (Array.isArray(data) && data.length > 0) ? 'loaded' : 'empty';
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged(ymsLyricsLoadState);
  }
  const trackMain = document.getElementById('lyrics-track');
  if (!trackMain) return;
  trackMain.innerHTML = '';
  cachedLrcCards = [];
  cachedActiveWordSpans = [];
  cachedActiveLineSweepEl = null;
  lastActiveLrcIdx = -1;
  lastActiveLrcSwitchMs = 0;
  lastStyledActiveIdx = -1;
  lyricsViewSyncDirty = false;

  if (!data || !data.length) {
    const msg = navigator.onLine ? 'Không tìm thấy lời cho bài hát này' : 'Ngoại tuyến — Chưa có lời được lưu sẵn';
    trackMain.innerHTML = `<div class="lrc-line-card active"><div class="lrc-line">${msg}</div></div>`;
    setPeekLyricState(msg, '');
    return;
  }

  setPeekLyricState(data[0].text, data[1]?.text || '');

  const vFrag = document.createDocumentFragment();
  data.forEach((item, i) => {
    const card = document.createElement('div');
    let initCls = 'lrc-line-card';
    if (i === 0) initCls += ' active';
    else if (i === 1) initCls += ' is-next';
    else if (i === 2) initCls += ' is-near-next';
    else if (i > 8) initCls += ' is-far';
    card.className = initCls;

    const hasWords = !!(item.words && item.words.length > 0);
    const isInterlude = !hasWords && isInstrumentalLyricText(item.text);
    const lineHtml = hasWords
      ? buildWordKaraokeHtml(item.words)
      : (isInterlude
          ? `<span class="lrc-interlude-dots" aria-label="Nhạc dạo"><span></span><span></span><span></span></span>`
          : escapeHtml(item.text));

    card.innerHTML = `
      <div class="lrc-line${!hasWords && !isInterlude ? ' has-line-sweep' : ''}">${lineHtml}</div>
      <div class="lrc-sub-trans ${item.translatedText && isTranslationEnabled ? 'visible' : ''}">${escapeHtml(item.translatedText || '')}</div>
    `;
    card.onclick = () => {
      const dur = getActivePlaybackDuration();
      if (dur > 0) {
        const seekTarget = isFinite(item.time) ? item.time + lrcOffset : 0;
        seekActivePlayback(Math.max(0, seekTarget));
        resumeAutoScroll(false);
        syncLyricsRealTime(false);
        vibrate();
      }
    };
    cachedLrcCards.push(card);
    vFrag.appendChild(card);
  });
  trackMain.appendChild(vFrag);
  lastStyledActiveIdx = 0;

  requestAnimationFrame(() => {
    if (activeToken !== playbackToken) return;
    requestAnimationFrame(() => {
      if (activeToken !== playbackToken) return;
      syncLyricsRealTime(true);
      if (isTranslationEnabled) translateLyricsToVietnamese(activeToken);
    });
  });
}

/* ============================================================
   SINGLE-COORDINATE 120HZ GPU LYRIC ENGINE
   ============================================================ */
function refreshLyricViewportMetrics() {
  if (!lrcScroll.viewport || !lrcScroll.track) return 0;
  const vpH = lrcScroll.viewport.clientHeight;
  if (vpH > 0) {
    lrcScroll.vpHeight = vpH;
    lrcScroll.maxScrollY = Math.max(0, lrcScroll.track.scrollHeight - vpH);
  }
  return lrcScroll.vpHeight;
}

function getMaxLyricScrollY() {
  if (!lrcScroll.viewport || !lrcScroll.track) return 0;
  if (lrcScroll.vpHeight === 0) refreshLyricViewportMetrics();
  return lrcScroll.maxScrollY;
}

function initLyricScrollController() {
  lrcScroll.viewport = document.getElementById('lyrics-view');
  lrcScroll.track = document.getElementById('lyrics-track');
  lrcScroll.pill = document.getElementById('btn-resync-lyrics');
  const vp = lrcScroll.viewport;
  if (!vp || vp.dataset.lrcScrollBound === '1') return;
  vp.dataset.lrcScrollBound = '1';

  const enterManualMode = () => {
    refreshLyricViewportMetrics();
    lrcScroll.userInteracting = true;
    vp.classList.add('is-user-scrolling');
    if (lrcScroll.pill) lrcScroll.pill.classList.add('visible');
    if (lrcScroll.resumeTimer) clearTimeout(lrcScroll.resumeTimer);
  };

  const scheduleAutoResume = () => {
    if (lrcScroll.resumeTimer) clearTimeout(lrcScroll.resumeTimer);
    lrcScroll.resumeTimer = setTimeout(() => resumeAutoScroll(false), 2600);
  };

  vp.addEventListener('touchstart', (e) => {
    if (!lrcData.length) return;
    lrcScroll.isDragging = true;
    lrcScroll.velocityY = 0;
    lrcScroll.startTouchY = e.touches[0].clientY;
    lrcScroll.lastTouchY = lrcScroll.startTouchY;
    lrcScroll.lastTouchTime = performance.now();
    lrcScroll.startOffsetY = lrcScroll.currentY;
    enterManualMode();
  }, { passive: true });

  vp.addEventListener('touchmove', (e) => {
    if (!lrcScroll.isDragging) return;
    const now = performance.now();
    const y = e.touches[0].clientY;
    const dy = lrcScroll.startTouchY - y;
    const dt = Math.max(1, now - lrcScroll.lastTouchTime);
    lrcScroll.velocityY = ((lrcScroll.lastTouchY - y) / dt) * 16.6;
    lrcScroll.lastTouchY = y;
    lrcScroll.lastTouchTime = now;

    const maxY = getMaxLyricScrollY();
    const raw = lrcScroll.startOffsetY + dy;
    const clamped = raw < 0 ? raw * 0.28 : (raw > maxY ? maxY + (raw - maxY) * 0.28 : raw);
    lrcScroll.currentY = clamped;
    lrcScroll.targetY = clamped;
    if (lrcScroll.track) {
      lrcScroll.track.style.transform = `translate3d(0, ${-clamped.toFixed(2)}px, 0)`;
    }
  }, { passive: true });

  vp.addEventListener('touchend', () => {
    if (!lrcScroll.isDragging) return;
    lrcScroll.isDragging = false;
    const maxY = getMaxLyricScrollY();
    lrcScroll.targetY = Math.max(0, Math.min(maxY, lrcScroll.currentY + lrcScroll.velocityY * 8.5));
    ensurePlaybackSyncLoop();
    scheduleAutoResume();
  }, { passive: true });

  vp.addEventListener('wheel', (e) => {
    if (!lrcData.length) return;
    enterManualMode();
    const maxY = getMaxLyricScrollY();
    lrcScroll.targetY = Math.max(0, Math.min(maxY, lrcScroll.targetY + e.deltaY));
    ensurePlaybackSyncLoop();
    scheduleAutoResume();
  }, { passive: true });

  if (typeof window !== 'undefined' && window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      refreshLyricViewportMetrics();
      if (document.getElementById('tab-lyrics')?.classList.contains('active') && !lrcScroll.userInteracting) {
        resumeAutoScroll(true);
      }
    });
    ro.observe(vp);
  }
}

function resetLyricScrollController() {
  if (lrcScroll.resumeTimer) clearTimeout(lrcScroll.resumeTimer);
  lrcScroll.isDragging = false;
  lrcScroll.userInteracting = false;
  lrcScroll.velocityY = 0;
  lrcScroll.vpHeight = 0;
  lrcScroll.maxScrollY = 0;
  lrcScroll.targetY = 0;
  lrcScroll.currentY = 0;
  if (lrcScroll.viewport) lrcScroll.viewport.classList.remove('is-user-scrolling');
  if (lrcScroll.track) lrcScroll.track.style.transform = 'translate3d(0, 0, 0)';
  if (lrcScroll.pill) lrcScroll.pill.classList.remove('visible');
}

function computeCenteredTargetY(activeCard) {
  if (!lrcScroll.viewport || !activeCard) return 0;
  const vpH = refreshLyricViewportMetrics();
  if (vpH === 0) return 0;
  const maxY = lrcScroll.maxScrollY;
  const rawTarget = activeCard.offsetTop - (vpH * 0.45) + (activeCard.offsetHeight * 0.5);
  return Math.max(0, Math.min(maxY, rawTarget));
}

function resumeAutoScroll(instant = false) {
  if (!lrcScroll.viewport || !lrcScroll.track) return;
  if (lrcScroll.resumeTimer) clearTimeout(lrcScroll.resumeTimer);
  lrcScroll.isDragging = false;
  lrcScroll.userInteracting = false;
  lrcScroll.velocityY = 0;
  lrcScroll.viewport.classList.remove('is-user-scrolling');
  if (lrcScroll.pill) lrcScroll.pill.classList.remove('visible');

  const activeCard = cachedLrcCards[Math.max(0, lastActiveLrcIdx)];
  if (activeCard && refreshLyricViewportMetrics() > 0) {
    const desired = computeCenteredTargetY(activeCard);
    lrcScroll.targetY = desired;
    if (instant) {
      lrcScroll.currentY = desired;
      lrcScroll.track.style.transform = `translate3d(0, ${-desired.toFixed(2)}px, 0)`;
    } else {
      ensurePlaybackSyncLoop();
    }
  }
}

function setCardDistanceClasses(c, dist) {
  c.classList.toggle('active', dist === 0);
  c.classList.toggle('is-prev', dist === -1);
  c.classList.toggle('is-next', dist === 1);
  c.classList.toggle('is-near-prev', dist === -2);
  c.classList.toggle('is-near-next', dist === 2);
  c.classList.toggle('is-sung', dist < -2);
  c.classList.toggle('is-far', Math.abs(dist) > 8);
}

function applyLyricLineClasses(cards, activeIdx) {
  const len = cards.length;
  if (!len) return;
  const prev = lastStyledActiveIdx;
  lastStyledActiveIdx = activeIdx;

  if (prev < 0 || prev >= len || Math.abs(activeIdx - prev) > 12) {
    for (let i = 0; i < len; i++) {
      setCardDistanceClasses(cards[i], i - activeIdx);
    }
    return;
  }

  const lo = Math.min(Math.max(0, prev - 8), Math.max(0, activeIdx - 8));
  const hi = Math.max(Math.min(len - 1, prev + 8), Math.min(len - 1, activeIdx + 8));
  for (let i = lo; i <= hi; i++) {
    setCardDistanceClasses(cards[i], i - activeIdx);
  }
}

function cacheWordSpansForLine(idx) {
  cachedActiveWordSpans = [];
  cachedActiveLineSweepEl = null;
  lastRenderedWordIdx = -1;
  lastRenderedWordPct = -1;
  lastRenderedLineSweepPct = -1;
  const card = cachedLrcCards[idx];
  if (card) {
    cachedActiveWordSpans = Array.from(card.querySelectorAll('.lrc-word'));
    if (!cachedActiveWordSpans.length) {
      cachedActiveLineSweepEl = card.querySelector('.lrc-line.has-line-sweep');
    }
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

  // Guard against overly rapid / jittery consecutive line snapping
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
    if (dwellMs < 220 && lineElapsed < 0.28) {
      aIdx = lastActiveLrcIdx;
    }
  }

  const inSystemPip = document.body.classList.contains('yms-in-pip');
  const lyricsTabActive = !!document.getElementById('tab-lyrics')?.classList.contains('active');
  const allowFullDomUpdate = lyricsTabActive || !!instantScroll;

  if (aIdx !== lastActiveLrcIdx && aIdx >= 0) {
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
    applyLyricLineClasses(cachedLrcCards, aIdx);

    if (!lrcScroll.userInteracting && cachedLrcCards[aIdx] && lrcScroll.viewport && lrcScroll.viewport.clientHeight > 0 && lrcScroll.track) {
      lrcScroll.targetY = computeCenteredTargetY(cachedLrcCards[aIdx]);
      if (instantScroll) {
        lrcScroll.currentY = lrcScroll.targetY;
        lrcScroll.track.style.transform = `translate3d(0, ${-lrcScroll.targetY.toFixed(3)}px, 0)`;
      } else {
        ensurePlaybackSyncLoop();
      }
    }
  } else if (lyricsViewSyncDirty && allowFullDomUpdate && aIdx >= 0) {
    lyricsViewSyncDirty = false;
    cacheWordSpansForLine(aIdx);
    applyLyricLineClasses(cachedLrcCards, aIdx);
    if (!lrcScroll.userInteracting && cachedLrcCards[aIdx] && lrcScroll.viewport && lrcScroll.viewport.clientHeight > 0 && lrcScroll.track) {
      lrcScroll.targetY = computeCenteredTargetY(cachedLrcCards[aIdx]);
      if (instantScroll) {
        lrcScroll.currentY = lrcScroll.targetY;
        lrcScroll.track.style.transform = `translate3d(0, ${-lrcScroll.targetY.toFixed(3)}px, 0)`;
      }
    }
  }

  if (!allowFullDomUpdate || lastActiveLrcIdx === -1) return;
  const lineObj = lrcData[lastActiveLrcIdx];
  const nextLineObj = lrcData[lastActiveLrcIdx + 1];
  if (!lineObj) return;

  if (lineObj.words && lineObj.words.length > 0 && cachedActiveWordSpans.length > 0) {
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
    return;
  }

  if (isLyricAnimEnabled && cachedActiveLineSweepEl) {
    const lStart = lineObj.time;
    const lEnd = nextLineObj ? nextLineObj.time : (lStart + 3.2);
    const lDur = Math.max(0.35, Math.min(8.0, lEnd - lStart));
    const sweepPct = Math.round(Math.max(0, Math.min(100, ((adj - lStart) / lDur) * 100)));
    if (sweepPct !== lastRenderedLineSweepPct) {
      lastRenderedLineSweepPct = sweepPct;
      cachedActiveLineSweepEl.style.setProperty('--line-prog', `${sweepPct}%`);
    }
  }
}

function shouldRunPlaybackSyncLoop() {
  const inSystemPip = document.body.classList.contains('yms-in-pip');
  if (document.hidden && !inSystemPip) return false;
  const isYtActivePlaying = typeof isYouTubePlaybackActiveSafe === 'function' ? isYouTubePlaybackActiveSafe() : false;
  const isPlaying = !!(audio && !audio.paused) || isYtActivePlaying;
  const onPlayer = document.body.classList.contains('on-player-tab');
  const onLyrics = !!document.getElementById('tab-lyrics')?.classList.contains('active');
  if (isPlaying && !window.isSeekScrubbing && (onPlayer || onLyrics || inSystemPip)) return true;
  if (onLyrics && lrcScroll.track && !lrcScroll.isDragging && lrcScroll.vpHeight > 0 && Math.abs(lrcScroll.targetY - lrcScroll.currentY) > 0.05) {
    return true;
  }
  return false;
}

function stopPlaybackSyncLoop() {
  if (playbackSyncRafId !== null) {
    cancelAnimationFrame(playbackSyncRafId);
    playbackSyncRafId = null;
  }
}

function ensurePlaybackSyncLoop() {
  if (!shouldRunPlaybackSyncLoop()) {
    stopPlaybackSyncLoop();
    return;
  }
  if (playbackSyncRafId !== null) return;
  lastFrameTs = performance.now();
  playbackSyncRafId = requestAnimationFrame(update120fpsLoop);
}

function update120fpsLoop(now) {
  playbackSyncRafId = null;
  const inSystemPip = document.body.classList.contains('yms-in-pip');
  if (document.hidden && !inSystemPip) return;
  const frameNow = now || performance.now();
  const dt = Math.min(0.05, Math.max(0.001, (frameNow - lastFrameTs) / 1000));
  lastFrameTs = frameNow;

  const isYtActivePlaying = typeof isYouTubePlaybackActiveSafe === 'function' ? isYouTubePlaybackActiveSafe() : false;
  const isPlaying = !!(audio && !audio.paused) || isYtActivePlaying;
  const onPlayer = document.body.classList.contains('on-player-tab');
  const onLyrics = !!document.getElementById('tab-lyrics')?.classList.contains('active');

  if (!window.isSeekScrubbing && isPlaying) {
    if (onPlayer && !inSystemPip) {
      const activeDur = getActivePlaybackDuration();
      const activeCurr = getActivePlaybackCurrentTime();
      if (activeDur > 0 && typeof updateWaveformProgress === 'function') {
        updateWaveformProgress(activeCurr / activeDur);
      }
    }
    if (lrcData.length > 0 && (onLyrics || inSystemPip || (onPlayer && document.getElementById('tab-player')?.classList.contains('layout-half-vinyl')))) {
      syncLyricsRealTime(false);
    }
  }

  let scrollAnimating = false;
  if (onLyrics && lrcScroll.track && !lrcScroll.isDragging && lrcScroll.vpHeight > 0) {
    const diff = lrcScroll.targetY - lrcScroll.currentY;
    const absDiff = Math.abs(diff);
    if (absDiff > 0.05) {
      // Slower, natural auto-scroll glide (3.6) vs responsive manual interaction (14.0)
      const easeRate = lrcScroll.userInteracting ? 14.0 : 3.6;
      const easeFactor = 1 - Math.exp(-dt * easeRate);
      lrcScroll.currentY += diff * easeFactor;
      lrcScroll.track.style.transform = `translate3d(0, ${-lrcScroll.currentY.toFixed(2)}px, 0)`;
      scrollAnimating = true;
    } else if (absDiff > 0) {
      lrcScroll.currentY = lrcScroll.targetY;
      lrcScroll.track.style.transform = `translate3d(0, ${-lrcScroll.currentY.toFixed(2)}px, 0)`;
    }
  }

  if ((isPlaying && !window.isSeekScrubbing && (onPlayer || onLyrics || inSystemPip)) || scrollAnimating) {
    playbackSyncRafId = requestAnimationFrame(update120fpsLoop);
  }
}

function toggleLyricAnim(enabled) {
  window.isLyricAnimEnabled = !!enabled;
  safeSetStorage('yms_lyric_anim', isLyricAnimEnabled);
  const settingsCb = document.getElementById('toggle-lyric-anim');
  if (settingsCb) settingsCb.checked = isLyricAnimEnabled;
  applySpotifyLyricStyleUI(isLyricAnimEnabled);
  lastRenderedLineSweepPct = -1;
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
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  requestAnimationFrame(() => resumeAutoScroll(false));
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
  const offsetEl = document.getElementById('offset-val');
  if (offsetEl) {
    offsetEl.innerText = (lrcOffset >= 0 ? '+' : '') + lrcOffset.toFixed(1) + 's';
  }
  ensurePlaybackSyncLoop();
}

window.initLyricsEngine = initLyricsEngine;
