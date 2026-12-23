/* ==========================================================================
   YMS Lyric Core Module
   - Pure lyric data management, LRC/word-tag parsing, validation, and sync math
   - Single authoritative playback snapshot (Local Web / Native Bridge / YouTube)
   - Race-condition-proof track/load token guard for fetch & translation
   - Zero direct DOM layout or animation side effects
   ========================================================================== */
(function (root) {
  'use strict';

  const MISS_CACHE_MAX = 60;
  const MISS_TTL_MS = 10 * 60 * 1000;
  const missCache = new Map();

  let inFlightLyricsGuardKey = null;
  let inFlightTranslationGuard = null;
  let lastActiveIdx = -1;
  let bypassHysteresisOnce = false;
  let loadSeq = 0;

  function getSettings() {
    return root.YMSLyricSettings;
  }

  function parseTimeTag(minStr, secStr, hourStr) {
    const mins = parseInt(minStr, 10);
    const secs = parseFloat(String(secStr || '0').replace(':', '.'));
    const hrs = hourStr ? parseInt(hourStr, 10) : 0;
    if (!isFinite(mins) || !isFinite(secs) || !isFinite(hrs)) return NaN;
    if (mins < 0 || secs < 0 || hrs < 0) return NaN;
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

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li].trim();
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
          cleanText = baseWords.map((w) => w.text).join('').replace(/\s+/g, ' ').trim();
        } else {
          baseWords = null;
        }
      } else {
        cleanText = bodyRaw.replace(/[<\[](\d{1,2}:)?\d{1,3}:\d{2}(?:[.:]\d{1,3})?[>\]]/g, '').trim();
      }
      if (!cleanText) continue;

      const baseStart = lineTimestamps[0];
      for (let ti = 0; ti < lineTimestamps.length; ti++) {
        const t = lineTimestamps[ti];
        const shiftedTime = Math.max(0, t - fileOffsetSec);
        const delta = t - baseStart;
        const shiftedWords = baseWords
          ? baseWords.map((w) => ({ time: Math.max(0, w.time + delta - fileOffsetSec), text: w.text }))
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

  function sanitizeLyricsArray(list) {
    if (!Array.isArray(list)) return [];
    const clean = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      const t = Number(item.time);
      if (!isFinite(t) || t < 0) continue;
      clean.push(item);
    }
    clean.sort((a, b) => a.time - b.time);
    return clean;
  }

  function isInstrumentalText(txt) {
    const t = String(txt || '').trim();
    return !t || /^[♪♫•·.\-~\s]+$/.test(t);
  }

  function getPlaybackSnapshot() {
    const isYtActive = (typeof root.isYouTubePlaybackActiveSafe === 'function')
      ? !!root.isYouTubePlaybackActiveSafe()
      : false;
    const isNativeLocalPlaying = !!(
      root.NativeAudioBridgeState &&
      root.NativeAudioBridgeState.usingNative &&
      root.NativeAudioBridgeState.isPlaying
    );
    const webAudioPlaying = !!(typeof root.audio !== 'undefined' && root.audio && !root.audio.paused);
    const isPlaying = webAudioPlaying || isNativeLocalPlaying || isYtActive;
    const currentTime = (typeof root.getActivePlaybackCurrentTime === 'function')
      ? Number(root.getActivePlaybackCurrentTime()) || 0
      : 0;
    const duration = (typeof root.getActivePlaybackDuration === 'function')
      ? Number(root.getActivePlaybackDuration()) || 0
      : 0;
    const activeSource = (root.UnifiedPlaybackController && typeof root.UnifiedPlaybackController.getActiveSource === 'function')
      ? root.UnifiedPlaybackController.getActiveSource()
      : (isYtActive ? 'youtube' : 'local');
    return {
      isPlaying,
      isYtActive,
      isNativeLocalPlaying,
      activeSource,
      currentTime: isFinite(currentTime) && currentTime >= 0 ? currentTime : 0,
      duration: isFinite(duration) && duration >= 0 ? duration : 0
    };
  }

  function findActiveLineIndex(effectiveTime, dataOverride) {
    const data = Array.isArray(dataOverride) ? dataOverride : getSettings().getLyricsData();
    if (!data.length) return -1;
    const t = isFinite(effectiveTime) ? effectiveTime : 0;
    const firstTime = isFinite(data[0].time) ? data[0].time : 0;
    if (t < firstTime) return -1;
    let lo = 0;
    let hi = data.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const midTime = isFinite(data[mid].time) ? data[mid].time : 0;
      if (t >= midTime) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function resolveActiveIndex(effectiveTime, opts = {}) {
    const data = getSettings().getLyricsData();
    if (!data.length) return -1;
    let aIdx = findActiveLineIndex(effectiveTime, data);
    const skipHysteresis = !!opts.instant || bypassHysteresisOnce;
    bypassHysteresisOnce = false;
    if (
      !skipHysteresis &&
      lastActiveIdx >= 0 &&
      lastActiveIdx < data.length &&
      aIdx === lastActiveIdx - 1 &&
      effectiveTime >= (data[lastActiveIdx].time - 0.12)
    ) {
      aIdx = lastActiveIdx;
    }
    return aIdx;
  }

  function resolveWordProgress(lineObj, nextLineObj, effectiveTime) {
    if (!lineObj || !Array.isArray(lineObj.words) || !lineObj.words.length) {
      return { activeWordIdx: -1, fillPct: 0 };
    }
    const words = lineObj.words;
    let activeWordIdx = -1;
    for (let w = 0; w < words.length; w++) {
      if (effectiveTime >= words[w].time) activeWordIdx = w;
      else break;
    }
    let fillPct = 100;
    if (activeWordIdx >= 0) {
      const wStart = words[activeWordIdx].time;
      const wEnd = (activeWordIdx + 1 < words.length)
        ? words[activeWordIdx + 1].time
        : (nextLineObj ? nextLineObj.time : wStart + 0.65);
      const wDur = Math.max(0.08, wEnd - wStart);
      fillPct = Math.round(Math.max(0, Math.min(100, ((effectiveTime - wStart) / wDur) * 100)));
    }
    return { activeWordIdx, fillPct };
  }

  function findNextNonEmptyText(data, fromIdx) {
    if (!Array.isArray(data) || !data.length) return '';
    for (let k = Math.max(0, fromIdx + 1); k < data.length; k++) {
      const candidate = String(data[k]?.text || '').trim();
      if (candidate) return candidate;
    }
    return '';
  }

  function resolvePeekTexts(data, aIdx) {
    if (!Array.isArray(data) || !data.length) return { current: '', next: '' };
    if (aIdx < 0) return { current: data[0]?.text || '', next: data[1]?.text || '' };
    return {
      current: data[aIdx]?.text || '',
      next: findNextNonEmptyText(data, aIdx)
    };
  }

  function resolveYouTubeLyricsState() {
    const loadState = typeof root.ymsLyricsLoadState === 'string' ? root.ymsLyricsLoadState : 'idle';
    const data = getSettings().getLyricsData();
    if (loadState === 'loading') {
      return { state: 'loading', current: 'Đang tải lời bài hát...', isEmpty: true };
    }
    if (!data.length) {
      return { state: 'empty', current: 'Chưa có lời bài hát', isEmpty: true };
    }
    const snap = getPlaybackSnapshot();
    const aIdx = findActiveLineIndex(snap.currentTime + getSettings().getOffset(), data);
    if (aIdx < 0) {
      let hasNonEmpty = false;
      for (let k = 0; k < data.length; k++) {
        if (String(data[k]?.text || '').trim()) {
          hasNonEmpty = true;
          break;
        }
      }
      return { state: 'active', current: hasNonEmpty ? '♪' : '', isEmpty: true };
    }
    const current = String(data[aIdx]?.text || '').trim();
    if (!current) return { state: 'active', current: '♪', isEmpty: true };
    return { state: 'active', current, isEmpty: false };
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

  let loadingMsgTimer = null;

  function clearLoadingMsgTimer() {
    if (loadingMsgTimer !== null) {
      clearTimeout(loadingMsgTimer);
      loadingMsgTimer = null;
    }
  }

  function abortActiveLoads() {
    clearLoadingMsgTimer();
    if (root.activeLyricsAbortCtrl) {
      try { root.activeLyricsAbortCtrl.abort(); } catch (e) {}
      root.activeLyricsAbortCtrl = null;
    }
    if (root.activeTranslateAbortCtrl) {
      try { root.activeTranslateAbortCtrl.abort(); } catch (e) {}
      root.activeTranslateAbortCtrl = null;
    }
    inFlightTranslationGuard = null;
  }

  function setLastActiveIdx(idx) {
    lastActiveIdx = (typeof idx === 'number' && isFinite(idx)) ? idx : -1;
  }

  function getLastActiveIdx() {
    return lastActiveIdx;
  }

  function requestBypassHysteresis() {
    bypassHysteresisOnce = true;
  }

  function getSongCacheKey(song) {
    if (typeof root.getLyricsCacheKey === 'function') return root.getLyricsCacheKey(song);
    if (!song) return '';
    return song.key || song.videoId || song.fileName || `${song.title || ''}_${song.artist || ''}`;
  }

  async function fetchLyrics(song, targetToken) {
    const settings = getSettings();
    const activeToken = (typeof targetToken === 'number') ? targetToken : settings.getPlaybackToken();
    if (activeToken !== settings.getPlaybackToken() || !song) return;

    const songIdentityKey = getSongCacheKey(song);
    const guardKey = `${activeToken}:${songIdentityKey}`;
    if (songIdentityKey && root.ymsLyricsTrackKey === songIdentityKey) {
      if (root.ymsLyricsLoadState === 'ready' && settings.getLyricsData().length > 0) {
        root.ymsLyricsOwnerToken = activeToken;
        if (typeof root.syncLyricsRealTime === 'function') root.syncLyricsRealTime(true);
        return;
      }
      if (root.ymsLyricsLoadState === 'empty') {
        root.ymsLyricsOwnerToken = activeToken;
        return;
      }
      if (root.ymsLyricsLoadState === 'loading' && (root.activeLyricsAbortCtrl || inFlightLyricsGuardKey === guardKey)) {
        root.ymsLyricsOwnerToken = activeToken;
        return;
      }
    }

    const myLoadSeq = ++loadSeq;
    inFlightLyricsGuardKey = guardKey;
    abortActiveLoads();
    if (typeof root.resetLyricScrollController === 'function') root.resetLyricScrollController();

    const isStale = () => activeToken !== settings.getPlaybackToken() || myLoadSeq !== loadSeq;
    const render = (data) => {
      clearLoadingMsgTimer();
      if (isStale()) return;
      if (inFlightLyricsGuardKey === guardKey) inFlightLyricsGuardKey = null;
      if (typeof root.renderLyricsView === 'function') root.renderLyricsView(data, activeToken);
    };

    if (song.lrcText) {
      const parsedSync = parseLyricsText(song.lrcText);
      if (parsedSync.length > 0) {
        root.ymsLyricsTrackKey = songIdentityKey;
        root.ymsLyricsOwnerToken = activeToken;
        settings.setLyricsData(parsedSync);
        render(parsedSync);
        return;
      }
    }

    settings.setLyricsData([]);
    root.ymsLyricsLoadState = 'loading';
    root.ymsLyricsTrackKey = songIdentityKey;
    root.ymsLyricsOwnerToken = activeToken;
    lastActiveIdx = -1;

    clearLoadingMsgTimer();
    loadingMsgTimer = setTimeout(() => {
      loadingMsgTimer = null;
      if (isStale() || root.ymsLyricsLoadState !== 'loading') return;
      if (root.YMSLyricAnimation && typeof root.YMSLyricAnimation._recordDebug === 'function') {
        root.YMSLyricAnimation._recordDebug('loadingMsgShown', 1);
      }
      if (root.YMSLyricRenderer) {
        root.YMSLyricRenderer.showMessage('Đang tải lời bài hát...');
        root.YMSLyricRenderer.setPeekState('Đang tải lời bài hát...', '');
        root.YMSLyricRenderer.updateYouTubeLyricsDOM(
          { state: 'loading', current: 'Đang tải lời bài hát...', isEmpty: true },
          { instant: true }
        );
      }
    }, 120);
    if (root.YMSLyricAnimation) root.YMSLyricAnimation.markViewSyncDirty(false);
    if (root.YMSFloatingPiP && typeof root.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
      root.YMSFloatingPiP.notifyLyricsStateChanged('loading');
    }

    const cacheKey = songIdentityKey;

    if (!song.lrcText && song.hasLrc && song.key && typeof root.getSongLrcFromDB === 'function') {
      const dbLrc = await root.getSongLrcFromDB(song.key);
      if (isStale()) return;
      if (dbLrc) {
        const parsed = parseLyricsText(dbLrc);
        if (parsed.length > 0) {
          settings.setLyricsData(parsed);
          render(parsed);
          return;
        }
      }
    }

    if (!settings.getLyricsData().length && song.lrcUri && root.YMSNative && typeof root.YMSNative.getTrackLyrics === 'function') {
      try {
        const nativeLrcRes = await root.YMSNative.getTrackLyrics({ lrcUri: song.lrcUri, uri: song.uri });
        if (isStale()) return;
        if (nativeLrcRes && nativeLrcRes.success && nativeLrcRes.lrcText) {
          const parsed = parseLyricsText(nativeLrcRes.lrcText);
          if (parsed.length > 0) {
            song.hasLrc = true;
            settings.setLyricsData(parsed);
            if (cacheKey && typeof root.saveCachedLyricsToDB === 'function') {
              root.saveCachedLyricsToDB(cacheKey, parsed, { title: song.title, artist: song.artist || '' });
            }
            render(parsed);
            return;
          }
        }
      } catch (e) {}
    }

    if (typeof root.getCachedLyricsFromDB === 'function') {
      let cached = await root.getCachedLyricsFromDB(cacheKey);
      if (isStale()) return;
      if (!cached && song.fileName && song.fileName !== cacheKey) {
        const legacyCached = await root.getCachedLyricsFromDB(song.fileName);
        if (isStale()) return;
        if (legacyCached && Array.isArray(legacyCached.data) && legacyCached.data.length > 0) {
          if (!legacyCached.meta || !legacyCached.meta.title || legacyCached.meta.title === song.title) {
            cached = legacyCached;
          }
        }
      }
      if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
        const cleanCached = sanitizeLyricsArray(cached.data);
        if (cleanCached.length > 0) {
          settings.setLyricsData(cleanCached);
          render(cleanCached);
          return;
        }
      }
    }

    const missTs = cacheKey ? missCache.get(cacheKey) : null;
    const recentlyMissed = missTs && (Date.now() - missTs) < MISS_TTL_MS;
    const isOnline = (typeof navigator === 'undefined') ? false : navigator.onLine;

    if (isOnline && !recentlyMissed && song.title) {
      const reqCtrl = new AbortController();
      root.activeLyricsAbortCtrl = reqCtrl;
      const timed = createTimedAbortSignal(reqCtrl, 9000);
      try {
        const rawArtist = String(song.artist || '');
        const cleanArtist = rawArtist.includes('chưa biết') ? '' : rawArtist;
        const query = encodeURIComponent(`${song.title || ''} ${cleanArtist}`.trim());
        const res = await fetch(`https://lrclib.net/api/search?q=${query}`, { signal: timed.signal });
        if (isStale()) return;
        if (res && res.ok) {
          const data = await res.json();
          if (isStale()) return;
          if (Array.isArray(data) && data.length > 0) {
            const picked = data.find((d) => d && d.syncedLyrics) || data[0];
            let parsed = [];
            if (picked && picked.syncedLyrics) {
              parsed = parseLyricsText(picked.syncedLyrics);
            } else if (picked && picked.plainLyrics) {
              parsed = picked.plainLyrics.split('\n').filter((l) => l.trim()).map((l, i) => ({
                time: i * 4,
                text: l.trim(),
                words: null,
                isUntimed: true
              }));
            }
            if (parsed.length > 0) {
              settings.setLyricsData(parsed);
              if (cacheKey) {
                missCache.delete(cacheKey);
                if (typeof root.saveCachedLyricsToDB === 'function') {
                  root.saveCachedLyricsToDB(cacheKey, parsed, { title: song.title, artist: song.artist || '' });
                }
              }
            }
          }
        }
        if (!settings.getLyricsData().length && cacheKey && !isStale()) {
          if (missCache.size >= MISS_CACHE_MAX) {
            const firstKey = missCache.keys().next().value;
            if (firstKey !== undefined) missCache.delete(firstKey);
          }
          missCache.set(cacheKey, Date.now());
        }
      } catch (e) {
      } finally {
        timed.cleanup();
        if (root.activeLyricsAbortCtrl === reqCtrl) root.activeLyricsAbortCtrl = null;
      }
    }

    if (isStale()) {
      if (inFlightLyricsGuardKey === guardKey) inFlightLyricsGuardKey = null;
      return;
    }
    render(settings.getLyricsData());
  }

  async function translateLyricsToVietnamese(targetToken) {
    const settings = getSettings();
    const activeToken = (typeof targetToken === 'number') ? targetToken : settings.getPlaybackToken();
    const dataList = settings.getLyricsData();
    if (!dataList.length || !settings.isTranslateEnabled() || activeToken !== settings.getPlaybackToken()) return;

    const ytActive = (root.UnifiedPlaybackController && root.UnifiedPlaybackController.getActiveSource() === 'youtube')
      ? (root.YouTubeEngine && typeof root.YouTubeEngine.getCurrentTrack === 'function' ? root.YouTubeEngine.getCurrentTrack() : null)
      : null;
    const safeCurIdx = typeof root.curIndex === 'number' ? root.curIndex : -1;
    const safeAllSongs = Array.isArray(root.allSongs) ? root.allSongs : [];
    const activeLocal = (!ytActive && safeCurIdx !== -1 && safeAllSongs[safeCurIdx]) ? safeAllSongs[safeCurIdx] : null;
    const songKey = ytActive ? `yt_${ytActive.videoId}` : (activeLocal ? getSongCacheKey(activeLocal) : '');
    const guardKey = `${activeToken}:${songKey}`;
    if (inFlightTranslationGuard === guardKey) return;
    inFlightTranslationGuard = guardKey;

    if (root.activeTranslateAbortCtrl) {
      try { root.activeTranslateAbortCtrl.abort(); } catch (e) {}
    }
    const transCtrl = new AbortController();
    root.activeTranslateAbortCtrl = transCtrl;

    const batchSize = 12;
    let updatedAny = false;
    let showedCachedSub = false;
    const isStale = () => !settings.isTranslateEnabled() || activeToken !== settings.getPlaybackToken() || root.activeTranslateAbortCtrl !== transCtrl;
    const isOnline = (typeof navigator === 'undefined') ? false : navigator.onLine;

    try {
      for (let start = 0; start < dataList.length; start += batchSize) {
        if (isStale()) return;
        const batch = dataList.slice(start, start + batchSize);
        const uncachedIndices = [];
        const textsToTranslate = [];

        for (let offset = 0; offset < batch.length; offset++) {
          const idx = start + offset;
          const item = batch[offset];
          if (item.translatedText) {
            if (root.YMSLyricRenderer) root.YMSLyricRenderer.applyTranslatedText(idx, item.translatedText, false);
            showedCachedSub = true;
          } else if (item.text && !isInstrumentalText(item.text)) {
            uncachedIndices.push(idx);
            textsToTranslate.push(item.text);
          }
        }

        if (textsToTranslate.length > 0 && isOnline) {
          const timed = createTimedAbortSignal(transCtrl, 9000);
          try {
            const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t&q=${encodeURIComponent(textsToTranslate.join('\n'))}`;
            const res = await fetch(url, { signal: timed.signal });
            if (isStale()) return;
            if (!res || !res.ok) continue;
            const data = await res.json();
            if (isStale()) return;
            if (!Array.isArray(data) || !Array.isArray(data[0])) continue;
            const splitLines = data[0].map((seg) => (seg && seg[0]) ? seg[0] : '').join('').split('\n');
            for (let k = 0; k < uncachedIndices.length; k++) {
              const realIdx = uncachedIndices[k];
              const transLine = (splitLines[k] || '').trim();
              if (transLine && dataList[realIdx]) {
                dataList[realIdx].translatedText = transLine;
                if (root.YMSLyricRenderer) root.YMSLyricRenderer.applyTranslatedText(realIdx, transLine, false);
                updatedAny = true;
              }
            }
          } catch (e) {
          } finally {
            timed.cleanup();
          }
        }
      }
      if (updatedAny && songKey && activeToken === settings.getPlaybackToken() && typeof root.saveCachedLyricsToDB === 'function') {
        root.saveCachedLyricsToDB(songKey, dataList, activeLocal ? { title: activeLocal.title, artist: activeLocal.artist } : null);
      }
      if ((updatedAny || showedCachedSub) && activeToken === settings.getPlaybackToken() && root.YMSLyricAnimation) {
        root.YMSLyricAnimation.handleTranslationApplied();
      }
    } finally {
      if (inFlightTranslationGuard === guardKey) inFlightTranslationGuard = null;
      if (root.activeTranslateAbortCtrl === transCtrl) root.activeTranslateAbortCtrl = null;
    }
  }

  function clearInFlightLoadGuard() {
    inFlightLyricsGuardKey = null;
  }

  root.YMSLyricCore = {
    parseTimeTag,
    parseLyricsText,
    sanitizeLyricsArray,
    isInstrumentalText,
    getPlaybackSnapshot,
    findActiveLineIndex,
    resolveActiveIndex,
    resolveWordProgress,
    findNextNonEmptyText,
    resolvePeekTexts,
    resolveYouTubeLyricsState,
    abortActiveLoads,
    clearInFlightLoadGuard,
    setLastActiveIdx,
    getLastActiveIdx,
    requestBypassHysteresis,
    getSongCacheKey,
    fetchLyrics,
    translateLyricsToVietnamese
  };
})(typeof window !== 'undefined' ? window : globalThis);
