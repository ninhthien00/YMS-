/* ==========================================================================
   YMS Unified Audio Engine, Waveform Scrubbing & 10-Band Equalizer
   - Single decoupled playback state machine supporting Local + YouTube sources
   - Zero unwanted autoplay after restart or tab switching
   - Deferred DOM & <audio> binding initialized explicitly via initAudioEngine()
   ========================================================================== */
'use strict';

let lastSecCurr = -1;
let lastSecDur = -1;

const WAVEFORM_PEAK_CACHE_MAX = 40;
const waveformPeakCache = new Map();

let cachedTimeCurrEl = null;
let cachedTimeDurEl = null;
let cachedWaveContainerEl = null;
let cachedArtistEl = null;
let cachedMiniArtistEl = null;
let cachedHvTitleEl = null;
let cachedHvArtistEl = null;
let cachedCurvedLabelEl = null;
let cachedSpecBadgeEl = null;

function getCachedAudioEl(ref, id) {
  if (ref && ref.isConnected) return ref;
  return document.getElementById(id);
}

const NativeAudioBridgeState = window.NativeAudioBridgeState = {
  usingNative: false,
  nativeQueueActive: false,
  hasHybridYouTube: false,
  trackKey: '',
  trackUri: '',
  trackGeneration: 0,
  nativeSessionId: '',
  lastStateVersion: 0,
  queueIndex: -1,
  queueTrackIds: [],
  isPlaying: false,
  positionSec: 0,
  durationSec: 0,
  updatedPerfMs: 0,
  queueSignature: '',
  shuffleEnabled: false,
  repeatMode: 0,
  eqHardwareSupported: true,
  lastSnapshotAt: 0
};

function shouldUseNativeLocalAudioEngine() {
  return !!(
    typeof window !== 'undefined' &&
    window.YMSNativeBridge &&
    typeof window.YMSNativeBridge.isAvailable === 'function' &&
    window.YMSNativeBridge.isAvailable() &&
    typeof window.YMSNativeBridge.nativeLoadQueueAndPlay === 'function'
  );
}

function canSongPlayNatively(song) {
  if (!shouldUseNativeLocalAudioEngine() || !song || !song.uri || song.missing) return false;
  if (typeof isNativePlayableTrackUri === 'function') {
    return isNativePlayableTrackUri(song.uri);
  }
  return /^(content|file):\/\//i.test(String(song.uri));
}

function silenceWebViewAudioElement() {
  if (typeof audio === 'undefined' || !audio) return;
  try {
    if (!audio.paused) audio.pause();
  } catch (e) {}
  if (audio.src && String(audio.src).startsWith('blob:')) {
    try { URL.revokeObjectURL(audio.src); } catch (e) {}
  }
  try {
    if (audio.hasAttribute('src') || audio.src) {
      audio.removeAttribute('src');
      audio.load();
    }
  } catch (e) {}
}

function toNativeTrackDescriptor(song) {
  if (!song || !song.uri || song.missing) return null;
  const cachedArt = (typeof getCachedNativeArtworkForSong === 'function')
    ? getCachedNativeArtworkForSong(song)
    : '';
  const coverUri = cachedArt || ((song.coverUri && /^(content|file|https?):\/\//i.test(String(song.coverUri))) ? String(song.coverUri) : '');
  return {
    key: String(song.key || song.fileName || song.uri),
    uri: String(song.uri),
    title: String(song.title || song.fileName || 'YMS Music'),
    artist: String(song.artist || 'Nghệ sĩ chưa biết'),
    album: String(song.album || song.folder || 'YMS Music'),
    coverUri: coverUri,
    albumId: (typeof song.albumId === 'number' && song.albumId > 0) ? song.albumId : -1,
    sourceType: String(song.sourceType || ''),
    durationMs: song.duration > 0 ? Math.round(Number(song.duration) * 1000) : 0,
    fileName: String(song.fileName || '')
  };
}

function buildNativeQueueDescriptor(targetSongIdx) {
  const targetSong = (targetSongIdx >= 0 && targetSongIdx < allSongs.length) ? allSongs[targetSongIdx] : null;
  const qState = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getQueueState === 'function')
    ? UnifiedPlaybackController.getQueueState()
    : { items: [], index: -1, playlistId: null };

  if (Array.isArray(qState.items) && qState.items.length > 0 && qState.index >= 0) {
    const hasYouTube = qState.items.some(it => it && (it.source === 'youtube' || (!it.source && it.videoId)));
    if (hasYouTube && targetSong) {
      const single = toNativeTrackDescriptor(targetSong);
      const sKey = single ? single.key : '';
      return {
        items: single ? [single] : [],
        currentIndex: 0,
        queueSignature: `hyb:${qState.playlistId || 'q'}:${qState.index}:${sKey}`,
        playlistId: qState.playlistId ? String(qState.playlistId) : '',
        queueTitle: qState.playlistTitle ? String(qState.playlistTitle) : '',
        hasHybridYouTube: true
      };
    }

    const items = [];
    let exactMappedIndex = -1;
    let fallbackMappedIndex = -1;
    const targetKey = targetSong ? getSongPrimaryKey(targetSong) : '';
    const lookup = typeof getLocalSongsLookupMap === 'function' ? getLocalSongsLookupMap() : null;
    for (let i = 0; i < qState.items.length; i++) {
      const it = qState.items[i];
      if (!it || it.source === 'youtube') continue;
      let match = lookup && it.key ? lookup.get(it.key) : null;
      if (!match && typeof findLocalSongIndexByIdentity === 'function') {
        const mIdx = findLocalSongIndexByIdentity(allSongs, { key: it.key, uri: it.uri, fileName: it.fileName });
        if (mIdx >= 0) match = allSongs[mIdx];
      } else if (!match && lookup && it.fileName) {
        match = lookup.get(it.fileName);
      }
      if (!match || !canSongPlayNatively(match)) continue;
      const desc = toNativeTrackDescriptor(match);
      if (!desc) continue;
      if (i === qState.index) {
        exactMappedIndex = items.length;
      } else if (fallbackMappedIndex === -1 && targetKey && getSongPrimaryKey(match) === targetKey) {
        fallbackMappedIndex = items.length;
      }
      items.push(desc);
    }
    const mappedIndex = exactMappedIndex >= 0 ? exactMappedIndex : fallbackMappedIndex;
    const firstKey = items.length ? items[0].key : '';
    const lastKey = items.length ? items[items.length - 1].key : '';
    return {
      items,
      currentIndex: Math.max(0, mappedIndex),
      queueSignature: `cust:${qState.playlistId || 'ad_hoc'}:${items.length}:${firstKey}:${lastKey}`,
      playlistId: qState.playlistId ? String(qState.playlistId) : '',
      queueTitle: qState.playlistTitle ? String(qState.playlistTitle) : '',
      hasHybridYouTube: false
    };
  }

  const items = [];
  let mappedIndex = -1;
  for (let i = 0; i < allSongs.length; i++) {
    const s = allSongs[i];
    if (!canSongPlayNatively(s)) continue;
    const desc = toNativeTrackDescriptor(s);
    if (!desc) continue;
    if (i === targetSongIdx) mappedIndex = items.length;
    items.push(desc);
  }
  const firstKey = items.length ? items[0].key : '';
  const lastKey = items.length ? items[items.length - 1].key : '';
  return {
    items,
    currentIndex: Math.max(0, mappedIndex),
    queueSignature: `lib:${allSongs.length}:${items.length}:${firstKey}:${lastKey}`,
    playlistId: '',
    queueTitle: '',
    hasHybridYouTube: false
  };
}

let _nativeEqSyncTimer = null;
function syncEqToNativeDebounced(immediate = false) {
  if (!shouldUseNativeLocalAudioEngine()) return;
  const push = () => {
    _nativeEqSyncTimer = null;
    if (!NativeAudioBridgeState.usingNative) return;
    window.YMSNativeBridge.nativeSyncEqualizer({
      enabled: !!window.eqEnabled,
      gains: Array.isArray(window.savedEqGains) ? [...window.savedEqGains] : new Array(10).fill(0)
    }).catch(() => {});
  };
  if (immediate) {
    if (_nativeEqSyncTimer) {
      clearTimeout(_nativeEqSyncTimer);
      _nativeEqSyncTimer = null;
    }
    push();
    return;
  }
  if (_nativeEqSyncTimer) clearTimeout(_nativeEqSyncTimer);
  _nativeEqSyncTimer = setTimeout(push, 45);
}

function getActivePlaybackDuration() {
  if (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube') {
    return (typeof YouTubeEngine !== 'undefined' ? YouTubeEngine.getDuration() : 0) || 0;
  }
  if (NativeAudioBridgeState.usingNative) {
    if (NativeAudioBridgeState.durationSec > 0) return NativeAudioBridgeState.durationSec;
    if (curIndex >= 0 && allSongs[curIndex] && allSongs[curIndex].duration > 0) return allSongs[curIndex].duration;
    return 0;
  }
  if (audio && isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  if (curIndex >= 0 && allSongs[curIndex] && allSongs[curIndex].duration > 0) return allSongs[curIndex].duration;
  return 0;
}

function getActivePlaybackCurrentTime() {
  if (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube') {
    return (typeof YouTubeEngine !== 'undefined' ? YouTubeEngine.getCurrentTime() : 0) || 0;
  }
  if (NativeAudioBridgeState.usingNative) {
    let pos = Math.max(0, Number(NativeAudioBridgeState.positionSec || 0));
    if (NativeAudioBridgeState.isPlaying && NativeAudioBridgeState.updatedPerfMs > 0) {
      const nowPerf = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      pos += Math.max(0, (nowPerf - NativeAudioBridgeState.updatedPerfMs) / 1000);
    }
    const dur = getActivePlaybackDuration();
    return dur > 0 ? Math.min(dur, pos) : pos;
  }
  if (audio && audio.src && isFinite(audio.currentTime)) return audio.currentTime;
  if (pendingRestoreSeek && pendingRestoreSeek.source === 'local') return pendingRestoreSeek.position || 0;
  return (audio && isFinite(audio.currentTime)) ? audio.currentTime : 0;
}

function seekActivePlayback(targetSec) {
  const dur = getActivePlaybackDuration();
  const clamped = dur > 0 ? Math.max(0, Math.min(dur, targetSec)) : Math.max(0, targetSec);
  if (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube') {
    if (pendingRestoreSeek && pendingRestoreSeek.source === 'youtube') {
      pendingRestoreSeek.position = clamped;
    }
    if (typeof YouTubeEngine !== 'undefined') YouTubeEngine.seekTo(clamped);
    if (dur > 0) {
      updateWaveformProgress(clamped / dur);
      cachedTimeCurrEl = getCachedAudioEl(cachedTimeCurrEl, 'time-curr');
      if (cachedTimeCurrEl) cachedTimeCurrEl.innerText = fmtTime(clamped);
    }
    if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(false);
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
    if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyPositionSeek === 'function') {
      window.YMSFloatingPiP.notifyPositionSeek(clamped);
    }
    return;
  }
  if (pendingRestoreSeek && pendingRestoreSeek.source === 'local') {
    pendingRestoreSeek.position = clamped;
  }
  if (NativeAudioBridgeState.usingNative) {
    NativeAudioBridgeState.positionSec = clamped;
    NativeAudioBridgeState.updatedPerfMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
      window.YMSNativeBridge.sendMediaCommand({
        command: 'seek',
        positionMs: Math.round(clamped * 1000),
        position: clamped
      }).catch(() => {});
    }
  } else if (audio && audio.src && isFinite(audio.duration) && audio.duration > 0) {
    audio.currentTime = Math.min(audio.duration, clamped);
  }
  if (dur > 0) {
    updateWaveformProgress(clamped / dur);
    cachedTimeCurrEl = getCachedAudioEl(cachedTimeCurrEl, 'time-curr');
    if (cachedTimeCurrEl) cachedTimeCurrEl.innerText = fmtTime(clamped);
    lastSecCurr = Math.floor(clamped);
  }
  if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(false);
  if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.notifyPositionSeek === 'function') {
    window.YMSFloatingPiP.notifyPositionSeek(clamped);
  }
}

/* ==========================================
   WAVEFORM SEEKBAR
   ========================================== */
const WAVE_BAR_COUNT = 54;
let cachedWaveBars = [];
let lastActiveWaveIdx = -1;

function generateWaveHeights(seedStr) {
  let hash = 2166136261;
  const s = String(seedStr || 'YMS_DEFAULT');
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars = [];
  for (let i = 0; i < WAVE_BAR_COUNT; i++) {
    hash ^= hash << 13; hash ^= hash >>> 17; hash ^= hash << 5;
    const norm = ((hash >>> 0) % 100) / 100;
    const envelope = Math.sin((i / WAVE_BAR_COUNT) * Math.PI) * 0.45 + 0.55;
    bars.push(Math.max(18, Math.round((norm * 0.72 + 0.28) * envelope * 100)));
  }
  return bars;
}

let _waveEnterCleanupTimer = null;
let _renderedWaveformTrackKey = '';
function renderWaveformBars(heights, trackKey = '', forceAnimate = false) {
  cachedWaveContainerEl = getCachedAudioEl(cachedWaveContainerEl, 'wave-bars-container');
  const container = cachedWaveContainerEl;
  if (!container || !Array.isArray(heights) || !heights.length) return;

  const resolvedTrackKey = trackKey ? String(trackKey) : '';
  if (!forceAnimate &&
      resolvedTrackKey &&
      _renderedWaveformTrackKey === resolvedTrackKey &&
      cachedWaveBars.length === heights.length &&
      container.children.length === heights.length) {
    return;
  }

  _renderedWaveformTrackKey = resolvedTrackKey;
  lastActiveWaveIdx = -1;

  if (cachedWaveBars.length === heights.length && container.children.length === heights.length) {
    for (let i = 0; i < heights.length; i++) {
      const bar = cachedWaveBars[i];
      bar.style.height = `${heights[i]}%`;
      bar.className = 'wave-bar wave-enter';
    }
  } else {
    const frag = document.createDocumentFragment();
    cachedWaveBars = [];
    for (let i = 0; i < heights.length; i++) {
      const bar = document.createElement('div');
      bar.className = 'wave-bar wave-enter';
      bar.style.setProperty('--bar-i', i);
      bar.style.height = `${heights[i]}%`;
      frag.appendChild(bar);
      cachedWaveBars.push(bar);
    }
    container.innerHTML = '';
    container.appendChild(frag);
  }

  if (_waveEnterCleanupTimer) clearTimeout(_waveEnterCleanupTimer);
  _waveEnterCleanupTimer = setTimeout(() => {
    _waveEnterCleanupTimer = null;
    for (let i = 0; i < cachedWaveBars.length; i++) {
      cachedWaveBars[i].classList.remove('wave-enter');
    }
  }, 560);
}

function rememberWaveformPeaks(key, heights) {
  if (!key || !Array.isArray(heights) || !heights.length) return;
  if (waveformPeakCache.has(key)) waveformPeakCache.delete(key);
  waveformPeakCache.set(key, heights);
  while (waveformPeakCache.size > WAVEFORM_PEAK_CACHE_MAX) {
    const oldest = waveformPeakCache.keys().next().value;
    if (oldest === undefined) break;
    waveformPeakCache.delete(oldest);
  }
}

let sharedWaveDecodeCtx = null;
function getSharedWaveDecodeCtx() {
  if (sharedWaveDecodeCtx && sharedWaveDecodeCtx.state !== 'closed') return sharedWaveDecodeCtx;
  if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state !== 'closed' && typeof audioCtx.decodeAudioData === 'function') {
    return audioCtx;
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  sharedWaveDecodeCtx = new AudioCtx();
  return sharedWaveDecodeCtx;
}

async function extractRealAudioWaveform(fileObj, targetToken = playbackToken, peakCacheKey = '') {
  if (!fileObj || !(fileObj instanceof Blob)) return;
  if (targetToken !== playbackToken) return;

  const key = peakCacheKey || (fileObj.name ? `${fileObj.name}:${fileObj.size}` : '');
  if (key && waveformPeakCache.has(key)) {
    const cached = waveformPeakCache.get(key);
    waveformPeakCache.delete(key);
    waveformPeakCache.set(key, cached);
    renderWaveformBars(cached, key, true);
    syncActiveWaveformProgress();
    return;
  }

  if (typeof window !== 'undefined' && window.YMSPerf && typeof window.YMSPerf.getProfile === 'function') {
    const prof = window.YMSPerf.getProfile();
    if (prof && prof.waveformAudioDecode === false) return;
  }

  try {
    const decodeCtx = getSharedWaveDecodeCtx();
    if (!decodeCtx) return;
    const arrayBuf = await fileObj.slice(0, Math.min(fileObj.size, 512 * 1024)).arrayBuffer();
    if (targetToken !== playbackToken) return;
    const audioBuf = await decodeCtx.decodeAudioData(arrayBuf);
    if (targetToken !== playbackToken) return;
    const rawData = audioBuf.getChannelData(0);
    const blockSize = Math.max(1, Math.floor(rawData.length / WAVE_BAR_COUNT));
    const peaks = [];
    let maxPeak = 0.01;
    for (let i = 0; i < WAVE_BAR_COUNT; i++) {
      let sum = 0;
      const start = i * blockSize;
      for (let j = 0; j < blockSize; j += 8) {
        sum += Math.abs(rawData[start + j] || 0);
      }
      const avg = sum / Math.max(1, blockSize / 8);
      if (avg > maxPeak) maxPeak = avg;
      peaks.push(avg);
    }
    if (targetToken !== playbackToken) return;
    const normalized = peaks.map(p => Math.max(16, Math.round((p / maxPeak) * 96)));
    if (key) rememberWaveformPeaks(key, normalized);
    renderWaveformBars(normalized, key, true);
    syncActiveWaveformProgress();
  } catch (e) {}
}

function updateWaveformProgress(progressRatio) {
  const clampedRatio = Math.max(0, Math.min(1, Number(progressRatio) || 0));
  if (typeof window.updateMiniPlayerProgress === 'function') {
    window.updateMiniPlayerProgress(clampedRatio);
  }
  const len = cachedWaveBars.length;
  if (!len) return;
  const activeCount = Math.min(len - 1, Math.floor(clampedRatio * len));
  if (activeCount === lastActiveWaveIdx) return;

  const prevCount = lastActiveWaveIdx;
  lastActiveWaveIdx = activeCount;

  if (prevCount < 0) {
    for (let i = 0; i < len; i++) {
      const bar = cachedWaveBars[i];
      const dist = Math.abs(i - activeCount);
      bar.classList.toggle('played', i < activeCount);
      bar.classList.toggle('head', dist === 0);
      bar.classList.toggle('near-head-1', dist === 1);
      bar.classList.toggle('near-head-2', dist === 2);
    }
    return;
  }

  const lo = Math.max(0, Math.min(prevCount, activeCount) - 2);
  const hi = Math.min(len - 1, Math.max(prevCount, activeCount) + 2);
  for (let i = lo; i <= hi; i++) {
    const bar = cachedWaveBars[i];
    const dist = Math.abs(i - activeCount);
    bar.classList.toggle('played', i < activeCount);
    bar.classList.toggle('head', dist === 0);
    bar.classList.toggle('near-head-1', dist === 1);
    bar.classList.toggle('near-head-2', dist === 2);
  }
}

function syncActiveWaveformProgress() {
  const dur = getActivePlaybackDuration();
  const curr = getActivePlaybackCurrentTime();
  if (dur > 0) {
    updateWaveformProgress(curr / dur);
    const secC = Math.floor(curr);
    const secD = Math.floor(dur);
    if (secC !== lastSecCurr) {
      lastSecCurr = secC;
      cachedTimeCurrEl = getCachedAudioEl(cachedTimeCurrEl, 'time-curr');
      if (cachedTimeCurrEl) cachedTimeCurrEl.innerText = fmtTime(curr);
    }
    if (secD !== lastSecDur) {
      lastSecDur = secD;
      cachedTimeDurEl = getCachedAudioEl(cachedTimeDurEl, 'time-dur');
      if (cachedTimeDurEl) cachedTimeDurEl.innerText = fmtTime(dur);
    }
  }
}
window.syncActiveWaveformProgress = syncActiveWaveformProgress;

function initWaveformScrubbing() {
  const wrapper = document.getElementById('wave-seek-wrapper');
  if (!wrapper || wrapper.dataset.scrubBound === '1') return;
  wrapper.dataset.scrubBound = '1';
  let scrubbing = false;
  let lastClientX = 0;
  const calcRatio = (clientX) => {
    const rect = wrapper.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };
  const onMove = (clientX) => {
    lastClientX = clientX;
    const dur = getActivePlaybackDuration();
    if (!dur) return;
    const ratio = calcRatio(clientX);
    updateWaveformProgress(ratio);
    const tc = document.getElementById('time-curr');
    if (tc) tc.innerText = fmtTime(ratio * dur);
  };
  const onEnd = (clientX) => {
    if (!scrubbing) return;
    scrubbing = false;
    window.isSeekScrubbing = false;
    wrapper.classList.remove('scrubbing');
    const dur = getActivePlaybackDuration();
    if (dur) {
      const finalX = (typeof clientX === 'number' && !isNaN(clientX)) ? clientX : lastClientX;
      const ratio = calcRatio(finalX);
      const targetSec = ratio * dur;
      seekActivePlayback(targetSec);
      updateWaveformProgress(ratio);
      const tc = document.getElementById('time-curr');
      if (tc) tc.innerText = fmtTime(targetSec);
      lastSecCurr = Math.floor(targetSec);
      if (typeof resumeAutoScroll === 'function') resumeAutoScroll(true);
      if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(false);
      if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), false);
      vibrate();
    }
  };
  wrapper.addEventListener('touchstart', e => { scrubbing = true; window.isSeekScrubbing = true; wrapper.classList.add('scrubbing'); onMove(e.touches[0].clientX); }, { passive: true });
  wrapper.addEventListener('touchmove', e => { if (scrubbing) onMove(e.touches[0].clientX); }, { passive: true });
  wrapper.addEventListener('touchend', e => { onEnd(e.changedTouches[0] ? e.changedTouches[0].clientX : lastClientX); }, { passive: true });
  wrapper.addEventListener('touchcancel', () => { onEnd(lastClientX); }, { passive: true });
  wrapper.addEventListener('mousedown', e => { scrubbing = true; window.isSeekScrubbing = true; wrapper.classList.add('scrubbing'); onMove(e.clientX); });
  window.addEventListener('mousemove', e => { if (scrubbing) onMove(e.clientX); });
  window.addEventListener('mouseup', e => { if (scrubbing) onEnd(e.clientX); });
}

/* ==========================================
   10-BAND EQUALIZER
   ========================================== */
let eqPersistTimer = null;

function detectMatchingEqPreset(gains) {
  if (!Array.isArray(gains) || gains.length !== EQ_FREQS.length) return 'custom';
  for (const [name, vals] of Object.entries(EQ_PRESETS)) {
    let match = true;
    for (let i = 0; i < vals.length; i++) {
      if (Math.abs((Number(gains[i]) || 0) - vals[i]) > 0.01) {
        match = false;
        break;
      }
    }
    if (match) return name;
  }
  return 'custom';
}

function flushEqStorage() {
  if (eqPersistTimer) {
    clearTimeout(eqPersistTimer);
    eqPersistTimer = null;
  }
  safeSetStorage('yms_eq_gains_10', JSON.stringify(savedEqGains));
  safeSetStorage('yms_eq_preset', savedEqPreset || 'custom');
  safeSetStorage('yms_eq_enabled', eqEnabled ? 'true' : 'false');
}

function scheduleEqStorageFlush(immediate = false) {
  if (immediate) {
    flushEqStorage();
    return;
  }
  if (eqPersistTimer) clearTimeout(eqPersistTimer);
  eqPersistTimer = setTimeout(() => {
    eqPersistTimer = null;
    flushEqStorage();
  }, 140);
}

function applyEqGainToFilter(index, targetDb) {
  syncEqToNativeDebounced(false);
  if (typeof eqBands === 'undefined') return;
  const filter = eqBands[index];
  if (!filter || !filter.gain) return;
  const effDb = eqEnabled ? targetDb : 0;
  try {
    if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'running' && typeof filter.gain.setTargetAtTime === 'function') {
      const now = Number(audioCtx.currentTime || 0);
      if (typeof filter.gain.cancelScheduledValues === 'function') {
        filter.gain.cancelScheduledValues(now);
      }
      filter.gain.setTargetAtTime(effDb, now, 0.015);
      return;
    }
  } catch (e) {}
  filter.gain.value = effDb;
}

function syncAllEqFiltersToEngine() {
  for (let i = 0; i < EQ_FREQS.length; i++) {
    applyEqGainToFilter(i, savedEqGains[i] || 0);
  }
  syncEqToNativeDebounced(true);
}

function setEqEnabled(enabled, silent = false) {
  window.eqEnabled = !!enabled;
  syncAllEqFiltersToEngine();
  flushEqStorage();
  if (!silent) {
    showToast(window.eqEnabled ? 'Đã bật Equalizer 10 dải' : 'Đã tắt Equalizer (Bypass 0dB)');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  return window.eqEnabled;
}

function getEqState() {
  return {
    enabled: eqEnabled,
    preset: savedEqPreset || detectMatchingEqPreset(savedEqGains),
    gains: [...savedEqGains]
  };
}

function renderSingleEqFaderVisual(index, dbVal) {
  const clamped = Math.max(-12, Math.min(12, dbVal));
  const pctFromTop = ((12 - clamped) / 24) * 100;
  const thumb = document.getElementById(`eq-thumb-${index}`);
  const fill = document.getElementById(`eq-fill-${index}`);
  const lbl = document.getElementById(`eq-db-${index}`);
  if (lbl) lbl.innerText = clamped > 0 ? `+${clamped}` : `${clamped}`;
  if (thumb) thumb.style.top = `${pctFromTop}%`;
  if (fill) {
    if (clamped >= 0) { fill.style.top = `${pctFromTop}%`; fill.style.height = `${50 - pctFromTop}%`; }
    else { fill.style.top = `50%`; fill.style.height = `${pctFromTop - 50}%`; }
  }
}

function updateEqBand(index, val, options = {}) {
  if (index < 0 || index >= EQ_FREQS.length) return;
  const opts = (typeof options === 'object' && options) ? options : {};
  const numVal = isFinite(Number(val)) ? Number(val) : 0;
  const snapped = Math.round(numVal * 2) / 2;
  const clamped = Math.max(-12, Math.min(12, snapped));
  savedEqGains[index] = clamped;
  renderSingleEqFaderVisual(index, clamped);
  applyEqGainToFilter(index, clamped);
  if (!opts.skipPresetSync) {
    window.savedEqPreset = detectMatchingEqPreset(savedEqGains);
    setSegmentedActive('seg-eq-preset', window.savedEqPreset === 'custom' ? '__none__' : window.savedEqPreset);
  }
  if (!opts.deferSave) {
    scheduleEqStorageFlush(false);
  }
}

function build10BandEqUI() {
  const grid = document.getElementById('eq-10-grid');
  if (!grid) return;
  grid.innerHTML = '';
  EQ_FREQS.forEach((freq, i) => {
    const val = savedEqGains[i] || 0;
    const col = document.createElement('div');
    col.className = 'eq-col';
    col.innerHTML = `
      <span class="eq-db-val" id="eq-db-${i}">${val > 0 ? '+' + val : val}</span>
      <div class="eq-fader-zone" id="eq-zone-${i}">
        <div class="eq-fader-track">
          <div class="eq-fader-center-tick"></div>
          <div class="eq-fader-fill" id="eq-fill-${i}"></div>
          <div class="eq-fader-thumb" id="eq-thumb-${i}"></div>
        </div>
      </div>
      <span class="eq-label">${EQ_LABELS[i]}</span>
    `;
    grid.appendChild(col);
    renderSingleEqFaderVisual(i, val);

    const zone = col.querySelector(`#eq-zone-${i}`);
    const calcDbFromPointer = (clientY) => {
      const rect = zone.getBoundingClientRect();
      const usableH = Math.max(1, rect.height - 12);
      const relY = Math.max(0, Math.min(usableH, clientY - rect.top - 6));
      return ((1 - (relY / usableH)) * 24) - 12;
    };
    let isDraggingBand = false;
    zone.addEventListener('pointerdown', (e) => {
      e.preventDefault(); isDraggingBand = true;
      if (zone.setPointerCapture) zone.setPointerCapture(e.pointerId);
      updateEqBand(i, calcDbFromPointer(e.clientY), { deferSave: true });
      vibrate();
    });
    zone.addEventListener('pointermove', (e) => {
      if (isDraggingBand) {
        e.preventDefault();
        updateEqBand(i, calcDbFromPointer(e.clientY), { deferSave: true });
      }
    });
    const endDrag = (e) => {
      if (!isDraggingBand) return;
      isDraggingBand = false;
      scheduleEqStorageFlush(true);
      if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
      if (zone.releasePointerCapture && e.pointerId !== undefined) { try { zone.releasePointerCapture(e.pointerId); } catch (err) {} }
    };
    zone.addEventListener('pointerup', endDrag);
    zone.addEventListener('pointercancel', endDrag);
  });

  const resolvedPreset = (savedEqPreset && EQ_PRESETS[savedEqPreset] && detectMatchingEqPreset(savedEqGains) === savedEqPreset)
    ? savedEqPreset
    : detectMatchingEqPreset(savedEqGains);
  window.savedEqPreset = resolvedPreset;
  setSegmentedActive('seg-eq-preset', resolvedPreset === 'custom' ? '__none__' : resolvedPreset);
}

function applyEqPreset(preset, silent = false) {
  const targetKey = EQ_PRESETS[preset] ? preset : 'flat';
  const gains = EQ_PRESETS[targetKey];
  gains.forEach((v, i) => updateEqBand(i, v, { skipPresetSync: true, deferSave: true }));
  window.savedEqPreset = targetKey;
  if (!eqEnabled && targetKey !== 'flat') {
    window.eqEnabled = true;
    syncAllEqFiltersToEngine();
  }
  scheduleEqStorageFlush(true);
  setSegmentedActive('seg-eq-preset', targetKey);
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (!silent) {
    showToast(targetKey === 'flat' ? 'EQ: FLAT (0dB)' : `EQ: ${targetKey.toUpperCase()}`);
    vibrate();
  }
}

window.setEqEnabled = setEqEnabled;
window.applyEqPreset = applyEqPreset;
window.updateEqBand = updateEqBand;
window.detectMatchingEqPreset = detectMatchingEqPreset;
window.scheduleEqStorageFlush = scheduleEqStorageFlush;

/* ==========================================
   UNIFIED VINYL DISC, CURVED TEXT & COVER ROTATION CONTROLLER
   - Single 26000ms revolution timing shared by .vinyl-disc (includes .vinyl-svg-text) & #vinyl-cover-rotor
   - Exact pause/resume phase preservation with zero jump on track change or layout toggle
   ========================================== */
const YMSVinylRotation = (() => {
  const SPIN_PERIOD_MS = 26000;
  const WAAPI_WATCHDOG_MS = 450;
  let phaseMs = 0;
  let discAnim = null;
  let discElRef = null;
  let coverAnim = null;
  let coverElRef = null;
  let lastPlayingFlag = false;
  let fallbackRunning = false;
  let fallbackStartedAtMs = 0;
  let forceCssFallback = false;
  let waapiWatchTimer = null;
  let waapiWatchStartTime = null;
  let waapiWatchStartPerf = 0;
  let lastSyncedShouldSpin = false;

  function normPhase(ms) {
    const n = Number(ms);
    if (!isFinite(n)) return 0;
    return ((n % SPIN_PERIOD_MS) + SPIN_PERIOD_MS) % SPIN_PERIOD_MS;
  }

  function getPerfNow() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
  }

  function clearWaapiWatchdog() {
    if (waapiWatchTimer !== null) {
      clearTimeout(waapiWatchTimer);
      waapiWatchTimer = null;
    }
    waapiWatchStartTime = null;
    waapiWatchStartPerf = 0;
  }

  function supportsWaapi(el) {
    return !forceCssFallback && !!(el && typeof el.animate === 'function');
  }

  function ensureWaapiAnim(el, existingAnim, existingRef) {
    if (!supportsWaapi(el)) return null;
    if (existingAnim && existingRef === el && existingAnim.effect && existingAnim.playState !== 'finished' && existingAnim.playState !== 'idle') {
      return existingAnim;
    }
    if (existingAnim) {
      try { existingAnim.cancel(); } catch (e) {}
    }
    try {
      const anim = el.animate(
        [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
        { duration: SPIN_PERIOD_MS, iterations: Infinity, easing: 'linear' }
      );
      anim.pause();
      return anim;
    } catch (e) {
      forceCssFallback = true;
      return null;
    }
  }

  function cancelWaapiAnims() {
    if (discAnim) {
      try { discAnim.cancel(); } catch (e) {}
      discAnim = null;
      discElRef = null;
    }
    if (coverAnim) {
      try { coverAnim.cancel(); } catch (e) {}
      coverAnim = null;
      coverElRef = null;
    }
  }

  function clearCssFallback(el) {
    if (!el) return;
    el.classList.remove('is-spin-fallback', 'is-spin-running');
    if (el.style && el.style.animationDelay) el.style.animationDelay = '';
  }

  function applyCssFallback(el, running, targetPhaseMs) {
    if (!el) return;
    const p = normPhase(targetPhaseMs !== undefined ? targetPhaseMs : phaseMs);
    const wasFallback = el.classList.contains('is-spin-fallback');
    if (!wasFallback) {
      el.classList.add('is-spin-fallback');
      if (el.style) el.style.animationDelay = `-${p.toFixed(1)}ms`;
    } else if (!running && el.style) {
      el.style.animationDelay = `-${p.toFixed(1)}ms`;
    }
    el.classList.toggle('is-spin-running', !!running);
  }

  function captureLivePhase() {
    if (!forceCssFallback && discAnim && discAnim.playState === 'running' && typeof discAnim.currentTime === 'number' && isFinite(discAnim.currentTime)) {
      phaseMs = normPhase(discAnim.currentTime);
      return;
    }
    if (!forceCssFallback && coverAnim && coverAnim.playState === 'running' && typeof coverAnim.currentTime === 'number' && isFinite(coverAnim.currentTime)) {
      phaseMs = normPhase(coverAnim.currentTime);
      return;
    }
    if (fallbackRunning && fallbackStartedAtMs > 0) {
      const now = getPerfNow();
      phaseMs = normPhase(phaseMs + Math.max(0, now - fallbackStartedAtMs));
      fallbackStartedAtMs = now;
    }
  }

  function scheduleWaapiWatchdog(discEl) {
    if (forceCssFallback || !discEl || !discAnim) {
      clearWaapiWatchdog();
      return;
    }
    if (waapiWatchTimer !== null) return;
    const t0 = (typeof discAnim.currentTime === 'number' && isFinite(discAnim.currentTime))
      ? Number(discAnim.currentTime)
      : null;
    waapiWatchStartTime = t0;
    waapiWatchStartPerf = getPerfNow();
    waapiWatchTimer = setTimeout(() => {
      waapiWatchTimer = null;
      if (forceCssFallback || !lastSyncedShouldSpin || document.hidden) return;
      if (!discAnim) {
        forceCssFallback = true;
        sync();
        return;
      }
      const state = discAnim.playState;
      const t1 = (typeof discAnim.currentTime === 'number' && isFinite(discAnim.currentTime))
        ? Number(discAnim.currentTime)
        : null;
      const elapsed = Math.max(0, getPerfNow() - waapiWatchStartPerf);
      const advanced = (t0 !== null && t1 !== null) ? (t1 - t0) : 0;
      const stalled = state !== 'running' || (elapsed >= WAAPI_WATCHDOG_MS - 40 && t1 === null) || (t0 !== null && t1 !== null && Math.abs(advanced) < 16);
      if (stalled) {
        phaseMs = normPhase(phaseMs + elapsed);
        forceCssFallback = true;
        cancelWaapiAnims();
        sync();
      }
    }, WAAPI_WATCHDOG_MS);
  }

  function sync(explicitPlaying = undefined) {
    if (typeof document === 'undefined' || !document.body) return;
    if (typeof explicitPlaying === 'boolean') {
      lastPlayingFlag = explicitPlaying;
    } else if (typeof window.isAppPlayingNow === 'function') {
      lastPlayingFlag = !!window.isAppPlayingNow();
    } else {
      const az = document.getElementById('art-touch-zone');
      lastPlayingFlag = !!(az && az.classList.contains('playing'));
    }

    const tabPlayerEl = document.getElementById('tab-player');
    const artZoneEl = document.getElementById('art-touch-zone');
    const discEl = artZoneEl ? artZoneEl.querySelector('.vinyl-disc') : document.querySelector('#art-touch-zone .vinyl-disc');
    const coverEl = document.getElementById('vinyl-cover-rotor');
    const layout = typeof window.playerLayout === 'string' && window.playerLayout ? window.playerLayout : 'poweramp';
    const domVinylMode = !!(
      (artZoneEl && artZoneEl.classList.contains('is-vinyl')) ||
      (tabPlayerEl && tabPlayerEl.classList.contains('layout-half-vinyl'))
    );
    const inPip = document.body.classList.contains('yms-in-pip');
    const isVinylMode = !inPip && (layout === 'vinyl' || layout === 'half-vinyl' || domVinylMode);
    const onPlayerTab = document.body.classList.contains('on-player-tab') || !!(tabPlayerEl && tabPlayerEl.classList.contains('active'));
    const coverRotateOn = window.isVinylCoverRotateEnabled !== false;
    const perfProf = (window.YMSPerf && typeof window.YMSPerf.getProfile === 'function') ? window.YMSPerf.getProfile() : null;
    const reducedMotion = !!(perfProf ? perfProf.reducedMotion : document.body.classList.contains('yms-reduced-motion'));

    // Keep vinyl spinning smoothly on all performance tiers and battery/data saver modes;
    // only pause off-tab, when hidden, in PiP, or when system reduced-motion is active.
    const shouldSpinDisc = isVinylMode && lastPlayingFlag && onPlayerTab && !document.hidden && !reducedMotion;
    const shouldSpinCover = shouldSpinDisc && coverRotateOn;
    lastSyncedShouldSpin = shouldSpinDisc;

    captureLivePhase();

    if (!isVinylMode) {
      clearWaapiWatchdog();
      fallbackRunning = false;
      fallbackStartedAtMs = 0;
      if (discEl) {
        discEl.classList.remove('is-spin-active');
        clearCssFallback(discEl);
      }
      if (discAnim && discAnim.playState !== 'paused') {
        try {
          discAnim.pause();
          discAnim.currentTime = phaseMs;
        } catch (e) {}
      }
      if (coverEl) {
        coverEl.classList.remove('is-spin-active');
        clearCssFallback(coverEl);
      }
      if (coverAnim) {
        try { coverAnim.cancel(); } catch (e) {}
        coverAnim = null;
        coverElRef = null;
      }
      return;
    }

    const useWaapi = !forceCssFallback && supportsWaapi(discEl);

    // 1. Sync vinyl disc (which contains .vinyl-svg-text curved text, sharing identical angle)
    if (discEl) {
      discEl.classList.toggle('is-spin-active', shouldSpinDisc);
      if (useWaapi) {
        clearCssFallback(discEl);
        discAnim = ensureWaapiAnim(discEl, discAnim, discElRef);
        discElRef = discEl;
        if (discAnim) {
          if (shouldSpinDisc) {
            try {
              if (discAnim.playbackRate !== 1) discAnim.playbackRate = 1;
              if (discAnim.playState !== 'running') {
                try { discAnim.currentTime = phaseMs; } catch (e) {}
                discAnim.play();
              }
              scheduleWaapiWatchdog(discEl);
            } catch (e) {
              forceCssFallback = true;
              cancelWaapiAnims();
              applyCssFallback(discEl, true, phaseMs);
            }
          } else {
            clearWaapiWatchdog();
            try {
              if (discAnim.playState !== 'paused') discAnim.pause();
              try { discAnim.currentTime = phaseMs; } catch (e) {}
            } catch (e) {}
          }
        } else {
          clearWaapiWatchdog();
          applyCssFallback(discEl, shouldSpinDisc, phaseMs);
        }
      } else {
        clearWaapiWatchdog();
        cancelWaapiAnims();
        applyCssFallback(discEl, shouldSpinDisc, phaseMs);
      }
    }

    // 2. Sync album cover rotor (#vinyl-cover-rotor)
    if (coverEl) {
      if (!coverRotateOn) {
        coverEl.classList.remove('is-spin-active');
        clearCssFallback(coverEl);
        if (coverAnim) {
          try { coverAnim.cancel(); } catch (e) {}
          coverAnim = null;
          coverElRef = null;
        }
      } else {
        coverEl.classList.toggle('is-spin-active', shouldSpinCover);
        if (!forceCssFallback && useWaapi && supportsWaapi(coverEl)) {
          clearCssFallback(coverEl);
          coverAnim = ensureWaapiAnim(coverEl, coverAnim, coverElRef);
          coverElRef = coverEl;
          if (coverAnim) {
            const liveDiscPhase = (discAnim && typeof discAnim.currentTime === 'number' && isFinite(discAnim.currentTime))
              ? normPhase(discAnim.currentTime)
              : phaseMs;
            if (shouldSpinCover) {
              try {
                if (coverAnim.playbackRate !== 1) coverAnim.playbackRate = 1;
                const curCoverPhase = (typeof coverAnim.currentTime === 'number' && isFinite(coverAnim.currentTime))
                  ? normPhase(coverAnim.currentTime)
                  : -1;
                const drift = Math.abs(curCoverPhase - liveDiscPhase);
                const circularDrift = Math.min(drift, SPIN_PERIOD_MS - drift);
                if (coverAnim.playState !== 'running' || circularDrift > 12) {
                  try { coverAnim.currentTime = liveDiscPhase; } catch (e) {}
                }
                if (coverAnim.playState !== 'running') coverAnim.play();
              } catch (e) {
                applyCssFallback(coverEl, true, liveDiscPhase);
              }
            } else {
              try {
                if (coverAnim.playState !== 'paused') coverAnim.pause();
                try { coverAnim.currentTime = liveDiscPhase; } catch (e) {}
              } catch (e) {}
            }
          } else {
            applyCssFallback(coverEl, shouldSpinCover, phaseMs);
          }
        } else {
          applyCssFallback(coverEl, shouldSpinCover, phaseMs);
        }
      }
    }

    const usingFallbackNow = forceCssFallback || !discEl || !useWaapi || !discAnim;
    if (shouldSpinDisc && usingFallbackNow) {
      if (!fallbackRunning) {
        fallbackRunning = true;
        fallbackStartedAtMs = getPerfNow();
      }
    } else {
      fallbackRunning = false;
      fallbackStartedAtMs = 0;
    }
  }

  function getState() {
    captureLivePhase();
    const livePhase = (!forceCssFallback && discAnim && typeof discAnim.currentTime === 'number' && isFinite(discAnim.currentTime))
      ? normPhase(discAnim.currentTime)
      : phaseMs;
    const coverPhase = (!forceCssFallback && coverAnim && typeof coverAnim.currentTime === 'number' && isFinite(coverAnim.currentTime))
      ? normPhase(coverAnim.currentTime)
      : (fallbackRunning ? livePhase : 0);
    return {
      periodMs: SPIN_PERIOD_MS,
      phaseMs: livePhase,
      angleDeg: (livePhase / SPIN_PERIOD_MS) * 360,
      discPlayState: (!forceCssFallback && discAnim) ? discAnim.playState : (fallbackRunning ? 'running' : 'paused'),
      coverEnabled: window.isVinylCoverRotateEnabled !== false,
      coverPlayState: (!forceCssFallback && coverAnim) ? coverAnim.playState : (fallbackRunning && window.isVinylCoverRotateEnabled !== false ? 'running' : 'paused'),
      coverAngleDeg: (!forceCssFallback && coverAnim) ? ((coverPhase / SPIN_PERIOD_MS) * 360) : (fallbackRunning ? ((livePhase / SPIN_PERIOD_MS) * 360) : 0),
      mode: forceCssFallback ? 'css-fallback' : 'waapi'
    };
  }

  return {
    SPIN_PERIOD_MS,
    sync,
    getState
  };
})();

function setVinylCoverRotateEnabled(enabled, skipPersist = false) {
  const nextVal = enabled !== false;
  const changed = window.isVinylCoverRotateEnabled !== nextVal;
  window.isVinylCoverRotateEnabled = nextVal;
  if (!skipPersist && typeof safeSetStorage === 'function') {
    safeSetStorage('yms_vinyl_cover_rotate', String(nextVal));
  }
  const cb = document.getElementById('toggle-vinyl-cover-rotate');
  if (cb && cb.checked !== nextVal) cb.checked = nextVal;
  YMSVinylRotation.sync();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
    YMSSettings.refreshAll();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function toggleVinylCoverRotate(enabled, skipPersist = false) {
  setVinylCoverRotateEnabled(!!enabled, skipPersist);
  if (!skipPersist && typeof showToast === 'function') {
    showToast(enabled ? 'Đã bật xoay ảnh cover theo đĩa' : 'Đã tắt xoay ảnh cover theo đĩa');
  }
}

window.YMSVinylRotation = YMSVinylRotation;
window.setVinylCoverRotateEnabled = setVinylCoverRotateEnabled;
window.toggleVinylCoverRotate = toggleVinylCoverRotate;

/* ==========================================
   LOCAL & UNIFIED PLAYBACK STATE SYNC
   ========================================== */
let _lastSyncUiPlaying = null;
let _lastSyncUiHasTrack = null;
let _lastSyncUiLang = null;

function syncPlaybackUI(isPlaying) {
  const playingNow = !!isPlaying;
  const hasTrack = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.hasActiveTrack()) || (curIndex !== -1);
  const langDict = (typeof i18nDict !== 'undefined' && i18nDict[currentLang]) ? i18nDict[currentLang] : { playing: 'Đang phát', paused: 'Tạm dừng', ready: 'Sẵn sàng' };
  const targetStatus = playingNow ? langDict.playing : (hasTrack ? langDict.paused : langDict.ready);
  const primaryInSync = !btnPlayPrimary || btnPlayPrimary.classList.contains('is-playing') === playingNow;
  const badgeInSync = !statusBadge || statusBadge.innerText === targetStatus;

  if (_lastSyncUiPlaying === playingNow &&
      _lastSyncUiHasTrack === hasTrack &&
      _lastSyncUiLang === currentLang &&
      primaryInSync &&
      badgeInSync) {
    return false;
  }

  _lastSyncUiPlaying = playingNow;
  _lastSyncUiHasTrack = hasTrack;
  _lastSyncUiLang = currentLang;

  if (svgPlayIcon) {
    svgPlayIcon.classList.remove('icon-play', 'icon-pause');
  }
  if (btnPlayPrimary) btnPlayPrimary.classList.toggle('is-playing', playingNow);
  if (btnMiniPlay) btnMiniPlay.classList.toggle('is-playing', playingNow);
  if (artGlow) artGlow.classList.toggle('playing', playingNow);
  const artTouch = document.getElementById('art-touch-zone');
  if (artTouch) artTouch.classList.toggle('playing', playingNow);
  YMSVinylRotation.sync(playingNow);
  if (typeof window.syncDynamicBgMotion === 'function') window.syncDynamicBgMotion(playingNow);
  if (typeof updateEqState === 'function') updateEqState(playingNow);

  const hvIcon = document.getElementById('hv-play-icon');
  const hvPeekBox = document.getElementById('hv-lyric-peek');
  if (hvPeekBox) hvPeekBox.classList.toggle('is-playing', playingNow);
  if (playingNow) {
    if (svgPlayIcon) {
      svgPlayIcon.classList.add('icon-pause');
    }
    if (hvIcon) hvIcon.innerHTML = `<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>`;
    if (statusBadge && statusBadge.innerText !== targetStatus) statusBadge.innerText = targetStatus;
    if (typeof startVisualizerLoop === 'function') startVisualizerLoop();
    if (typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
  } else {
    if (svgPlayIcon) {
      svgPlayIcon.classList.add('icon-play');
    }
    if (hvIcon) hvIcon.innerHTML = `<path d="M8 5v14l11-7z"/>`;
    if (statusBadge && statusBadge.innerText !== targetStatus) statusBadge.innerText = targetStatus;
    if (typeof stopPlaybackSyncLoop === 'function') stopPlaybackSyncLoop();
  }
  YMSBus.emit('playback:ui', { isPlaying: playingNow });
  return true;
}

let localAutoSkipCount = 0;
let lastLocalSkipTs = 0;
const localErrorStreakKeys = new Set();

function getPlayableLocalIndices(excludedKeys = null) {
  const out = [];
  for (let i = 0; i < allSongs.length; i++) {
    const s = allSongs[i];
    if (!s || s.missing) continue;
    const k = s.key || s.fileName;
    if (excludedKeys && excludedKeys.has(k)) continue;
    out.push(i);
  }
  return out;
}

async function togglePlayLocal() {
  if (curIndex === -1) {
    const firstPlayable = getPlayableLocalIndices()[0];
    if (firstPlayable !== undefined) return playByIndex(firstPlayable);
    if (allSongs.length > 0) return playByIndex(0);
    if (typeof setTab === 'function') setTab('folders', document.querySelectorAll('.nav-item')[2]);
    return;
  }
  const song = allSongs[curIndex];
  if (song && canSongPlayNatively(song)) {
    const sKey = song.key || song.fileName || song.uri;
    if (!NativeAudioBridgeState.usingNative || !NativeAudioBridgeState.nativeQueueActive || NativeAudioBridgeState.trackKey !== sKey) {
      return playByIndex(curIndex, 'next', { preserveCustomQueue: true });
    }
    silenceWebViewAudioElement();
    const targetPlay = !NativeAudioBridgeState.isPlaying;
    NativeAudioBridgeState.isPlaying = targetPlay;
    NativeAudioBridgeState.updatedPerfMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    syncPlaybackUI(targetPlay);
    const res = await window.YMSNativeBridge.sendMediaCommand(targetPlay ? 'play' : 'pause');
    if (res && !res.dispatched) {
      return playByIndex(curIndex, 'next', { preserveCustomQueue: true });
    }
    return;
  }
  if (!audio.src && song) {
    return playByIndex(curIndex, 'next', { preserveCustomQueue: true });
  }
  if (typeof initAudioNodes === 'function') initAudioNodes();
  if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
  if (audio.paused) {
    audio.play().catch(() => syncPlaybackUI(false));
  } else {
    audio.pause();
  }
}

let _artSlideTimer = null;
let _artSlideRaf = 0;
function triggerCoverSlideTransition(direction) {
  const dir = direction === 'prev' ? 'prev' : 'next';
  const coverCls = dir === 'prev' ? 'track-enter-prev' : 'track-enter-next';
  const metaCls = dir === 'prev' ? 'meta-enter-prev' : 'meta-enter-next';
  const metaEls = [
    document.querySelector('.track-meta-info'),
    document.querySelector('.hv-meta-info')
  ].filter(Boolean);

  if (_artSlideTimer) {
    clearTimeout(_artSlideTimer);
    _artSlideTimer = null;
  }
  if (_artSlideRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(_artSlideRaf);
    _artSlideRaf = 0;
  }

  if (artImg) artImg.classList.remove('slide-next', 'slide-prev', 'track-enter-next', 'track-enter-prev');
  for (let i = 0; i < metaEls.length; i++) {
    metaEls[i].classList.remove('meta-enter-next', 'meta-enter-prev');
  }

  const body = document.body;
  const perfProf = (window.YMSPerf && typeof window.YMSPerf.getProfile === 'function') ? window.YMSPerf.getProfile() : null;
  if ((perfProf && (perfProf.reducedMotion || perfProf.batterySaver || perfProf.tier === 'low')) ||
      (body && (body.classList.contains('yms-reduced-motion') || body.classList.contains('yms-battery-saver') || body.classList.contains('perf-tier-low')))) {
    return;
  }

  const startEnter = () => {
    _artSlideRaf = 0;
    if (artImg) artImg.classList.add(coverCls);
    for (let i = 0; i < metaEls.length; i++) {
      metaEls[i].classList.add(metaCls);
    }
    _artSlideTimer = setTimeout(() => {
      _artSlideTimer = null;
      if (artImg) artImg.classList.remove('slide-next', 'slide-prev', 'track-enter-next', 'track-enter-prev');
      for (let i = 0; i < metaEls.length; i++) {
        metaEls[i].classList.remove('meta-enter-next', 'meta-enter-prev');
      }
    }, 360);
  };

  if (typeof requestAnimationFrame === 'function') {
    _artSlideRaf = requestAnimationFrame(startEnter);
  } else {
    startEnter();
  }
}

async function playByIndexLocal(idx, direction = 'next', options = {}) {
  if (idx < 0 || idx >= allSongs.length) return;
  const myToken = bumpPlaybackToken();
  const opts = (typeof options === 'object' && options) ? options : {};
  if (!opts.isAutoSkip) {
    localAutoSkipCount = 0;
    localErrorStreakKeys.clear();
  }

  if (audio && !audio.paused) audio.pause();
  window.curIndex = idx;
  const song = allSongs[idx];
  const songKey = song.key || song.fileName;
  if (pendingRestoreSeek && (pendingRestoreSeek.source !== 'local' || pendingRestoreSeek.trackKey !== songKey)) {
    window.pendingRestoreSeek = null;
  }

  if (activeHqCoverBlobUrl && String(activeHqCoverBlobUrl).startsWith('blob:')) {
    try { URL.revokeObjectURL(activeHqCoverBlobUrl); } catch (e) {}
  }
  activeHqCoverBlobUrl = null;
  window.activeHqCoverBlobUrl = null;

  triggerCoverSlideTransition(direction);

  if (typeof checkTitleMarquee === 'function') checkTitleMarquee(song.title);
  const artistAlbumStr = song.album && song.album !== song.folder ? `${song.artist} - ${song.album}` : song.artist;
  cachedArtistEl = getCachedAudioEl(cachedArtistEl, 'artist');
  cachedMiniArtistEl = getCachedAudioEl(cachedMiniArtistEl, 'mini-artist');
  cachedHvTitleEl = getCachedAudioEl(cachedHvTitleEl, 'hv-title');
  cachedHvArtistEl = getCachedAudioEl(cachedHvArtistEl, 'hv-artist');
  const artistEl = cachedArtistEl;
  const miniArtistEl = cachedMiniArtistEl;
  const hvTitleEl = cachedHvTitleEl;
  const hvArtistEl = cachedHvArtistEl;
  if (artistEl) artistEl.innerText = artistAlbumStr;
  if (miniArtistEl) miniArtistEl.innerText = song.artist;
  if (hvTitleEl) hvTitleEl.innerText = song.title;
  if (hvArtistEl) hvArtistEl.innerText = song.artist;
  updateLyricsHeaderInfo(song.title, artistAlbumStr, song.coverUrl || defaultSvgCover);

  lastSecCurr = -1;
  lastSecDur = -1;
  const initResumePos = (pendingRestoreSeek && pendingRestoreSeek.source === 'local' && pendingRestoreSeek.trackKey === songKey)
    ? Math.max(0, Number(pendingRestoreSeek.position || 0))
    : 0;
  cachedTimeCurrEl = getCachedAudioEl(cachedTimeCurrEl, 'time-curr');
  cachedTimeDurEl = getCachedAudioEl(cachedTimeDurEl, 'time-dur');
  const tc = cachedTimeCurrEl;
  const td = cachedTimeDurEl;
  if (tc) tc.innerText = fmtTime(initResumePos);
  if (td) td.innerText = song.duration > 0 ? fmtTime(song.duration) : '0:00';
  updateWaveformProgress((song.duration > 0 && initResumePos > 0) ? Math.min(1, initResumePos / song.duration) : 0);

  const isNativeSongUri = !!(song.uri && (typeof isNativePlayableTrackUri === 'function' ? isNativePlayableTrackUri(song.uri) : String(song.uri).startsWith('content://')));
  if ((song.coverFp || (isNativeSongUri && typeof hasCapacitorLocalMusicBridge === 'function' && hasCapacitorLocalMusicBridge())) && (!song.coverUrl || isDefaultCover(song.coverUrl) || (song.coverUrl.startsWith('blob:') && !activeCoverUrls.has(song.coverUrl)))) {
    if (typeof ensureSongCoverLoaded === 'function') {
      ensureSongCoverLoaded(song, { maxDim: 512 }).then(cachedCover => {
        const curAtResolve = allSongs[curIndex];
        if (playbackToken !== myToken || !curAtResolve || getSongPrimaryKey(curAtResolve) !== songKey || !cachedCover || isDefaultCover(cachedCover) || activeHqCoverBlobUrl) return;
        applyActivePlayerCover(cachedCover, songKey, { quality: 1, token: myToken, applyTheme: true });
        if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
      });
    }
  }

  cachedCurvedLabelEl = getCachedAudioEl(cachedCurvedLabelEl, 'vinyl-curved-label');
  if (cachedCurvedLabelEl) {
    const phrase = `${song.artist.toUpperCase()} • ${song.title.toUpperCase()} • `;
    cachedCurvedLabelEl.textContent = (phrase.repeat(5)).slice(0, 88);
  }

  const ext = song.format || (song.fileName.split('.').pop() || 'AUDIO').toUpperCase();
  const khz = ((song.sampleRate || 44100) / 1000).toFixed(1).replace(/\.0$/, '');
  const detailSpec = song.bitDepth ? `${song.bitDepth}-BIT` : (song.bitrate ? `${song.bitrate} KBPS` : ext);
  cachedSpecBadgeEl = getCachedAudioEl(cachedSpecBadgeEl, 'audio-spec-badge');
  const specBadge = cachedSpecBadgeEl;
  if (specBadge) specBadge.innerText = `${khz} KHZ • ${detailSpec} • ${ext}`;

  const useNativeEngine = canSongPlayNatively(song);
  const nativeStreamUrl = useNativeEngine ? null : (typeof resolveNativeStreamUrl === 'function' ? resolveNativeStreamUrl(song) : null);
  let fileObj = null;

  if (!useNativeEngine && !nativeStreamUrl) {
    fileObj = await getSongFileObject(song);
    if (playbackToken !== myToken) return;
    if (!fileObj) {
      syncPlaybackUI(false);
      if (song._accessError === 'not_found') {
        localErrorStreakKeys.add(songKey);
        persistSongMetaBatch([{ ...song, missing: true, order: song.id, _newThumbBlob: null, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);
        showToast(`Không tìm thấy tệp "${song.title}" — có thể đã bị di chuyển hoặc xóa`);
        if (typeof renderLibraryView === 'function') renderLibraryView();
        const qState = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getQueueState)
          ? UnifiedPlaybackController.getQueueState()
          : { items: [] };
        const hasCustomQ = Array.isArray(qState.items) && qState.items.length > 0;
        const hasRemaining = hasCustomQ
          ? UnifiedPlaybackController.hasPlayableNextAfter(null, localErrorStreakKeys)
          : getPlayableLocalIndices(localErrorStreakKeys).length > 0;
        const qCount = hasCustomQ ? qState.items.length : allSongs.length;
        if (hasRemaining && qCount > 1 && localAutoSkipCount < Math.min(qCount, 6)) {
          localAutoSkipCount++;
          if (pendingLocalAutoSkipTimer) clearTimeout(pendingLocalAutoSkipTimer);
          window.pendingLocalAutoSkipTimer = setTimeout(() => {
            window.pendingLocalAutoSkipTimer = null;
            if (playbackToken !== myToken) return;
            playNext({ isAutoSkip: true, skipLocalKeys: new Set(localErrorStreakKeys) });
          }, 250);
        } else {
          localAutoSkipCount = 0;
          localErrorStreakKeys.clear();
        }
        return;
      }
      if (typeof setLibraryPermissionWarning === 'function') {
        setLibraryPermissionWarning(true, 'Phiên đọc tệp đã hết hạn — chạm Cho phép để kết nối lại thư mục nhạc');
      }
      showToast('Hãy cấp quyền hoặc chọn lại thư mục nhạc để phát trực tiếp');
      if (typeof setTab === 'function') setTab('folders', document.querySelectorAll('.nav-item')[2]);
      return;
    }
  }

  if (playbackToken !== myToken) return;
  renderWaveformBars(generateWaveHeights(song.uri || song.fileName), songKey);
  if (fileObj) extractRealAudioWaveform(fileObj, myToken, songKey);

  if (useNativeEngine) {
    NativeAudioBridgeState.usingNative = true;
    NativeAudioBridgeState.trackKey = songKey;
    NativeAudioBridgeState.trackUri = song.uri || '';
    NativeAudioBridgeState.positionSec = initResumePos;
    NativeAudioBridgeState.durationSec = Number(song.duration || 0);
    NativeAudioBridgeState.updatedPerfMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    NativeAudioBridgeState.isPlaying = true;
    silenceWebViewAudioElement();
    if (pendingRestoreSeek && pendingRestoreSeek.source === 'local' && pendingRestoreSeek.trackKey === songKey) {
      window.pendingRestoreSeek = null;
    }
  } else {
    NativeAudioBridgeState.usingNative = false;
    NativeAudioBridgeState.nativeQueueActive = false;
    NativeAudioBridgeState.hasHybridYouTube = false;
    NativeAudioBridgeState.isPlaying = false;
    if (shouldUseNativeLocalAudioEngine()) {
      window.YMSNativeBridge.nativeSwitchToExternalSource({ source: 'local_webview' }).catch(() => {});
    }
    if (audio.src && audio.src.startsWith('blob:')) URL.revokeObjectURL(audio.src);

    if (nativeStreamUrl) {
      if (nativeStreamUrl.startsWith('http://') || nativeStreamUrl.startsWith('https://')) {
        audio.crossOrigin = 'anonymous';
      } else {
        audio.removeAttribute('crossorigin');
      }
      audio.src = nativeStreamUrl;
    } else {
      audio.removeAttribute('crossorigin');
      audio.src = URL.createObjectURL(fileObj);
    }
  }

  const thumbCover = (song.coverUrl && (!song.coverUrl.startsWith('blob:') || activeCoverUrls.has(song.coverUrl))) ? song.coverUrl : defaultSvgCover;
  if (typeof resetActivePlayerCoverState === 'function' && (!window._ymsActiveCoverState || window._ymsActiveCoverState.trackKey !== songKey)) {
    resetActivePlayerCoverState();
  }
  applyActivePlayerCover(thumbCover, songKey, { quality: isDefaultCover(thumbCover) ? 0 : 1, token: myToken, applyTheme: true });

  const hqMaxDim = (typeof window !== 'undefined' && window.YMSPerf && typeof window.YMSPerf.getProfile === 'function')
    ? (window.YMSPerf.getProfile().hqCoverMaxDim || 1024)
    : 1024;

  if (fileObj && typeof extractFullResCoverUrl === 'function') {
    extractFullResCoverUrl(fileObj, song).then(hqUrl => {
      const curAtResolve = allSongs[curIndex];
      if (playbackToken !== myToken || !curAtResolve || getSongPrimaryKey(curAtResolve) !== songKey) {
        if (hqUrl && hqUrl.startsWith('blob:')) URL.revokeObjectURL(hqUrl);
        return;
      }
      if (activeHqCoverBlobUrl && activeHqCoverBlobUrl.startsWith('blob:')) {
        URL.revokeObjectURL(activeHqCoverBlobUrl);
      }
      activeHqCoverBlobUrl = hqUrl;
      window.activeHqCoverBlobUrl = hqUrl;
      if (hqUrl) {
        applyActivePlayerCover(hqUrl, songKey, { quality: 2, token: myToken, applyTheme: true });
        if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
      }
    });
  } else if (isNativeSongUri && typeof ensureNativeHqCoverDataUrlForSong === 'function') {
    ensureNativeHqCoverDataUrlForSong(song, { maxDim: hqMaxDim }).then(hqDataUrl => {
      const curAtResolve = allSongs[curIndex];
      if (playbackToken !== myToken || !curAtResolve || getSongPrimaryKey(curAtResolve) !== songKey || !hqDataUrl || !hqDataUrl.startsWith('data:image/')) return;
      if (activeHqCoverBlobUrl && activeHqCoverBlobUrl.startsWith('blob:')) {
        URL.revokeObjectURL(activeHqCoverBlobUrl);
      }
      activeHqCoverBlobUrl = hqDataUrl;
      window.activeHqCoverBlobUrl = hqDataUrl;
      applyActivePlayerCover(hqDataUrl, songKey, { quality: 2, token: myToken, applyTheme: true });
      if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
    });
  }

  if (useNativeEngine) {
    syncPlaybackUI(true);
    const qDesc = buildNativeQueueDescriptor(idx);
    NativeAudioBridgeState.hasHybridYouTube = !!qDesc.hasHybridYouTube;
    const startPosMs = Math.max(0, Math.round(initResumePos * 1000));
    const effectiveRepeat = (qDesc.hasHybridYouTube && Number(repeatMode) !== 2) ? 0 : (Number(repeatMode) || 0);
    const sameQueue = NativeAudioBridgeState.nativeQueueActive &&
      NativeAudioBridgeState.queueSignature === qDesc.queueSignature &&
      qDesc.currentIndex >= 0 &&
      !qDesc.hasHybridYouTube;

    const eqGainsList = Array.isArray(window.savedEqGains) ? [...window.savedEqGains] : new Array(10).fill(0);
    const hasActiveNonZeroEq = !!window.eqEnabled && eqGainsList.some(g => Math.abs(Number(g) || 0) > 0.05);

    const nativePromise = sameQueue
      ? window.YMSNativeBridge.nativePlayIndex({
          index: qDesc.currentIndex,
          startPositionMs: startPosMs,
          playWhenReady: true
        })
      : window.YMSNativeBridge.nativeLoadQueueAndPlay({
          items: qDesc.items,
          currentIndex: qDesc.currentIndex,
          startPositionMs: startPosMs,
          playWhenReady: true,
          shuffleEnabled: !!isShuffle,
          repeatMode: effectiveRepeat,
          queueSignature: qDesc.queueSignature,
          playlistId: qDesc.playlistId || '',
          queueTitle: qDesc.queueTitle || '',
          eqEnabled: hasActiveNonZeroEq,
          eqGains: eqGainsList,
          sleepTimerMode: String(window.sleepTimerType || 'off')
        });

    Promise.resolve(nativePromise).then((snapRes) => {
      if (playbackToken !== myToken) {
        if (window.YMSDiag) window.YMSDiag.recordDrop('', 'stale_native_play_resolve', { songKey, expectedToken: myToken, actualToken: playbackToken });
        return;
      }
      if (snapRes && snapRes.success) {
        NativeAudioBridgeState.nativeQueueActive = true;
        NativeAudioBridgeState.queueSignature = qDesc.queueSignature;
        applyNativePlaybackSnapshot(snapRes, 'native_play_started');
      } else {
        NativeAudioBridgeState.isPlaying = false;
        syncPlaybackUI(false);
      }
    }).catch(() => {
      if (playbackToken === myToken) {
        NativeAudioBridgeState.isPlaying = false;
        syncPlaybackUI(false);
      }
    });
  } else {
    if (typeof initAudioNodes === 'function') initAudioNodes();
    if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'suspended') {
      await audioCtx.resume();
      if (playbackToken !== myToken) return;
    }
    audio.play().catch(() => {
      if (playbackToken === myToken) syncPlaybackUI(false);
    });
  }

  if (isNativeSongUri && !song._nativeMetaHydrated && typeof window.hydrateNativeTrackMetadataLazy === 'function') {
    window.hydrateNativeTrackMetadataLazy(song).then((res) => {
      if (!res || !res.updated || playbackToken !== myToken || curIndex !== idx) return;
      const hydrated = res.song;
      const nextArtistAlbum = hydrated.album && hydrated.album !== hydrated.folder ? `${hydrated.artist} - ${hydrated.album}` : hydrated.artist;
      if (typeof checkTitleMarquee === 'function') checkTitleMarquee(hydrated.title);
      if (artistEl) artistEl.innerText = nextArtistAlbum;
      if (miniArtistEl) miniArtistEl.innerText = hydrated.artist;
      if (hvTitleEl) hvTitleEl.innerText = hydrated.title;
      if (hvArtistEl) hvArtistEl.innerText = hydrated.artist;
      if (cachedCurvedLabelEl) {
        const phrase = `${String(hydrated.artist || '').toUpperCase()} • ${String(hydrated.title || '').toUpperCase()} • `;
        cachedCurvedLabelEl.textContent = (phrase.repeat(5)).slice(0, 88);
      }
      updateLyricsHeaderInfo(hydrated.title, nextArtistAlbum, activeHqCoverBlobUrl || hydrated.coverUrl || defaultSvgCover);
      const nextExt = hydrated.format || (hydrated.fileName.split('.').pop() || 'AUDIO').toUpperCase();
      const nextKhz = ((hydrated.sampleRate || 44100) / 1000).toFixed(1).replace(/\.0$/, '');
      const nextDetail = hydrated.bitDepth ? `${hydrated.bitDepth}-BIT` : (hydrated.bitrate ? `${hydrated.bitrate} KBPS` : nextExt);
      if (specBadge) specBadge.innerText = `${nextKhz} KHZ • ${nextDetail} • ${nextExt}`;
      if (td && hydrated.duration > 0) td.innerText = fmtTime(hydrated.duration);
      if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
    });
  }

  if (typeof applyDynamicTheme === 'function' && artImg) applyDynamicTheme(artImg, myToken);
  updateFavUI(song.fileName);
  if (typeof updateLibraryNowPlayingState === 'function') {
    if (document.getElementById('tab-folders')?.classList.contains('active')) {
      updateLibraryNowPlayingState();
      window._libNeedsPlayingHighlightSync = false;
    } else {
      window._libNeedsPlayingHighlightSync = true;
    }
  } else if (typeof renderLibraryView === 'function') {
    renderLibraryView();
  }
  if (typeof updateMiniPlayerVisibility === 'function') updateMiniPlayerVisibility();
  if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
  if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
  if (typeof fetchLyrics === 'function') fetchLyrics(song, myToken);
}

function playNextLocal(options = {}) {
  if (!allSongs.length) return;
  const opts = (typeof options === 'object' && options) ? options : {};
  const skipKeys = (opts.skipLocalKeys instanceof Set) ? opts.skipLocalKeys : null;
  if (NativeAudioBridgeState.usingNative && NativeAudioBridgeState.nativeQueueActive && !NativeAudioBridgeState.hasHybridYouTube && !opts.isAutoSkip && !opts.isAutoEnded && (!skipKeys || skipKeys.size === 0)) {
    if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
      window.YMSNativeBridge.sendMediaCommand('next').catch(() => {});
      return;
    }
  }
  const playable = getPlayableLocalIndices(skipKeys);
  if (!playable.length) {
    if (audio && !audio.paused) audio.pause();
    syncPlaybackUI(false);
    showToast('Không có bài hát khả dụng để phát tiếp');
    return;
  }
  let nextIdx = -1;
  if (isShuffle) {
    const others = playable.filter(i => i !== curIndex);
    const pool = others.length ? others : playable;
    nextIdx = pool[Math.floor(Math.random() * pool.length)];
  } else {
    const after = playable.filter(i => i > curIndex);
    if (after.length > 0) {
      nextIdx = after[0];
    } else if ((opts.isAutoEnded || opts.isAutoSkip) && repeatMode === 0) {
      if (audio && !audio.paused) audio.pause();
      syncPlaybackUI(false);
      return;
    } else {
      nextIdx = playable[0];
    }
  }
  playByIndex(nextIdx, 'next', { isAutoSkip: !!opts.isAutoSkip });
}

function playPrevLocal() {
  if (!allSongs.length) return;
  if (NativeAudioBridgeState.usingNative && NativeAudioBridgeState.nativeQueueActive && !NativeAudioBridgeState.hasHybridYouTube) {
    if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
      window.YMSNativeBridge.sendMediaCommand('prev').catch(() => {});
      return;
    }
  }
  if (getActivePlaybackCurrentTime() > 4) {
    seekActivePlayback(0);
    lastSecCurr = 0;
    const tc = document.getElementById('time-curr');
    if (tc) tc.innerText = '0:00';
    updateWaveformProgress(0);
    if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
    return;
  }
  const playable = getPlayableLocalIndices();
  if (!playable.length) return;
  const before = playable.filter(i => i < curIndex);
  const prevIdx = before.length ? before[before.length - 1] : playable[playable.length - 1];
  playByIndex(prevIdx, 'prev');
}

function toggleShuffle() {
  window.isShuffle = !isShuffle;
  safeSetStorage('yms_shuffle', String(isShuffle));
  if (btnShuffle) btnShuffle.classList.toggle('active', isShuffle);
  if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
  if (shouldUseNativeLocalAudioEngine() && (typeof UnifiedPlaybackController === 'undefined' || UnifiedPlaybackController.getActiveSource() !== 'youtube')) {
    NativeAudioBridgeState.shuffleEnabled = !!isShuffle;
    window.YMSNativeBridge.nativeSetPlaybackModes({
      shuffleEnabled: !!isShuffle,
      repeatMode: Number(repeatMode) || 0
    }).catch(() => {});
  }
  showToast(isShuffle ? 'Đã bật trộn bài' : 'Đã tắt trộn bài');
}

function toggleRepeat() {
  window.repeatMode = (repeatMode + 1) % 3;
  safeSetStorage('yms_repeat', String(repeatMode));
  if (btnRepeat) btnRepeat.classList.toggle('active', repeatMode > 0);
  if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
  if (shouldUseNativeLocalAudioEngine() && (typeof UnifiedPlaybackController === 'undefined' || UnifiedPlaybackController.getActiveSource() !== 'youtube')) {
    NativeAudioBridgeState.repeatMode = Number(repeatMode) || 0;
    const effectiveRepeat = (NativeAudioBridgeState.hasHybridYouTube && Number(repeatMode) !== 2) ? 0 : (Number(repeatMode) || 0);
    window.YMSNativeBridge.nativeSetPlaybackModes({
      shuffleEnabled: !!isShuffle,
      repeatMode: effectiveRepeat
    }).catch(() => {});
  }
  showToast(['Tắt lặp lại', 'Lặp danh sách', 'Lặp 1 bài'][repeatMode]);
}

function triggerFavSparklePop(btn) {
  if (!btn || (document.body && document.body.classList.contains('yms-reduced-motion'))) return;
  btn.classList.remove('fav-sparkle-pop');
  if (btn._favPopTimer) {
    clearTimeout(btn._favPopTimer);
    btn._favPopTimer = null;
  }
  void btn.offsetWidth;
  btn.classList.add('fav-sparkle-pop');
  btn._favPopTimer = setTimeout(() => {
    btn._favPopTimer = null;
    btn.classList.remove('fav-sparkle-pop');
  }, 420);
}

function toggleFavoriteLocal() {
  if (curIndex === -1 || !allSongs[curIndex]) return;
  const key = allSongs[curIndex].fileName;
  const added = !favorites.has(key);
  added ? favorites.add(key) : favorites.delete(key);
  safeSetStorage('yms_favs', JSON.stringify(Array.from(favorites)));
  updateFavUI(key, { animate: added });
  if (typeof currentLibCategory !== 'undefined' && currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
  showToast(added ? 'Đã thêm vào Yêu thích' : 'Đã bỏ khỏi Yêu thích');
}

function updateFavUI(key, opts = {}) {
  const isFav = favorites.has(key);
  if (btnFav) {
    btnFav.classList.toggle('fav-active', isFav);
    btnFav.setAttribute('aria-pressed', isFav ? 'true' : 'false');
    if (opts.animate && isFav) triggerFavSparklePop(btnFav);
    else if (!isFav) btnFav.classList.remove('fav-sparkle-pop');
  }
  if (hvBtnFav) {
    hvBtnFav.classList.toggle('fav-active', isFav);
    hvBtnFav.setAttribute('aria-pressed', isFav ? 'true' : 'false');
    if (opts.animate && isFav) triggerFavSparklePop(hvBtnFav);
    else if (!isFav) hvBtnFav.classList.remove('fav-sparkle-pop');
  }
  if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
}

/* ==========================================================================
   UNIFIED PLAYBACK CONTROLLER (LOCAL + YOUTUBE + HYBRID QUEUE)
   ========================================================================== */
var UnifiedPlaybackController = (() => {
  let activeSource = 'none';
  let activeQueue = [];
  let activeQueueIndex = -1;
  let activePlaylistId = null;
  let activeQueueTitle = '';

  function getActiveSource() {
    return activeSource;
  }

  function hasActiveTrack() {
    if (activeSource === 'local') return curIndex !== -1 && !!allSongs[curIndex];
    if (activeSource === 'youtube') return !!(typeof YouTubeEngine !== 'undefined' && YouTubeEngine.getCurrentTrack());
    return false;
  }

  function isYouTubePlaying() {
    return activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined' && YouTubeEngine.isPlaying();
  }

  function getFavoriteKeyForTrack(track) {
    if (!track) return null;
    return track.source === 'youtube' ? `yt:${track.videoId}` : track.fileName;
  }

  function cropYouTubeImageToSquareCover(imgEl) {
    try {
      const nw = imgEl.naturalWidth || 0;
      const nh = imgEl.naturalHeight || 0;
      if (!nw || !nh) return null;
      const ratio = nw / nh;
      const activeH = ratio < 1.5 ? Math.round(nw * (9 / 16)) : nh;
      const cropSize = Math.max(1, Math.min(nw, activeH));
      const sx = Math.round((nw - cropSize) * 0.5);
      const sy = Math.round((nh - cropSize) * 0.5);
      const maxDim = (typeof window !== 'undefined' && window.YMSPerf && typeof window.YMSPerf.getProfile === 'function')
        ? (window.YMSPerf.getProfile().hqCoverMaxDim || 768)
        : 1024;
      const outSize = Math.min(maxDim, cropSize);
      const cvs = document.createElement('canvas');
      cvs.width = outSize;
      cvs.height = outSize;
      const ctx = cvs.getContext('2d');
      let outUrl = null;
      if (ctx) {
        ctx.drawImage(imgEl, sx, sy, cropSize, cropSize, 0, 0, outSize, outSize);
        outUrl = cvs.toDataURL('image/jpeg', 0.90);
      }
      cvs.width = 0;
      cvs.height = 0;
      return outUrl;
    } catch (e) {
      return null;
    }
  }

  const ytSquareCoverCache = new Map();
  const YT_SQUARE_COVER_CACHE_MAX = 24;
  function getCachedYouTubeSquareCover(videoId) {
    if (!videoId || !ytSquareCoverCache.has(videoId)) return null;
    const hit = ytSquareCoverCache.get(videoId);
    ytSquareCoverCache.delete(videoId);
    ytSquareCoverCache.set(videoId, hit);
    return hit;
  }
  function setCachedYouTubeSquareCover(videoId, src, quality) {
    if (!videoId || !src) return;
    if (ytSquareCoverCache.has(videoId)) ytSquareCoverCache.delete(videoId);
    else if (ytSquareCoverCache.size >= YT_SQUARE_COVER_CACHE_MAX) {
      const oldest = ytSquareCoverCache.keys().next().value;
      if (oldest !== undefined) ytSquareCoverCache.delete(oldest);
    }
    ytSquareCoverCache.set(videoId, { src, quality });
  }

  function applyYouTubeCoverViaUnifiedSetter(finalSrc, videoId, quality, targetToken) {
    const ytKey = `yt:${videoId}`;
    [artImg, miniArt].filter(Boolean).forEach(el => el.classList.remove('yt-letterbox-crop'));
    if (typeof window.applyActivePlayerCover === 'function') {
      window.applyActivePlayerCover(finalSrc, ytKey, { quality, token: targetToken, applyTheme: true });
      return;
    }
    if (artImg && artImg._ymsLastSrc !== finalSrc) { artImg._ymsLastSrc = finalSrc; artImg.src = finalSrc; }
    if (typeof window.setBackdropCover === 'function') window.setBackdropCover(finalSrc);
    else if (bgBlur && bgBlur._ymsLastSrc !== finalSrc) { bgBlur._ymsLastSrc = finalSrc; bgBlur.src = finalSrc; }
    if (miniArt && miniArt._ymsLastSrc !== finalSrc) { miniArt._ymsLastSrc = finalSrc; miniArt.src = finalSrc; }
    if (lrcHeaderArt && lrcHeaderArt._ymsLastSrc !== finalSrc) { lrcHeaderArt._ymsLastSrc = finalSrc; lrcHeaderArt.src = finalSrc; }
    if (typeof applyDynamicTheme === 'function' && artImg) applyDynamicTheme(artImg, targetToken);
  }

  function applyCroppedYouTubeCoverFromUrl(url, videoId, targetToken = playbackToken) {
    const cached = getCachedYouTubeSquareCover(videoId);
    if (cached && cached.src) {
      applyYouTubeCoverViaUnifiedSetter(cached.src, videoId, cached.quality, targetToken);
      if (cached.quality >= 2) return;
    }
    const loader = new Image();
    loader.crossOrigin = 'anonymous';
    loader.onload = () => {
      loader.onload = null;
      loader.onerror = null;
      if (targetToken !== playbackToken || activeSource !== 'youtube') return;
      const activeYt = typeof YouTubeEngine !== 'undefined' ? YouTubeEngine.getCurrentTrack() : null;
      if (!activeYt || activeYt.videoId !== videoId) return;
      const squareDataUrl = cropYouTubeImageToSquareCover(loader);
      const finalSrc = squareDataUrl || url;
      if (squareDataUrl) setCachedYouTubeSquareCover(videoId, squareDataUrl, 1);
      applyYouTubeCoverViaUnifiedSetter(finalSrc, videoId, 1, targetToken);
    };
    loader.onerror = () => {
      loader.onload = null;
      loader.onerror = null;
      if (targetToken !== playbackToken || activeSource !== 'youtube') return;
      const activeYt = typeof YouTubeEngine !== 'undefined' ? YouTubeEngine.getCurrentTrack() : null;
      if (!activeYt || activeYt.videoId !== videoId) return;
      applyYouTubeCoverViaUnifiedSetter(url, videoId, 1, targetToken);
    };
    loader.src = url;
  }

  function loadBestYouTubeCoverImage(track, targetToken = playbackToken) {
    if (!track || !track.videoId) return;
    const videoId = track.videoId;
    const cached = getCachedYouTubeSquareCover(videoId);
    if (cached && cached.quality >= 2 && cached.src) {
      applyYouTubeCoverViaUnifiedSetter(cached.src, videoId, 2, targetToken);
      return;
    }
    const immediateUrl = track.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    applyCroppedYouTubeCoverFromUrl(immediateUrl, videoId, targetToken);

    const maxresUrl = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
    if (immediateUrl === maxresUrl) return;

    const probe = new Image();
    probe.crossOrigin = 'anonymous';
    probe.onload = () => {
      probe.onload = null;
      probe.onerror = null;
      if (targetToken !== playbackToken || activeSource !== 'youtube') return;
      const activeYt = typeof YouTubeEngine !== 'undefined' ? YouTubeEngine.getCurrentTrack() : null;
      if (!activeYt || activeYt.videoId !== videoId) return;
      if (probe.naturalWidth > 120) {
        track.thumbnail = maxresUrl;
        const squareHdUrl = cropYouTubeImageToSquareCover(probe) || maxresUrl;
        setCachedYouTubeSquareCover(videoId, squareHdUrl, 2);
        applyYouTubeCoverViaUnifiedSetter(squareHdUrl, videoId, 2, targetToken);
        if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
      }
    };
    probe.onerror = () => {
      probe.onload = null;
      probe.onerror = null;
    };
    probe.src = maxresUrl;
  }

  function syncYouTubeNowPlayingUI(track, activeToken = playbackToken, opts = {}) {
    if (!track) return;
    const isRestore = !!(opts && opts.isRestore);
    const cleanMeta = typeof extractCleanSongQueryFromYouTube === 'function'
      ? extractCleanSongQueryFromYouTube(track.title, track.channelTitle)
      : { artist: track.channelTitle || 'YouTube', title: track.title };
    const displayArtist = track.channelTitle || track.artist || cleanMeta.artist || 'YouTube Music';
    const ytTrackKey = `yt:${track.videoId}`;

    if (!isRestore) {
      triggerCoverSlideTransition((opts && opts.direction === 'prev') ? 'prev' : 'next');
    }
    const curCoverState = window._ymsActiveCoverState;
    const sameTrackCoverLoaded = !!(curCoverState && curCoverState.trackKey === ytTrackKey && curCoverState.quality >= 1 && curCoverState.src);
    if (!sameTrackCoverLoaded && typeof resetActivePlayerCoverState === 'function') {
      resetActivePlayerCoverState();
    }

    if (typeof checkTitleMarquee === 'function') checkTitleMarquee(track.title);
    const artistEl = document.getElementById('artist');
    const miniArtistEl = document.getElementById('mini-artist');
    const hvTitleEl = document.getElementById('hv-title');
    const hvArtistEl = document.getElementById('hv-artist');
    const nextFullArtist = `${displayArtist} • YouTube Music`;
    const nextMiniArtist = `${displayArtist} • YT`;
    if (artistEl && artistEl.innerText !== nextFullArtist) artistEl.innerText = nextFullArtist;
    if (miniArtistEl && miniArtistEl.innerText !== nextMiniArtist) miniArtistEl.innerText = nextMiniArtist;
    if (hvTitleEl && hvTitleEl.innerText !== track.title) hvTitleEl.innerText = track.title;
    if (hvArtistEl && hvArtistEl.innerText !== nextFullArtist) hvArtistEl.innerText = nextFullArtist;
    const cachedSq = getCachedYouTubeSquareCover(track.videoId);
    const headerCover = sameTrackCoverLoaded
      ? curCoverState.src
      : ((cachedSq && cachedSq.src) ? cachedSq.src : (track.thumbnail || defaultSvgCover));
    updateLyricsHeaderInfo(track.title, nextFullArtist, headerCover);

    const curvedLabel = document.getElementById('vinyl-curved-label');
    if (curvedLabel) {
      const phrase = `${displayArtist.toUpperCase()} • ${track.title.toUpperCase()} • `;
      const nextCurved = (phrase.repeat(5)).slice(0, 88);
      if (curvedLabel.textContent !== nextCurved) curvedLabel.textContent = nextCurved;
    }

    loadBestYouTubeCoverImage(track, activeToken);

    const specBadge = document.getElementById('audio-spec-badge');
    if (specBadge && specBadge.innerText !== 'YOUTUBE MUSIC • POWERAMP STREAM') {
      specBadge.innerText = 'YOUTUBE MUSIC • POWERAMP STREAM';
    }
    const explicitRestorePos = (opts && typeof opts.restoredPosition === 'number') ? opts.restoredPosition : null;
    const resumePos = explicitRestorePos !== null
      ? Math.max(0, explicitRestorePos)
      : ((pendingRestoreSeek && pendingRestoreSeek.source === 'youtube' && pendingRestoreSeek.trackKey === track.videoId)
        ? Math.max(0, Number(pendingRestoreSeek.position || 0))
        : 0);
    const tc = document.getElementById('time-curr');
    const td = document.getElementById('time-dur');
    const nextTc = fmtTime(resumePos);
    const nextTd = track.duration > 0 ? fmtTime(track.duration) : '0:00';
    if (tc && tc.innerText !== nextTc) tc.innerText = nextTc;
    if (td && td.innerText !== nextTd) td.innerText = nextTd;
    renderWaveformBars(generateWaveHeights(`YT_${track.videoId}`), ytTrackKey);
    updateWaveformProgress((track.duration > 0 && resumePos > 0) ? Math.min(1, resumePos / track.duration) : 0);

    updateFavUI(ytTrackKey);
    if (typeof updateMiniPlayerVisibility === 'function') updateMiniPlayerVisibility();
    if (typeof renderYouTubeResults === 'function') renderYouTubeResults();

    if (!(opts && opts.skipAutoLyrics) && typeof fetchLyrics === 'function') {
      fetchLyrics({
        fileName: `yt_${track.videoId}`,
        title: cleanMeta.title,
        artist: cleanMeta.artist,
        lrcText: null
      }, activeToken);
    }
  }

  function onLocalPlaybackStarted(idx, queueOverride = null, queueIdx = -1, playlistId = null, queueTitle = '') {
    const wasYouTube = (activeSource === 'youtube');
    if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.pause === 'function') YouTubeEngine.pause();
    cancelPendingAutoSkipTimers();
    activeSource = 'local';
    document.body.classList.remove('source-youtube', 'yt-interaction-needed');
    [artImg, miniArt].filter(Boolean).forEach(el => el.classList.remove('yt-letterbox-crop'));

    if (wasYouTube && savedLocalLayout && playerLayout !== savedLocalLayout) {
      setPlayerLayout(savedLocalLayout, true);
    } else if (wasYouTube) {
      if (typeof updateYouTubeDockGeometry === 'function') updateYouTubeDockGeometry();
      if (typeof refreshYouTubePlayerLyrics === 'function') refreshYouTubePlayerLyrics(true);
    }

    if (Array.isArray(queueOverride)) {
      activeQueue = queueOverride;
      activeQueueIndex = queueIdx;
      activePlaylistId = playlistId;
      activeQueueTitle = queueTitle || '';
    } else {
      activeQueue = [];
      activeQueueIndex = -1;
      activePlaylistId = null;
      activeQueueTitle = '';
    }
  }

  function isQueueItemPlayable(item, excludedVideoIds = null, excludedLocalKeys = null) {
    if (!item) return false;
    if (item.source === 'youtube' || (!item.source && (item.videoId || item.url))) {
      const vid = typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(item.videoId || item.url || '') : item.videoId;
      if (!vid) return false;
      if (item.unavailable === true || item.embeddable === false) return false;
      if (excludedVideoIds && excludedVideoIds.has(vid)) return false;
      return true;
    }
    const lKey = item.key || item.fileName || item.uri || '';
    if (!lKey) return false;
    if (excludedLocalKeys && excludedLocalKeys.has(lKey)) return false;
    if (Array.isArray(allSongs) && allSongs.length > 0) {
      const matchIdx = (typeof findLocalSongIndexByIdentity === 'function')
        ? findLocalSongIndexByIdentity(allSongs, { key: item.key, uri: item.uri, fileName: item.fileName })
        : allSongs.findIndex(s => s && !s.missing && ((item.key && s.key === item.key) || (item.fileName && s.fileName === item.fileName)));
      if (matchIdx < 0) return false;
    }
    return true;
  }

  function markQueueTrackUnplayable(videoId, isUnavailable = false, reason = '') {
    const cleanId = typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(videoId) : videoId;
    if (!cleanId || !Array.isArray(activeQueue)) return;
    activeQueue.forEach((it) => {
      if (it && it.source === 'youtube' && (typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(it.videoId) : it.videoId) === cleanId) {
        it.embeddable = false;
        if (isUnavailable) it.unavailable = true;
        if (reason) it.unavailableReason = reason;
      }
    });
  }

  function hasPlayableNextAfter(excludedVideoIds = null, excludedLocalKeys = null) {
    if (!Array.isArray(activeQueue) || !activeQueue.length) return false;
    return activeQueue.some((it, i) => i !== activeQueueIndex && isQueueItemPlayable(it, excludedVideoIds, excludedLocalKeys));
  }

  async function playYouTubeTrack(track, queueList = null, queueIdx = -1, playlistId = null, queueTitle = '', options = {}) {
    if (!track) return false;
    const validId = typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(track.videoId || track.url || '') : track.videoId;
    if (!validId || track.unavailable || track.embeddable === false) {
      const msg = track.unavailableReason || (!validId ? 'ID video YouTube không hợp lệ' : 'Video này đã bị xóa, riêng tư hoặc không thể phát');
      showToast(msg);
      return false;
    }

    const myToken = bumpPlaybackToken();
    if (pendingRestoreSeek && (pendingRestoreSeek.source !== 'youtube' || pendingRestoreSeek.trackKey !== validId)) {
      window.pendingRestoreSeek = null;
    }

    const normalizedTrack = {
      ...track,
      source: 'youtube',
      videoId: validId,
      title: track.title || `YouTube (${validId})`,
      channelTitle: track.channelTitle || track.artist || 'YouTube',
      artist: track.artist || track.channelTitle || 'YouTube',
      thumbnail: track.thumbnail || `https://i.ytimg.com/vi/${validId}/hqdefault.jpg`
    };

    if (audio && !audio.paused) audio.pause();
    silenceWebViewAudioElement();
    NativeAudioBridgeState.usingNative = false;
    NativeAudioBridgeState.nativeQueueActive = false;
    NativeAudioBridgeState.hasHybridYouTube = false;
    NativeAudioBridgeState.isPlaying = false;
    if (shouldUseNativeLocalAudioEngine()) {
      window.YMSNativeBridge.nativeSwitchToExternalSource({ source: 'youtube' }).catch(() => {});
    }
    activeSource = 'youtube';
    document.body.classList.add('source-youtube');
    applyPlayerLayoutUI(playerLayout, false);

    if (Array.isArray(queueList) && queueList.length > 0) {
      activeQueue = queueList;
      if (queueIdx >= 0 && queueIdx < queueList.length && (typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(queueList[queueIdx]?.videoId) : queueList[queueIdx]?.videoId) === validId) {
        activeQueueIndex = queueIdx;
      } else {
        activeQueueIndex = queueList.findIndex(t => t && (typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(t.videoId) : t.videoId) === validId);
      }
      activePlaylistId = playlistId;
      activeQueueTitle = queueTitle || '';
    } else {
      const results = (typeof YouTubeEngine !== 'undefined' && YouTubeEngine.getResults) ? YouTubeEngine.getResults() : [];
      const foundIdx = results.findIndex(r => r && (typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(r.videoId) : r.videoId) === validId);
      if (foundIdx !== -1) {
        activeQueue = results;
        activeQueueIndex = foundIdx;
      } else {
        activeQueue = [normalizedTrack];
        activeQueueIndex = 0;
      }
      activePlaylistId = playlistId;
      activeQueueTitle = queueTitle || '';
    }

    syncYouTubeNowPlayingUI(normalizedTrack, myToken, { direction: (options && options.direction === 'prev') ? 'prev' : 'next' });
    syncPlaybackUI(false);
    if (statusBadge) statusBadge.innerText = 'Đang tải...';
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
    if (typeof YouTubeEngine !== 'undefined') await YouTubeEngine.loadAndPlay(normalizedTrack, options);
    return true;
  }

  async function playUnifiedItem(item, queueList, queueIdx, playlistId = null, queueTitle = '', options = {}) {
    if (!item) return;
    const opts = (typeof options === 'object' && options) ? options : {};
    if (item.source === 'youtube' || (!item.source && item.videoId)) {
      await playYouTubeTrack(item, queueList, queueIdx, playlistId, queueTitle, opts);
    } else {
      const localIdx = (typeof findLocalSongIndexByIdentity === 'function')
        ? findLocalSongIndexByIdentity(allSongs, { key: item.key, uri: item.uri, fileName: item.fileName, allowMissing: true })
        : allSongs.findIndex(s => s.key === item.key || s.fileName === item.fileName);
      if (localIdx === -1) {
        const skipLocals = (opts.skipLocalKeys instanceof Set) ? new Set(opts.skipLocalKeys) : new Set();
        if (item.key || item.fileName) skipLocals.add(item.key || item.fileName);
        if (opts.isAutoSkip && Array.isArray(queueList) && queueList.length > 1 && hasPlayableNextAfter(opts.skipVideoIds || null, skipLocals)) {
          await playNext({ ...opts, isAutoSkip: true, skipLocalKeys: skipLocals });
          return;
        }
        showToast('Không tìm thấy bài hát Local này trong thư viện');
        return;
      }
      onLocalPlaybackStarted(localIdx, queueList, queueIdx, playlistId, queueTitle);
      await playByIndexLocal(localIdx, opts.direction === 'prev' ? 'prev' : 'next', { isAutoSkip: !!opts.isAutoSkip });
    }
  }

  async function togglePlay() {
    if (activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined') {
      if (YouTubeEngine.isPlaying()) {
        YouTubeEngine.pause();
        syncPlaybackUI(false);
      } else {
        if (audio && !audio.paused) audio.pause();
        if (statusBadge) statusBadge.innerText = 'Đang tải...';
        YouTubeEngine.play();
      }
      return;
    }
    await togglePlayLocal();
  }

  async function playNext(options = {}) {
    const opts = (typeof options === 'object' && options) ? options : {};
    const isAutoSkip = !!opts.isAutoSkip;
    const isAutoEnded = !!opts.isAutoEnded;
    const skipVideoIds = (opts.skipVideoIds instanceof Set) ? opts.skipVideoIds : null;
    const skipLocalKeys = (opts.skipLocalKeys instanceof Set) ? opts.skipLocalKeys : null;

    if (activeQueue.length > 0 && activeQueueIndex >= 0) {
      const hasYouTubeInQueue = activeQueue.some(it => it && (it.source === 'youtube' || (!it.source && it.videoId)));
      if (activeSource !== 'youtube' && !hasYouTubeInQueue && NativeAudioBridgeState.usingNative && NativeAudioBridgeState.nativeQueueActive && !isAutoSkip && !isAutoEnded && (!skipLocalKeys || skipLocalKeys.size === 0)) {
        if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
          window.YMSNativeBridge.sendMediaCommand('next').catch(() => {});
          return;
        }
      }
      const len = activeQueue.length;
      const playableIndices = [];
      for (let i = 0; i < len; i++) {
        if (isQueueItemPlayable(activeQueue[i], skipVideoIds, skipLocalKeys)) {
          playableIndices.push(i);
        }
      }

      if (!playableIndices.length) {
        if (activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
        if (audio && !audio.paused) audio.pause();
        syncPlaybackUI(false);
        showToast('Không có bài hát khả dụng để phát tiếp trong danh sách');
        return;
      }

      let nextIdx = -1;
      if (isShuffle) {
        const otherPlayable = playableIndices.filter(i => i !== activeQueueIndex);
        const pool = otherPlayable.length ? otherPlayable : playableIndices;
        nextIdx = pool[Math.floor(Math.random() * pool.length)];
      } else {
        const after = playableIndices.filter(i => i > activeQueueIndex);
        if (after.length > 0) {
          nextIdx = after[0];
        } else if ((isAutoEnded || isAutoSkip) && repeatMode === 0) {
          if (activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
          if (audio && !audio.paused) audio.pause();
          syncPlaybackUI(false);
          return;
        } else {
          nextIdx = playableIndices[0];
        }
      }

      if (nextIdx < 0) {
        if (activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
        if (audio && !audio.paused) audio.pause();
        syncPlaybackUI(false);
        return;
      }

      activeQueueIndex = nextIdx;
      await playUnifiedItem(activeQueue[nextIdx], activeQueue, nextIdx, activePlaylistId, activeQueueTitle, { isAutoSkip, skipVideoIds, skipLocalKeys, direction: 'next' });
      return;
    }
    playNextLocal(opts);
  }

  async function playPrev() {
    if (activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined') {
      if (YouTubeEngine.getCurrentTime() > 4) {
        YouTubeEngine.seekTo(0);
        updateWaveformProgress(0);
        const tc = document.getElementById('time-curr');
        if (tc) tc.innerText = '0:00';
        if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
        return;
      }
      if (activeQueue.length > 0 && activeQueueIndex >= 0) {
        const len = activeQueue.length;
        let prevIdx = -1;
        for (let step = 1; step <= len; step++) {
          const cand = (activeQueueIndex - step + len) % len;
          if (isQueueItemPlayable(activeQueue[cand])) {
            prevIdx = cand;
            break;
          }
        }
        if (prevIdx >= 0) {
          activeQueueIndex = prevIdx;
          await playUnifiedItem(activeQueue[prevIdx], activeQueue, prevIdx, activePlaylistId, activeQueueTitle, { direction: 'prev' });
        }
      }
      return;
    }
    if (activeQueue.length > 0 && activeQueueIndex >= 0) {
      const hasYouTubeInQueue = activeQueue.some(it => it && (it.source === 'youtube' || (!it.source && it.videoId)));
      if (!hasYouTubeInQueue && NativeAudioBridgeState.usingNative && NativeAudioBridgeState.nativeQueueActive) {
        if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
          window.YMSNativeBridge.sendMediaCommand('prev').catch(() => {});
          return;
        }
      }
      if (getActivePlaybackCurrentTime() > 4) {
        seekActivePlayback(0);
        lastSecCurr = 0;
        const tc = document.getElementById('time-curr');
        if (tc) tc.innerText = '0:00';
        updateWaveformProgress(0);
        if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
        return;
      }
      const len = activeQueue.length;
      let prevIdx = -1;
      for (let step = 1; step <= len; step++) {
        const cand = (activeQueueIndex - step + len) % len;
        if (isQueueItemPlayable(activeQueue[cand])) {
          prevIdx = cand;
          break;
        }
      }
      if (prevIdx >= 0) {
        activeQueueIndex = prevIdx;
        await playUnifiedItem(activeQueue[prevIdx], activeQueue, prevIdx, activePlaylistId, activeQueueTitle);
      }
      return;
    }
    playPrevLocal();
  }

  function saveYouTubeFavMeta(track, added) {
    try {
      const map = JSON.parse(safeGetStorage('yms_yt_fav_meta_v1', '{}'));
      if (added) {
        map[track.videoId] = buildUnifiedTrackDescriptorFromYouTube(track);
      } else {
        delete map[track.videoId];
      }
      safeSetStorage('yms_yt_fav_meta_v1', JSON.stringify(map));
    } catch (e) {}
  }

  function toggleFavoriteCurrent() {
    if (activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined') {
      const track = YouTubeEngine.getCurrentTrack();
      if (!track) return;
      const key = `yt:${track.videoId}`;
      const added = !favorites.has(key);
      added ? favorites.add(key) : favorites.delete(key);
      safeSetStorage('yms_favs', JSON.stringify(Array.from(favorites)));
      saveYouTubeFavMeta(track, added);
      updateFavUI(key, { animate: added });
      if (typeof currentLibCategory !== 'undefined' && (currentLibCategory === 'favs' || currentLibCategory === 'playlists') && typeof renderLibraryView === 'function') renderLibraryView();
      if (typeof window.YouTubeLibraryModule !== 'undefined') {
        if (typeof window.YouTubeLibraryModule.markViewsDirty === 'function') {
          window.YouTubeLibraryModule.markViewsDirty();
        }
        if (typeof window.YouTubeLibraryModule.refreshActiveHighlights === 'function') {
          window.YouTubeLibraryModule.refreshActiveHighlights();
        }
      }
      showToast(added ? 'Đã thêm bài YouTube vào Yêu thích' : 'Đã bỏ khỏi Yêu thích');
      return;
    }
    toggleFavoriteLocal();
  }

  function getQueueState() {
    return {
      source: activeSource,
      items: Array.isArray(activeQueue) ? activeQueue : [],
      index: activeQueueIndex,
      playlistId: activePlaylistId,
      playlistTitle: activeQueueTitle
    };
  }

  function syncNativeCustomQueueIfActive() {
    if (!NativeAudioBridgeState.usingNative || activeSource === 'youtube') return;
    if (!Array.isArray(activeQueue) || activeQueue.length === 0 || activeQueueIndex < 0) return;
    const desc = buildNativeQueueDescriptor(curIndex);
    NativeAudioBridgeState.hasHybridYouTube = !!desc.hasHybridYouTube;
    NativeAudioBridgeState.queueSignature = desc.queueSignature;
    if (!desc.hasHybridYouTube && desc.items.length > 0 && window.YMSNativeBridge && typeof window.YMSNativeBridge.nativeUpdateQueue === 'function') {
      window.YMSNativeBridge.nativeUpdateQueue({
        items: desc.items,
        currentIndex: desc.currentIndex,
        queueSignature: desc.queueSignature
      }).catch(() => {});
    }
  }

  async function enqueueTracks(tracks, playNextFlag = false) {
    const list = (Array.isArray(tracks) ? tracks : []).filter(t => isQueueItemPlayable(t));
    if (!list.length) return 0;

    if (!hasActiveTrack()) {
      activeQueue = [...list];
      activeQueueIndex = 0;
      activePlaylistId = null;
      activeQueueTitle = '';
      await playUnifiedItem(activeQueue[0], activeQueue, 0, null, '');
      return list.length;
    }

    if (!Array.isArray(activeQueue) || activeQueue.length === 0 || activeQueueIndex < 0) {
      let seedCurrent = null;
      if (activeSource === 'youtube' && typeof YouTubeEngine !== 'undefined') {
        const yt = YouTubeEngine.getCurrentTrack();
        if (yt) seedCurrent = buildUnifiedTrackDescriptorFromYouTube(yt);
      } else if (curIndex >= 0 && allSongs[curIndex]) {
        seedCurrent = buildUnifiedTrackDescriptorFromLocal(allSongs[curIndex]);
      }
      activeQueue = seedCurrent ? [seedCurrent, ...list] : [...list];
      activeQueueIndex = 0;
      activePlaylistId = null;
      activeQueueTitle = '';
      syncNativeCustomQueueIfActive();
      if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
      return list.length;
    }

    const insertAt = playNextFlag ? (activeQueueIndex + 1) : activeQueue.length;
    activeQueue.splice(insertAt, 0, ...list);
    syncNativeCustomQueueIfActive();
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
    return list.length;
  }

  function ensureEditableQueueSeeded() {
    if (Array.isArray(activeQueue) && activeQueue.length > 0 && activeQueueIndex >= 0) {
      return true;
    }
    if (!Array.isArray(allSongs) || allSongs.length === 0) return false;
    if (typeof buildUnifiedTrackDescriptorFromLocal !== 'function') return false;
    activeQueue = allSongs.map(s => buildUnifiedTrackDescriptorFromLocal(s)).filter(Boolean);
    if (!activeQueue.length) return false;
    let resolvedIdx = -1;
    if (curIndex >= 0 && allSongs[curIndex]) {
      const curKey = allSongs[curIndex].fileName || allSongs[curIndex].key || '';
      if (curKey) {
        resolvedIdx = activeQueue.findIndex(it => it && it.key === curKey);
      }
      if (resolvedIdx < 0 && curIndex < activeQueue.length) resolvedIdx = curIndex;
    }
    activeQueueIndex = resolvedIdx >= 0 ? resolvedIdx : 0;
    if (activeSource === 'none') activeSource = 'local';
    activePlaylistId = null;
    activeQueueTitle = '';
    return true;
  }

  function reorderQueueItem(fromIdx, toIdx) {
    if (!ensureEditableQueueSeeded()) return false;
    const len = activeQueue.length;
    if (fromIdx < 0 || fromIdx >= len || toIdx < 0 || toIdx >= len || fromIdx === toIdx) return false;
    const [moved] = activeQueue.splice(fromIdx, 1);
    activeQueue.splice(toIdx, 0, moved);
    if (fromIdx === activeQueueIndex) {
      activeQueueIndex = toIdx;
    } else if (fromIdx < activeQueueIndex && toIdx >= activeQueueIndex) {
      activeQueueIndex -= 1;
    } else if (fromIdx > activeQueueIndex && toIdx <= activeQueueIndex) {
      activeQueueIndex += 1;
    }
    syncNativeCustomQueueIfActive();
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
    return true;
  }

  function removeQueueItem(idx) {
    if (!ensureEditableQueueSeeded()) return false;
    const len = activeQueue.length;
    if (idx < 0 || idx >= len) return false;
    if (idx === activeQueueIndex) return false;
    activeQueue.splice(idx, 1);
    if (idx < activeQueueIndex) {
      activeQueueIndex -= 1;
    }
    syncNativeCustomQueueIfActive();
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
    return true;
  }

  function clearUpcomingQueue() {
    if (!ensureEditableQueueSeeded()) return 0;
    const removed = Math.max(0, activeQueue.length - (activeQueueIndex + 1));
    if (removed <= 0) return 0;
    activeQueue = activeQueue.slice(0, activeQueueIndex + 1);
    syncNativeCustomQueueIfActive();
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
    return removed;
  }

  function syncPlaylistQueueUpdate(playlistId, updatedItems) {
    if (activePlaylistId !== playlistId) return;
    if (!Array.isArray(updatedItems) || updatedItems.length === 0) {
      activeQueue = [];
      activeQueueIndex = -1;
      activePlaylistId = null;
      activeQueueTitle = '';
      if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
      return;
    }
    const currentTrack = (activeQueueIndex >= 0 && activeQueue[activeQueueIndex]) ? activeQueue[activeQueueIndex] : null;
    activeQueue = [...updatedItems];
    if (currentTrack) {
      const newIdx = activeQueue.findIndex(it =>
        currentTrack.source === 'youtube'
          ? (it.source === 'youtube' && it.videoId === currentTrack.videoId)
          : (it.source === 'local' && it.key === currentTrack.key)
      );
      activeQueueIndex = newIdx >= 0 ? newIdx : Math.min(activeQueueIndex, activeQueue.length - 1);
    } else {
      activeQueueIndex = 0;
    }
    syncNativeCustomQueueIfActive();
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(400);
  }

  function syncLocalTrackFromNative(trackKey, nativeQueueIdx = -1, trackUri = '', queueTrackIds = null) {
    if (activeSource === 'youtube') {
      if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.pause === 'function') YouTubeEngine.pause();
      document.body.classList.remove('source-youtube', 'yt-interaction-needed');
      [artImg, miniArt].filter(Boolean).forEach(el => el.classList.remove('yt-letterbox-crop'));
      if (savedLocalLayout && playerLayout !== savedLocalLayout) {
        setPlayerLayout(savedLocalLayout, true);
      }
    }
    activeSource = 'local';
    if (Array.isArray(activeQueue) && activeQueue.length > 0 && trackKey) {
      const targetKey = (Array.isArray(queueTrackIds) && nativeQueueIdx >= 0 && nativeQueueIdx < queueTrackIds.length && queueTrackIds[nativeQueueIdx])
        ? String(queueTrackIds[nativeQueueIdx])
        : String(trackKey);
      const matchesQueueItem = (it) => !!(it && it.source !== 'youtube' && (
        (it.key && (it.key === trackKey || it.key === targetKey)) ||
        (trackUri && it.uri && it.uri === trackUri) ||
        (it.fileName && (it.fileName === trackKey || it.fileName === targetKey))
      ));
      if (nativeQueueIdx >= 0 && nativeQueueIdx < activeQueue.length && matchesQueueItem(activeQueue[nativeQueueIdx])) {
        activeQueueIndex = nativeQueueIdx;
        return;
      }
      if (nativeQueueIdx >= 0) {
        let localCounter = 0;
        for (let i = 0; i < activeQueue.length; i++) {
          const it = activeQueue[i];
          if (!it || it.source === 'youtube') continue;
          if (localCounter === nativeQueueIdx && matchesQueueItem(it)) {
            activeQueueIndex = i;
            return;
          }
          localCounter++;
        }
      }
      const matchIdx = activeQueue.findIndex(matchesQueueItem);
      if (matchIdx >= 0) {
        activeQueueIndex = matchIdx;
      } else if (nativeQueueIdx >= 0 && nativeQueueIdx < activeQueue.length && activeQueue[nativeQueueIdx]?.source !== 'youtube') {
        activeQueueIndex = nativeQueueIdx;
      }
    }
  }

  function restoreStateSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    activeSource = snap.source || 'none';
    activeQueue = Array.isArray(snap.queue) ? snap.queue : [];
    activeQueueIndex = typeof snap.queueIndex === 'number' ? snap.queueIndex : -1;
    activePlaylistId = snap.playlistId || null;
    activeQueueTitle = snap.queueTitle || '';
    document.body.classList.toggle('source-youtube', activeSource === 'youtube');
    if (activeSource === 'youtube') {
      applyPlayerLayoutUI(playerLayout, false);
    } else {
      [artImg, miniArt].filter(Boolean).forEach(el => el.classList.remove('yt-letterbox-crop'));
    }
  }

  return {
    getActiveSource,
    hasActiveTrack,
    isYouTubePlaying,
    getFavoriteKeyForTrack,
    getQueueState,
    isQueueItemPlayable,
    markQueueTrackUnplayable,
    hasPlayableNextAfter,
    enqueueTracks,
    reorderQueueItem,
    removeQueueItem,
    clearUpcomingQueue,
    syncPlaylistQueueUpdate,
    syncLocalTrackFromNative,
    syncYouTubeNowPlayingUI,
    restoreStateSnapshot,
    onLocalPlaybackStarted,
    playYouTubeTrack,
    playUnifiedItem,
    togglePlay,
    playNext,
    playPrev,
    toggleFavoriteCurrent
  };
})();

window.UnifiedPlaybackController = UnifiedPlaybackController;

async function playByIndex(idx, direction = 'next', preserveOrOptions = false) {
  const opts = (typeof preserveOrOptions === 'object' && preserveOrOptions)
    ? preserveOrOptions
    : { preserveCustomQueue: !!preserveOrOptions };
  if (!opts.preserveCustomQueue) {
    UnifiedPlaybackController.onLocalPlaybackStarted(idx);
  }
  return await playByIndexLocal(idx, direction, opts);
}

async function togglePlay() {
  return await UnifiedPlaybackController.togglePlay();
}

async function playNext(options) {
  return await UnifiedPlaybackController.playNext(options);
}

async function playPrev() {
  return await UnifiedPlaybackController.playPrev();
}

function toggleFavorite() {
  return UnifiedPlaybackController.toggleFavoriteCurrent();
}

function bindAudioElementEvents() {
  if (!audio || audio.dataset.ymsBound === '1') return;
  audio.dataset.ymsBound = '1';
  if (window.YMSDiag) window.YMSDiag.registerListener('audioElement');

  audio.addEventListener('play', () => {
    if (NativeAudioBridgeState.usingNative) {
      silenceWebViewAudioElement();
      return;
    }
    if (UnifiedPlaybackController.getActiveSource() === 'youtube') {
      if (typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
      document.body.classList.remove('source-youtube');
    }
    localAutoSkipCount = 0;
    localErrorStreakKeys.clear();
    if (pendingLocalAutoSkipTimer) { clearTimeout(pendingLocalAutoSkipTimer); window.pendingLocalAutoSkipTimer = null; }
    syncPlaybackUI(true);
    if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(500);
  });

  audio.addEventListener('pause', () => {
    if (NativeAudioBridgeState.usingNative) return;
    syncPlaybackUI(false);
    if (typeof savePlaybackStateNow === 'function') savePlaybackStateNow();
    if (visualizerStyle === 'liquid' && typeof shouldRunVisualizer === 'function' && shouldRunVisualizer()) {
      startVisualizerLoop();
    }
  });

  audio.addEventListener('seeked', () => {
    if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
    if (typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
  });

  audio.addEventListener('loadedmetadata', () => {
    if (UnifiedPlaybackController.getActiveSource() === 'youtube') return;
    if (!audio.src || curIndex < 0 || !allSongs[curIndex]) return;
    if (isFinite(audio.duration) && audio.duration > 0) {
      const song = allSongs[curIndex];
      const sKey = song.key || song.fileName;
      if (pendingRestoreSeek && pendingRestoreSeek.source === 'local' && pendingRestoreSeek.trackKey === sKey) {
        const seekTarget = Math.max(0, Math.min(Math.max(0, audio.duration - 0.25), Number(pendingRestoreSeek.position || 0)));
        window.pendingRestoreSeek = null;
        if (seekTarget > 0.2) {
          try { audio.currentTime = seekTarget; } catch (e) {}
        }
      }
      const durEl = document.getElementById('time-dur');
      if (durEl) {
        lastSecDur = Math.floor(audio.duration);
        durEl.innerText = fmtTime(audio.duration);
      }
      if (!song.duration || Math.abs(song.duration - audio.duration) > 1.5) {
        song.duration = audio.duration;
        persistSongMetaBatch([{ ...song, order: song.id, _newThumbBlob: null, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);
        if (typeof markLibraryStatsDirty === 'function') markLibraryStatsDirty();
        if (typeof updateLibraryStatsBar === 'function') updateLibraryStatsBar(true);
      }
      if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), false);
    }
  });

  audio.addEventListener('error', () => {
    if (UnifiedPlaybackController.getActiveSource() === 'youtube') return;
    if (!audio.src) return;
    const errToken = playbackToken;
    syncPlaybackUI(false);
    const song = (curIndex >= 0 && allSongs[curIndex]) ? allSongs[curIndex] : null;
    let permissionRevoked = false;
    if (song && song.uri && typeof hasCapacitorLocalMusicBridge === 'function' && hasCapacitorLocalMusicBridge()) {
      Promise.resolve(window.YMSNative.hasPersistedMusicAccess()).then(pRes => {
        if (pRes && !pRes.granted && typeof setLibraryPermissionWarning === 'function') {
          setLibraryPermissionWarning(true);
        }
      }).catch(() => {});
    } else if (song && song.uri && typeof hasNativeMusicBridge === 'function' && hasNativeMusicBridge()) {
      const b = typeof getAndroidBridge === 'function' ? getAndroidBridge() : null;
      if (b && typeof b.hasPersistedAccess === 'function') {
        try { permissionRevoked = !b.hasPersistedAccess(); } catch (e) {}
      }
    }
    if (permissionRevoked) {
      if (typeof setLibraryPermissionWarning === 'function') setLibraryPermissionWarning(true);
      showToast('Quyền truy cập thư mục nhạc đã bị thu hồi — chạm Cho phép để kết nối lại');
      return;
    }
    if (song) {
      song.missing = true;
      localErrorStreakKeys.add(song.key || song.fileName);
      persistSongMetaBatch([{ ...song, missing: true, order: song.id, _newThumbBlob: null, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);
      if (typeof updateMissingFilesBanner === 'function') updateMissingFilesBanner();
      if (typeof renderLibraryView === 'function' && document.getElementById('tab-folders')?.classList.contains('active')) {
        renderLibraryView();
      }
    }
    const now = Date.now();
    if (now - lastLocalSkipTs > 4000) {
      localAutoSkipCount = 0;
      localErrorStreakKeys.clear();
      if (song) localErrorStreakKeys.add(song.key || song.fileName);
    }
    lastLocalSkipTs = now;
    localAutoSkipCount++;
    const qState = UnifiedPlaybackController.getQueueState();
    const hasCustomQ = Array.isArray(qState.items) && qState.items.length > 0;
    const hasRemaining = hasCustomQ
      ? UnifiedPlaybackController.hasPlayableNextAfter(null, localErrorStreakKeys)
      : getPlayableLocalIndices(localErrorStreakKeys).length > 0;
    const qCount = hasCustomQ ? qState.items.length : allSongs.length;
    if (hasRemaining && qCount > 1 && localAutoSkipCount < Math.min(qCount, 6)) {
      showToast('Tệp âm thanh bị lỗi hoặc đã bị xóa — đang chuyển bài tiếp...');
      if (pendingLocalAutoSkipTimer) clearTimeout(pendingLocalAutoSkipTimer);
      window.pendingLocalAutoSkipTimer = setTimeout(() => {
        window.pendingLocalAutoSkipTimer = null;
        if (playbackToken !== errToken) return;
        if (UnifiedPlaybackController.getActiveSource() === 'youtube') return;
        playNext({ isAutoSkip: true, skipLocalKeys: new Set(localErrorStreakKeys) });
      }, 250);
    } else {
      localAutoSkipCount = 0;
      localErrorStreakKeys.clear();
      showToast('Không thể phát tệp âm thanh này');
    }
  });

  audio.ontimeupdate = () => {
    if (NativeAudioBridgeState.usingNative) return;
    if (window.isSeekScrubbing || document.hidden) return;
    if (UnifiedPlaybackController.getActiveSource() === 'youtube') return;
    if (!document.body.classList.contains('on-player-tab')) return;
    if (!isFinite(audio.duration) || audio.duration <= 0) return;
    updateWaveformProgress(audio.currentTime / audio.duration);
    const secC = Math.floor(audio.currentTime);
    const secD = Math.floor(audio.duration);
    if (secC !== lastSecCurr) {
      lastSecCurr = secC;
      cachedTimeCurrEl = getCachedAudioEl(cachedTimeCurrEl, 'time-curr');
      if (cachedTimeCurrEl) cachedTimeCurrEl.innerText = fmtTime(audio.currentTime);
    }
    if (secD !== lastSecDur) {
      lastSecDur = secD;
      cachedTimeDurEl = getCachedAudioEl(cachedTimeDurEl, 'time-dur');
      if (cachedTimeDurEl) cachedTimeDurEl.innerText = fmtTime(audio.duration);
    }
  };

  audio.onended = () => {
    if (NativeAudioBridgeState.usingNative) return;
    if (UnifiedPlaybackController.getActiveSource() === 'youtube') return;
    if (sleepTimerType === 'eot') {
      if (typeof setSleepTimer === 'function') setSleepTimer('off');
      audio.pause();
      syncPlaybackUI(false);
    } else if (repeatMode === 2) {
      audio.currentTime = 0;
      lastSecCurr = 0;
      const tc = document.getElementById('time-curr');
      if (tc) tc.innerText = '0:00';
      updateWaveformProgress(0);
      audio.play().catch(() => syncPlaybackUI(false));
    } else {
      playNext({ isAutoEnded: true });
    }
  };
}

function hydrateLocalTrackUIFromNativeSong(song, idx, posSec, durSec, isPlayingNow, opts = {}) {
  window.curIndex = idx;
  const songKey = getSongPrimaryKey(song);
  const myToken = bumpPlaybackToken();
  const myGen = Number(opts.trackGeneration || NativeAudioBridgeState.trackGeneration || 0);
  const corrId = opts.correlationId || '';
  if (pendingRestoreSeek && pendingRestoreSeek.source === 'local') {
    window.pendingRestoreSeek = null;
  }

  const prevCovState = window._ymsActiveCoverState;
  const coverAlreadySameSong = !!(prevCovState && prevCovState.trackKey === songKey);
  if (!coverAlreadySameSong) {
    if (activeHqCoverBlobUrl && String(activeHqCoverBlobUrl).startsWith('blob:')) {
      try { URL.revokeObjectURL(activeHqCoverBlobUrl); } catch (e) {}
    }
    activeHqCoverBlobUrl = null;
    window.activeHqCoverBlobUrl = null;
    if (typeof resetActivePlayerCoverState === 'function') resetActivePlayerCoverState();
  }

  if (typeof checkTitleMarquee === 'function') checkTitleMarquee(song.title);
  const artistAlbumStr = song.album && song.album !== song.folder ? `${song.artist} - ${song.album}` : song.artist;
  cachedArtistEl = getCachedAudioEl(cachedArtistEl, 'artist');
  cachedMiniArtistEl = getCachedAudioEl(cachedMiniArtistEl, 'mini-artist');
  cachedHvTitleEl = getCachedAudioEl(cachedHvTitleEl, 'hv-title');
  cachedHvArtistEl = getCachedAudioEl(cachedHvArtistEl, 'hv-artist');
  if (cachedArtistEl && cachedArtistEl.innerText !== artistAlbumStr) cachedArtistEl.innerText = artistAlbumStr;
  if (cachedMiniArtistEl && cachedMiniArtistEl.innerText !== song.artist) cachedMiniArtistEl.innerText = song.artist;
  if (cachedHvTitleEl && cachedHvTitleEl.innerText !== song.title) cachedHvTitleEl.innerText = song.title;
  if (cachedHvArtistEl && cachedHvArtistEl.innerText !== song.artist) cachedHvArtistEl.innerText = song.artist;
  updateLyricsHeaderInfo(song.title, artistAlbumStr, (!coverAlreadySameSong ? (song.coverUrl || defaultSvgCover) : undefined));

  cachedCurvedLabelEl = getCachedAudioEl(cachedCurvedLabelEl, 'vinyl-curved-label');
  if (cachedCurvedLabelEl) {
    const phrase = `${song.artist.toUpperCase()} • ${song.title.toUpperCase()} • `;
    const nextLabel = (phrase.repeat(5)).slice(0, 88);
    if (cachedCurvedLabelEl.textContent !== nextLabel) cachedCurvedLabelEl.textContent = nextLabel;
  }
  const ext = song.format || ((song.fileName || '').split('.').pop() || 'AUDIO').toUpperCase();
  const khz = ((song.sampleRate || 44100) / 1000).toFixed(1).replace(/\.0$/, '');
  const detailSpec = song.bitDepth ? `${song.bitDepth}-BIT` : (song.bitrate ? `${song.bitrate} KBPS` : ext);
  const nextSpecStr = `${khz} KHZ • ${detailSpec} • ${ext}`;
  cachedSpecBadgeEl = getCachedAudioEl(cachedSpecBadgeEl, 'audio-spec-badge');
  if (cachedSpecBadgeEl && cachedSpecBadgeEl.innerText !== nextSpecStr) cachedSpecBadgeEl.innerText = nextSpecStr;

  const effectiveDur = durSec > 0 ? durSec : (song.duration || 0);
  renderWaveformBars(generateWaveHeights(song.uri || song.fileName), songKey);
  updateWaveformProgress(effectiveDur > 0 ? Math.min(1, posSec / effectiveDur) : 0);

  const thumbCover = (song.coverUrl && (!song.coverUrl.startsWith('blob:') || activeCoverUrls.has(song.coverUrl))) ? song.coverUrl : defaultSvgCover;
  applyActivePlayerCover(thumbCover, songKey, { quality: isDefaultCover(thumbCover) ? 0 : 1, token: myToken, applyTheme: true });

  const isNativeSongUri = !!(song.uri && (typeof isNativePlayableTrackUri === 'function' ? isNativePlayableTrackUri(song.uri) : String(song.uri).startsWith('content://')));
  const isCallbackCurrent = () => {
    const curAtResolve = allSongs[curIndex];
    const curGen = Number(NativeAudioBridgeState.trackGeneration || 0);
    const genOk = (myGen === 0 || curGen === 0 || curGen === myGen);
    return playbackToken === myToken && genOk && !!curAtResolve && getSongPrimaryKey(curAtResolve) === songKey;
  };

  if ((song.coverFp || isNativeSongUri) && isDefaultCover(thumbCover) && typeof ensureSongCoverLoaded === 'function') {
    ensureSongCoverLoaded(song, { maxDim: 512 }).then(cachedCover => {
      if (!isCallbackCurrent()) {
        if (window.YMSDiag) window.YMSDiag.recordDrop(corrId, 'stale_hydrate_thumb_cover', { songKey, myToken, myGen });
        return;
      }
      if (!cachedCover || isDefaultCover(cachedCover) || activeHqCoverBlobUrl) return;
      applyActivePlayerCover(cachedCover, songKey, { quality: 1, token: myToken, applyTheme: true });
    });
  }
  if (isNativeSongUri && typeof ensureNativeHqCoverDataUrlForSong === 'function') {
    const hqMaxDim = (window.YMSPerf && typeof window.YMSPerf.getProfile === 'function') ? (window.YMSPerf.getProfile().hqCoverMaxDim || 1024) : 1024;
    ensureNativeHqCoverDataUrlForSong(song, { maxDim: hqMaxDim }).then(hqDataUrl => {
      if (!isCallbackCurrent()) {
        if (window.YMSDiag) window.YMSDiag.recordDrop(corrId, 'stale_hydrate_hq_cover', { songKey, myToken, myGen });
        return;
      }
      if (!hqDataUrl || !hqDataUrl.startsWith('data:image/')) return;
      if (activeHqCoverBlobUrl && activeHqCoverBlobUrl.startsWith('blob:')) URL.revokeObjectURL(activeHqCoverBlobUrl);
      activeHqCoverBlobUrl = hqDataUrl;
      window.activeHqCoverBlobUrl = hqDataUrl;
      applyActivePlayerCover(hqDataUrl, songKey, { quality: 2, token: myToken, applyTheme: true });
    });
  }

  updateFavUI(song.fileName || songKey);
  if (typeof updateLibraryNowPlayingState === 'function') {
    if (document.getElementById('tab-folders')?.classList.contains('active')) {
      updateLibraryNowPlayingState();
      window._libNeedsPlayingHighlightSync = false;
    } else {
      window._libNeedsPlayingHighlightSync = true;
    }
  }
  if (typeof updateMiniPlayerVisibility === 'function') updateMiniPlayerVisibility();
  if (typeof fetchLyrics === 'function') fetchLyrics(song, myToken);
  if (typeof syncPlaybackUI === 'function') syncPlaybackUI(isPlayingNow);
}

let _lastNativeSnapshotVersion = 0;
let _lastNativeTrackGeneration = 0;
let _lastNativeSessionId = '';
let _nativeSnapshotApplyDepth = 0;

function applyNativePlaybackSnapshot(snap, reason = '', correlationId = '') {
  if (!snap || !snap.available) return;

  _nativeSnapshotApplyDepth++;
  window._ymsApplyingNativeSnapshot = true;
  try {
    const activeSrc = typeof UnifiedPlaybackController !== 'undefined' ? UnifiedPlaybackController.getActiveSource() : 'local';
    const lastAct = String(snap.lastAction || reason || '');
    const snapSessionId = snap.nativeSessionId ? String(snap.nativeSessionId) : '';
    const snapGen = Number(snap.trackGeneration || 0);
    const snapVer = Number(snap.stateVersion || 0);

    const sameSession = !snapSessionId || !_lastNativeSessionId || snapSessionId === _lastNativeSessionId;
    if (!sameSession) {
      _lastNativeSnapshotVersion = 0;
      _lastNativeTrackGeneration = 0;
    }
    if (snapSessionId) _lastNativeSessionId = snapSessionId;

    if (sameSession) {
      if (snapGen > 0 && _lastNativeTrackGeneration > 0 && snapGen < _lastNativeTrackGeneration) {
        if (window.YMSDiag) {
          window.YMSDiag.recordDrop(correlationId, 'stale_track_generation', {
            snapGen,
            currentGen: _lastNativeTrackGeneration,
            trackId: snap.trackId || '',
            reason
          });
        }
        return;
      }
      if ((snapGen === 0 || snapGen === _lastNativeTrackGeneration) && snapVer > 0 && snapVer < _lastNativeSnapshotVersion) {
        if (window.YMSDiag) {
          window.YMSDiag.recordDrop(correlationId, 'stale_state_version', {
            snapVer,
            currentVer: _lastNativeSnapshotVersion,
            snapGen,
            trackId: snap.trackId || '',
            reason
          });
        }
        return;
      }
    }

    if (snapGen > _lastNativeTrackGeneration) {
      _lastNativeTrackGeneration = snapGen;
      _lastNativeSnapshotVersion = snapVer;
    } else if (snapVer > _lastNativeSnapshotVersion) {
      _lastNativeSnapshotVersion = snapVer;
    }

    if (!snap.nativeEngineActive || !snap.hasTrack || snap.source !== 'local') {
      if (NativeAudioBridgeState.usingNative) {
        NativeAudioBridgeState.usingNative = false;
        NativeAudioBridgeState.nativeQueueActive = false;
        NativeAudioBridgeState.hasHybridYouTube = false;
        NativeAudioBridgeState.isPlaying = false;
        NativeAudioBridgeState.trackKey = '';
        NativeAudioBridgeState.trackUri = '';
        NativeAudioBridgeState.trackGeneration = 0;
        NativeAudioBridgeState.queueIndex = -1;
        NativeAudioBridgeState.queueTrackIds = [];
        if (activeSrc !== 'youtube' && typeof syncPlaybackUI === 'function') {
          syncPlaybackUI(false);
        }
      }
      return;
    }

    const isRecoveryReason = reason === 'startup_idb_hydrated' || reason === 'startup_reconcile' ||
      reason === 'webview_resume' || reason === 'visibility_visible' || reason === 'pageshow' ||
      reason === 'native_onAppResumed' || reason === 'pip_init' || reason === 'overlay_permission_changed';
    if (activeSrc === 'youtube' && !isRecoveryReason && !snap.isPlaying) {
      return;
    }

    silenceWebViewAudioElement();

    const prevTrackKey = NativeAudioBridgeState.trackKey;
    const prevTrackGen = NativeAudioBridgeState.trackGeneration;
    const nextTrackKey = String(snap.trackId || '');
    const nextUri = String(snap.trackUri || '');
    const nextPlaying = !!snap.isPlaying;
    const nextPos = Math.max(0, Number(snap.position !== undefined ? snap.position : (Number(snap.positionMs || 0) / 1000)) || 0);
    const nextDur = Math.max(0, Number(snap.duration !== undefined ? snap.duration : (Number(snap.durationMs || 0) / 1000)) || 0);

    NativeAudioBridgeState.usingNative = true;
    NativeAudioBridgeState.nativeQueueActive = true;
    NativeAudioBridgeState.trackKey = nextTrackKey;
    NativeAudioBridgeState.trackUri = nextUri;
    NativeAudioBridgeState.trackGeneration = snapGen > 0 ? snapGen : NativeAudioBridgeState.trackGeneration;
    NativeAudioBridgeState.nativeSessionId = snapSessionId;
    NativeAudioBridgeState.lastStateVersion = snapVer;
    NativeAudioBridgeState.queueIndex = typeof snap.queueIndex === 'number' ? snap.queueIndex : -1;
    if (Array.isArray(snap.queueTrackIds)) NativeAudioBridgeState.queueTrackIds = snap.queueTrackIds;
    NativeAudioBridgeState.isPlaying = nextPlaying;
    NativeAudioBridgeState.positionSec = nextPos;
    NativeAudioBridgeState.durationSec = nextDur;
    NativeAudioBridgeState.updatedPerfMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (snap.queueSignature) NativeAudioBridgeState.queueSignature = String(snap.queueSignature);
    NativeAudioBridgeState.shuffleEnabled = !!snap.shuffleEnabled;
    NativeAudioBridgeState.repeatMode = Number(snap.repeatMode || 0);
    if (typeof snap.eqHardwareSupported === 'boolean') NativeAudioBridgeState.eqHardwareSupported = snap.eqHardwareSupported;
    NativeAudioBridgeState.lastSnapshotAt = Date.now();

    if (typeof snap.shuffleEnabled === 'boolean' && snap.shuffleEnabled !== window.isShuffle) {
      window.isShuffle = !!snap.shuffleEnabled;
      safeSetStorage('yms_shuffle', String(window.isShuffle));
      if (btnShuffle) btnShuffle.classList.toggle('active', window.isShuffle);
      if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
    }
    if (typeof snap.repeatMode === 'number' && !NativeAudioBridgeState.hasHybridYouTube && snap.repeatMode !== window.repeatMode) {
      window.repeatMode = Number(snap.repeatMode).valueOf();
      safeSetStorage('yms_repeat', String(window.repeatMode));
      if (btnRepeat) btnRepeat.classList.toggle('active', window.repeatMode > 0);
      if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
    }

    let songIdx = -1;
    if (Array.isArray(allSongs) && allSongs.length > 0) {
      songIdx = (typeof findLocalSongIndexByIdentity === 'function')
        ? findLocalSongIndexByIdentity(allSongs, { key: nextTrackKey, uri: nextUri, fileName: snap.fileName || nextTrackKey })
        : allSongs.findIndex(s => s && !s.missing && ((nextTrackKey && (s.key === nextTrackKey || s.fileName === nextTrackKey)) || (nextUri && s.uri === nextUri)));
    }

    const curSong = (curIndex >= 0 && curIndex < allSongs.length) ? allSongs[curIndex] : null;
    const curUiKey = curSong ? getSongPrimaryKey(curSong) : '';
    const resolvedSongKey = (songIdx >= 0 && allSongs[songIdx]) ? getSongPrimaryKey(allSongs[songIdx]) : nextTrackKey;
    const isSameTrackAlreadyHydrated = songIdx >= 0 &&
      songIdx === curIndex &&
      activeSrc === 'local' &&
      (curUiKey === resolvedSongKey || curUiKey === nextTrackKey || (nextUri && curSong && curSong.uri === nextUri));

    if (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.syncLocalTrackFromNative === 'function') {
      UnifiedPlaybackController.syncLocalTrackFromNative(
        resolvedSongKey || nextTrackKey,
        typeof snap.queueIndex === 'number' ? snap.queueIndex : -1,
        nextUri,
        Array.isArray(snap.queueTrackIds) ? snap.queueTrackIds : null
      );
    }

    if (window.YMSDiag && correlationId) {
      window.YMSDiag.log(correlationId, 'step_c_diff_apply', {
        trackId: resolvedSongKey || nextTrackKey,
        trackGeneration: NativeAudioBridgeState.trackGeneration,
        queueIndex: NativeAudioBridgeState.queueIndex,
        isSameTrackAlreadyHydrated,
        isPlaying: nextPlaying,
        posSec: Math.round(nextPos * 10) / 10
      });
    }

    if (songIdx >= 0) {
      if (isSameTrackAlreadyHydrated) {
        if (window.playbackToken === 0) window.playbackToken = 1;
        const stableSong = allSongs[songIdx];
        const stableKey = getSongPrimaryKey(stableSong);
        if (pendingRestoreSeek && pendingRestoreSeek.source === 'local') {
          window.pendingRestoreSeek = null;
        }
        // Diff-only: preserve cover art, waveform, and animations; only fill missing assets
        if (_renderedWaveformTrackKey !== stableKey && typeof renderWaveformBars === 'function' && typeof generateWaveHeights === 'function') {
          renderWaveformBars(generateWaveHeights(stableSong.uri || stableSong.fileName), stableKey);
        }
        if (typeof fetchLyrics === 'function' && (!window.ymsLyricsTrackKey || window.ymsLyricsTrackKey !== getLyricsCacheKey?.(stableSong) || (window.ymsLyricsLoadState !== 'loaded' && window.ymsLyricsLoadState !== 'ready' && window.ymsLyricsLoadState !== 'empty' && window.ymsLyricsLoadState !== 'loading'))) {
          fetchLyrics(stableSong, window.playbackToken);
        }
        const covState = window._ymsActiveCoverState;
        if ((!covState || covState.quality === 0 || covState.trackKey !== stableKey) && !activeHqCoverBlobUrl) {
          const thumbCover = (stableSong.coverUrl && (!stableSong.coverUrl.startsWith('blob:') || activeCoverUrls.has(stableSong.coverUrl))) ? stableSong.coverUrl : defaultSvgCover;
          if (!isDefaultCover(thumbCover)) {
            applyActivePlayerCover(thumbCover, stableKey, { quality: 1, token: window.playbackToken, applyTheme: true });
          } else if (stableSong.uri && typeof ensureNativeHqCoverDataUrlForSong === 'function') {
            const myTok = window.playbackToken;
            const myGen = NativeAudioBridgeState.trackGeneration;
            const hqMaxDim = (window.YMSPerf && typeof window.YMSPerf.getProfile === 'function') ? (window.YMSPerf.getProfile().hqCoverMaxDim || 1024) : 1024;
            ensureNativeHqCoverDataUrlForSong(stableSong, { maxDim: hqMaxDim }).then(hqDataUrl => {
              const curAtResolve = allSongs[curIndex];
              const curGenNow = Number(NativeAudioBridgeState.trackGeneration || 0);
              if (window.playbackToken !== myTok || (myGen && curGenNow && curGenNow !== myGen) || !curAtResolve || getSongPrimaryKey(curAtResolve) !== stableKey || !hqDataUrl || !hqDataUrl.startsWith('data:image/')) {
                return;
              }
              if (activeHqCoverBlobUrl && activeHqCoverBlobUrl.startsWith('blob:')) URL.revokeObjectURL(activeHqCoverBlobUrl);
              activeHqCoverBlobUrl = hqDataUrl;
              window.activeHqCoverBlobUrl = hqDataUrl;
              applyActivePlayerCover(hqDataUrl, stableKey, { quality: 2, token: myTok, applyTheme: true });
            });
          }
        }
      } else {
        if (prevTrackKey && prevTrackKey !== nextTrackKey && (reason === 'native_exo_transition' || reason === 'native_next' || reason === 'native_prev')) {
          triggerCoverSlideTransition(reason === 'native_prev' ? 'prev' : 'next');
        }
        hydrateLocalTrackUIFromNativeSong(allSongs[songIdx], songIdx, nextPos, nextDur, nextPlaying, {
          trackGeneration: NativeAudioBridgeState.trackGeneration,
          correlationId
        });
      }
    } else if (nextTrackKey && (curUiKey !== nextTrackKey || prevTrackGen !== NativeAudioBridgeState.trackGeneration)) {
      if (typeof checkTitleMarquee === 'function' && snap.title) checkTitleMarquee(snap.title);
      cachedArtistEl = getCachedAudioEl(cachedArtistEl, 'artist');
      cachedMiniArtistEl = getCachedAudioEl(cachedMiniArtistEl, 'mini-artist');
      cachedHvTitleEl = getCachedAudioEl(cachedHvTitleEl, 'hv-title');
      cachedHvArtistEl = getCachedAudioEl(cachedHvArtistEl, 'hv-artist');
      if (cachedArtistEl && snap.artist && cachedArtistEl.innerText !== snap.artist) cachedArtistEl.innerText = snap.artist;
      if (cachedMiniArtistEl && snap.artist && cachedMiniArtistEl.innerText !== snap.artist) cachedMiniArtistEl.innerText = snap.artist;
      if (cachedHvTitleEl && snap.title && cachedHvTitleEl.innerText !== snap.title) cachedHvTitleEl.innerText = snap.title;
      if (cachedHvArtistEl && snap.artist && cachedHvArtistEl.innerText !== snap.artist) cachedHvArtistEl.innerText = snap.artist;
      if (_renderedWaveformTrackKey !== nextTrackKey) {
        renderWaveformBars(generateWaveHeights(nextUri || nextTrackKey), nextTrackKey);
      }
    }

    if (songIdx >= 0 && allSongs[songIdx] && nextDur > 0 && (!allSongs[songIdx].duration || Math.abs(allSongs[songIdx].duration - nextDur) > 1.5)) {
      allSongs[songIdx].duration = nextDur;
      persistSongMetaBatch([{ ...allSongs[songIdx], order: allSongs[songIdx].id, _newThumbBlob: null, _preserveExistingLrc: !!allSongs[songIdx].hasLrc && !allSongs[songIdx].lrcText }]);
    }

    const effectiveDur = nextDur > 0 ? nextDur : getActivePlaybackDuration();
    if (!window.isSeekScrubbing) {
      const nextSecC = Math.floor(nextPos);
      if (nextSecC !== lastSecCurr) {
        lastSecCurr = nextSecC;
        cachedTimeCurrEl = getCachedAudioEl(cachedTimeCurrEl, 'time-curr');
        if (cachedTimeCurrEl) cachedTimeCurrEl.innerText = fmtTime(nextPos);
      }
      if (effectiveDur > 0) {
        const nextSecD = Math.floor(effectiveDur);
        if (nextSecD !== lastSecDur) {
          lastSecDur = nextSecD;
          cachedTimeDurEl = getCachedAudioEl(cachedTimeDurEl, 'time-dur');
          if (cachedTimeDurEl) cachedTimeDurEl.innerText = fmtTime(effectiveDur);
        }
        updateWaveformProgress(nextPos / effectiveDur);
      }
    }

    if (lastAct === 'native_sleep_eot' && window.sleepTimerType === 'eot') {
      if (typeof setSleepTimer === 'function') setSleepTimer('off');
      showToast('Đã tắt nhạc sau khi hết bài');
    }

    if (lastAct === 'native_exo_ended' && NativeAudioBridgeState.hasHybridYouTube && window.repeatMode !== 2 && window.sleepTimerType !== 'eot') {
      if (typeof UnifiedPlaybackController !== 'undefined') {
        UnifiedPlaybackController.playNext({ isAutoEnded: true });
        return;
      }
    }

    if (typeof updateMiniPlayerVisibility === 'function') updateMiniPlayerVisibility();
    if (typeof syncPlaybackUI === 'function') syncPlaybackUI(nextPlaying);
    if (nextPlaying && typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
    if (typeof syncLyricsRealTime === 'function' && !document.hidden) syncLyricsRealTime(false);
    if (typeof scheduleSavePlaybackState === 'function' && (lastAct.includes('transition') || lastAct.includes('paused') || lastAct.includes('seek'))) {
      scheduleSavePlaybackState(300);
    }
  } finally {
    _nativeSnapshotApplyDepth = Math.max(0, _nativeSnapshotApplyDepth - 1);
    window._ymsApplyingNativeSnapshot = _nativeSnapshotApplyDepth > 0;
  }
}
window.applyNativePlaybackSnapshot = applyNativePlaybackSnapshot;

let _reconcileInFlightPromise = null;
let _reconcileQueuedMeta = null;

async function reconcileWithNativePlaybackState(reason = 'reconcile', correlationId = '') {
  if (!shouldUseNativeLocalAudioEngine() || typeof window.YMSNativeBridge.nativeGetPlaybackSnapshot !== 'function') {
    return null;
  }
  if (_reconcileInFlightPromise) {
    _reconcileQueuedMeta = { reason, correlationId };
    if (window.YMSDiag) window.YMSDiag.noteCoalescedTrigger(correlationId, reason);
    return _reconcileInFlightPromise;
  }

  _reconcileInFlightPromise = (async () => {
    let latestSnap = null;
    let activeMeta = { reason, correlationId };
    while (true) {
      _reconcileQueuedMeta = null;
      try {
        const snap = await window.YMSNativeBridge.nativeGetPlaybackSnapshot({
          reason: activeMeta.reason,
          correlationId: activeMeta.correlationId
        });
        latestSnap = snap;
        if (window.YMSDiag && activeMeta.correlationId) {
          window.YMSDiag.log(activeMeta.correlationId, 'step_b_snapshot_received', {
            available: !!(snap && snap.available),
            nativeEngineActive: !!(snap && snap.nativeEngineActive),
            hasTrack: !!(snap && snap.hasTrack),
            source: snap && snap.source ? snap.source : '',
            trackId: snap && snap.trackId ? snap.trackId : '',
            trackGeneration: snap ? Number(snap.trackGeneration || 0) : 0,
            stateVersion: snap ? Number(snap.stateVersion || 0) : 0,
            queueIndex: snap && typeof snap.queueIndex === 'number' ? snap.queueIndex : -1,
            isPlaying: !!(snap && snap.isPlaying)
          });
        }
        if (snap && snap.available) {
          applyNativePlaybackSnapshot(snap, activeMeta.reason, activeMeta.correlationId);
        }
      } catch (e) {}
      if (!_reconcileQueuedMeta) break;
      activeMeta = _reconcileQueuedMeta;
    }
    return latestSnap;
  })();

  try {
    return await _reconcileInFlightPromise;
  } finally {
    _reconcileInFlightPromise = null;
  }
}
window.reconcileWithNativePlaybackState = reconcileWithNativePlaybackState;

function ensureDefaultIdlePlayerVisuals() {
  const hasTrack = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.hasActiveTrack()) ||
    (typeof window.curIndex === 'number' && window.curIndex !== -1) ||
    !!(NativeAudioBridgeState.usingNative && NativeAudioBridgeState.trackKey);
  if (hasTrack) return false;
  if (!_renderedWaveformTrackKey && cachedWaveBars.length === 0) {
    renderWaveformBars(generateWaveHeights('YMS_DEFAULT'), '');
  }
  if (typeof window.defaultSvgCover === 'string' && typeof window.applyActivePlayerCover === 'function') {
    const covState = window._ymsActiveCoverState;
    if (!covState || !covState.src) {
      window.applyActivePlayerCover(window.defaultSvgCover, '', { quality: 0, applyTheme: false });
    }
  }
  if (typeof updateMiniPlayerVisibility === 'function') updateMiniPlayerVisibility();
  return true;
}
window.ensureDefaultIdlePlayerVisuals = ensureDefaultIdlePlayerVisuals;

/* ==========================================================================
   YMSResumeCoordinator — Unified Single-Pipeline Step A -> B -> C -> D Lifecycle
   - Coalesces visibilitychange, pageshow, focus, onAppResumed, onWebViewResume
     into one correlationId-tagged resume cycle
   - Zero duplicate listeners, zero fixed setTimeout race workarounds
   ========================================================================== */
const YMSResumeCoordinator = (() => {
  let _installed = false;
  let _inFlightPromise = null;
  let _activeCorrelationId = '';
  let _queuedHighSignalSource = '';
  let _lastResumeCompletedAt = 0;
  let _sawHiddenSinceLastResume = false;
  const _hooks = {
    onBeforeBackground: [],
    onBeforeReconcile: [],
    onFlushCommands: [],
    onForegroundReconciled: []
  };

  function safeInvokeHookList(list, arg) {
    for (let i = 0; i < list.length; i++) {
      try {
        list[i](arg);
      } catch (_e) {}
    }
  }

  async function runSingleCycle(initialSource) {
    let activeSource = String(initialSource || 'resume');
    let lastSnap = null;
    while (true) {
      _queuedHighSignalSource = '';
      const cid = window.YMSDiag ? window.YMSDiag.beginResumeCycle(activeSource) : '';
      _activeCorrelationId = cid;

      // Step A: Foreground normalization & closing external PiP overlays (no engine recreation / autoplay)
      if (typeof document !== 'undefined' && document.body) {
        document.body.classList.remove('app-hidden');
      }
      _sawHiddenSinceLastResume = false;
      safeInvokeHookList(_hooks.onBeforeReconcile, { source: activeSource, correlationId: cid });

      // Step B -> C -> D: Fetch unified Native snapshot & apply diff-only state
      if (typeof reconcileWithNativePlaybackState === 'function') {
        lastSnap = await reconcileWithNativePlaybackState(activeSource, cid);
      }
      for (let i = 0; i < _hooks.onFlushCommands.length; i++) {
        try {
          await Promise.resolve(_hooks.onFlushCommands[i]({ source: activeSource, correlationId: cid }));
        } catch (_e) {}
      }

      // Restore UI visual loops only after Step B+C state is reconciled
      if (typeof window.syncDynamicBgMotion === 'function') window.syncDynamicBgMotion();
      if (typeof window.shouldRunVisualizer === 'function' && window.shouldRunVisualizer() && typeof window.startVisualizerLoop === 'function') {
        window.startVisualizerLoop();
      }
      if (typeof window.YMSVinylRotation !== 'undefined' && typeof window.YMSVinylRotation.sync === 'function') {
        window.YMSVinylRotation.sync();
      }
      if (typeof window.refreshPeekLyricMarquee === 'function') window.refreshPeekLyricMarquee();
      if (typeof document !== 'undefined' && document.body && document.body.classList.contains('on-player-tab') && typeof window.checkTitleMarquee === 'function') {
        window.checkTitleMarquee();
      }
      if (typeof window.refreshYouTubePlayerLyrics === 'function') window.refreshYouTubePlayerLyrics(true);
      if (typeof window.ensurePlaybackSyncLoop === 'function') window.ensurePlaybackSyncLoop();

      const lyricsTab = typeof document !== 'undefined' ? document.getElementById('tab-lyrics') : null;
      if (lyricsTab && lyricsTab.classList.contains('active') && Array.isArray(window.lrcData) && window.lrcData.length > 0 && typeof window.syncLyricsRealTime === 'function') {
        window.syncLyricsRealTime(true);
      }
      if (typeof window.isAppPlayingNow === 'function' && window.isAppPlayingNow() && typeof window.updateWakeLockForPlayback === 'function') {
        window.updateWakeLockForPlayback(true);
      }
      if (typeof window.updateNetworkBadge === 'function') window.updateNetworkBadge();
      if (typeof window.updateYouTubeOfflineBanner === 'function') window.updateYouTubeOfflineBanner();
      if (typeof window.YouTubeOAuthModule !== 'undefined' && typeof window.YouTubeOAuthModule.onAppResume === 'function') {
        window.YouTubeOAuthModule.onAppResume();
      }

      safeInvokeHookList(_hooks.onForegroundReconciled, {
        source: activeSource,
        correlationId: cid,
        snapshot: lastSnap,
        nativeOwnsPlayback: !!(NativeAudioBridgeState.usingNative)
      });

      const qState = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getQueueState === 'function')
        ? UnifiedPlaybackController.getQueueState()
        : null;
      if (window.YMSDiag) {
        window.YMSDiag.finishResumeCycle(cid, {
          trackIdAfter: NativeAudioBridgeState.usingNative ? NativeAudioBridgeState.trackKey : undefined,
          queueIndex: qState && typeof qState.index === 'number' ? qState.index : -1,
          trackGeneration: NativeAudioBridgeState.trackGeneration
        });
      }
      _activeCorrelationId = '';
      _lastResumeCompletedAt = Date.now();

      if (!_queuedHighSignalSource) break;
      activeSource = _queuedHighSignalSource;
    }
    return lastSnap;
  }

  function handlePause(reason = 'background') {
    _sawHiddenSinceLastResume = true;
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.add('app-hidden');
    }
    if (typeof window.syncDynamicBgMotion === 'function') window.syncDynamicBgMotion();
    if (typeof window.stopVisualizerLoop === 'function') window.stopVisualizerLoop(true);
    if (typeof window.stopPlaybackSyncLoop === 'function') window.stopPlaybackSyncLoop();
    if (typeof window.YMSVinylRotation !== 'undefined' && typeof window.YMSVinylRotation.sync === 'function') {
      window.YMSVinylRotation.sync();
    }
    if (typeof window.savePlaybackStateNow === 'function') {
      try { window.savePlaybackStateNow(); } catch (_e) {}
    }
    safeInvokeHookList(_hooks.onBeforeBackground, { reason });
    if (window.YMSDiag) window.YMSDiag.log('', 'pause_background', { reason });
  }

  function handleResume(source = 'resume') {
    const src = String(source || 'resume');
    const isExplicitNativeOrWebView = src === 'native_onAppResumed' || src === 'webview_resume' || src === 'overlay_permission_changed';
    if (typeof document !== 'undefined' && document.hidden && !isExplicitNativeOrWebView) {
      return Promise.resolve(null);
    }

    if (_inFlightPromise) {
      if (window.YMSDiag) window.YMSDiag.noteCoalescedTrigger(_activeCorrelationId, src);
      if (src !== 'window_focus') {
        _queuedHighSignalSource = src;
      }
      return _inFlightPromise;
    }

    // Coalesce trailing window_focus echo immediately after an active resume cycle
    if (src === 'window_focus' && !_sawHiddenSinceLastResume && _lastResumeCompletedAt > 0 && (Date.now() - _lastResumeCompletedAt) < 350) {
      return Promise.resolve(null);
    }

    _inFlightPromise = runSingleCycle(src).finally(() => {
      _inFlightPromise = null;
    });
    return _inFlightPromise;
  }

  function registerHooks(hookMap) {
    if (!hookMap || typeof hookMap !== 'object') return;
    if (typeof hookMap.onBeforeBackground === 'function' && !_hooks.onBeforeBackground.includes(hookMap.onBeforeBackground)) {
      _hooks.onBeforeBackground.push(hookMap.onBeforeBackground);
    }
    if (typeof hookMap.onBeforeReconcile === 'function' && !_hooks.onBeforeReconcile.includes(hookMap.onBeforeReconcile)) {
      _hooks.onBeforeReconcile.push(hookMap.onBeforeReconcile);
    }
    if (typeof hookMap.onFlushCommands === 'function' && !_hooks.onFlushCommands.includes(hookMap.onFlushCommands)) {
      _hooks.onFlushCommands.push(hookMap.onFlushCommands);
    }
    if (typeof hookMap.onForegroundReconciled === 'function' && !_hooks.onForegroundReconciled.includes(hookMap.onForegroundReconciled)) {
      _hooks.onForegroundReconciled.push(hookMap.onForegroundReconciled);
    }
  }

  function awaitActiveOrReconcile(reason = 'pip_init') {
    if (_inFlightPromise) return _inFlightPromise;
    if (_reconcileInFlightPromise) return _reconcileInFlightPromise;
    if (typeof reconcileWithNativePlaybackState === 'function') {
      return reconcileWithNativePlaybackState(reason);
    }
    return Promise.resolve(null);
  }

  function install() {
    if (_installed) return;
    _installed = true;

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          handlePause('visibilitychange');
        } else {
          handleResume('visibility_visible');
        }
      });
      if (window.YMSDiag) window.YMSDiag.registerListener('coordinator:visibilitychange');
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('pagehide', () => handlePause('pagehide'));
      window.addEventListener('beforeunload', () => {
        if (typeof window.savePlaybackStateNow === 'function') {
          try { window.savePlaybackStateNow(); } catch (_e) {}
        }
      });
      window.addEventListener('pageshow', () => {
        if (typeof document === 'undefined' || !document.hidden) {
          handleResume('pageshow');
        }
      });
      window.addEventListener('focus', () => {
        if (typeof document === 'undefined' || !document.hidden) {
          handleResume('window_focus');
        }
      });
      if (window.YMSDiag) {
        window.YMSDiag.registerListener('coordinator:pagehide');
        window.YMSDiag.registerListener('coordinator:beforeunload');
        window.YMSDiag.registerListener('coordinator:pageshow');
        window.YMSDiag.registerListener('coordinator:focus');
      }
    }

    window.onAppResumed = () => handleResume('native_onAppResumed');
    window.onWebViewResume = () => handleResume('webview_resume');
    window.onWebViewPause = () => handlePause('webview_pause');
    window.onNativeAppBackgrounded = () => handlePause('native_background');
  }

  return {
    install,
    registerHooks,
    handleResume,
    handlePause,
    awaitActiveOrReconcile,
    isInstalled: () => _installed
  };
})();
window.YMSResumeCoordinator = YMSResumeCoordinator;

let _nativeEngineListenersBound = false;
function bindNativeLocalEngineListeners() {
  if (_nativeEngineListenersBound || !shouldUseNativeLocalAudioEngine()) return;
  _nativeEngineListenersBound = true;
  if (typeof window.YMSNativeBridge.onNativePlaybackStateChanged === 'function') {
    window.YMSNativeBridge.onNativePlaybackStateChanged((snap) => {
      applyNativePlaybackSnapshot(snap, (snap && (snap.reason || snap.lastAction)) || 'native_event');
    });
    if (window.YMSDiag) window.YMSDiag.registerListener('native:playbackStateChanged');
  }
  if (typeof window.YMSNativeBridge.onNativePlaybackError === 'function') {
    window.YMSNativeBridge.onNativePlaybackError((err) => {
      if (!err) return;
      const tKey = err.trackId || '';
      const tUri = err.uri || '';
      if ((tKey || tUri) && Array.isArray(allSongs)) {
        const idx = (typeof findLocalSongIndexByIdentity === 'function')
          ? findLocalSongIndexByIdentity(allSongs, { key: tKey, uri: tUri, fileName: tKey, allowMissing: true })
          : allSongs.findIndex(s => s && (s.key === tKey || s.fileName === tKey));
        if (idx >= 0) {
          allSongs[idx].missing = true;
          persistSongMetaBatch([{ ...allSongs[idx], missing: true, order: allSongs[idx].id, _newThumbBlob: null, _preserveExistingLrc: !!allSongs[idx].hasLrc && !allSongs[idx].lrcText }]);
          if (typeof updateMissingFilesBanner === 'function') updateMissingFilesBanner();
        }
      }
      if (typeof showToast === 'function') {
        showToast(Number(err.consecutiveErrors || 0) >= 6 ? 'Không thể phát tệp âm thanh này' : 'Tệp âm thanh bị lỗi — đang chuyển bài tiếp...');
      }
    });
    if (window.YMSDiag) window.YMSDiag.registerListener('native:playbackError');
  }
}

let _audioEngineInitialized = false;
window._ymsAudioEngineInitCount = 0;
function initAudioEngine() {
  if (_audioEngineInitialized) return;
  _audioEngineInitialized = true;
  window._ymsAudioEngineInitCount += 1;
  if (window.YMSDiag) {
    window.YMSDiag.recordEngineInit('audio-engine');
    window.YMSDiag.syncNativeSetting();
  }
  const hasNative = shouldUseNativeLocalAudioEngine();
  if (!hasNative) {
    renderWaveformBars(generateWaveHeights('YMS_DEFAULT'), '');
  }
  build10BandEqUI();
  initWaveformScrubbing();
  bindAudioElementEvents();
  bindNativeLocalEngineListeners();
  reconcileWithNativePlaybackState('startup_reconcile').then((snap) => {
    if (!snap || !snap.available || !snap.nativeEngineActive || !snap.hasTrack) {
      // Wait for IDB/localStorage restore unless already settled; fallback ensures default wave if empty
      if (window.idb && typeof ensureDefaultIdlePlayerVisuals === 'function') {
        ensureDefaultIdlePlayerVisuals();
      }
    }
  }).catch(() => {});
}
window.initAudioEngine = initAudioEngine;
window.lastSecCurr = lastSecCurr;
window.lastSecDur = lastSecDur;
