/* ==========================================================================
   YMS Metadata Parser & Cover Art Hydration Engine
   - Pure-JS binary tag parsers: ID3v2, ID3v1, FLAC, MP4/M4A, WAV, OGG/OPUS
   - Compressed 140x140 thumbnail generation & IntersectionObserver lazy loading
   - Bounded LRU cover cache & native artwork DataURL bridge
   ========================================================================== */
'use strict';

function hashStringFNV1a(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
window.hashStringFNV1a = hashStringFNV1a;

var activeHqCoverBlobUrl = null;
window.activeHqCoverBlobUrl = activeHqCoverBlobUrl;

function touchCoverCacheEntry(fp, entry) {
  if (!fp || !entry) return;
  const maxEntries = window.COVER_THUMB_CACHE_MAX || 160;
  if (coverThumbCache.has(fp)) coverThumbCache.delete(fp);
  coverThumbCache.set(fp, entry);
  if (coverThumbCache.size > maxEntries) {
    const excess = coverThumbCache.size - maxEntries;
    const keys = Array.from(coverThumbCache.keys());
    for (let i = 0; i < excess; i++) {
      const oldFp = keys[i];
      const oldEntry = coverThumbCache.get(oldFp);
      coverThumbCache.delete(oldFp);
      if (oldEntry && oldEntry.url && oldEntry.url.startsWith('blob:') && !isActivePlayerCoverUrl(oldEntry.url)) {
        try { URL.revokeObjectURL(oldEntry.url); } catch (e) {}
        activeCoverUrls.delete(oldEntry.url);
        if (Array.isArray(allSongs)) {
          for (let j = 0; j < allSongs.length; j++) {
            if (allSongs[j] && allSongs[j].coverUrl === oldEntry.url) {
              allSongs[j].coverUrl = defaultSvgCover;
            }
          }
        }
      }
    }
  }
}

function isNativePlayableTrackUri(uri) {
  if (!uri) return false;
  const s = String(uri);
  return s.startsWith('content://') || s.startsWith('file://');
}
window.isNativePlayableTrackUri = isNativePlayableTrackUri;

function getNativeTrackElementKey(songOrMeta) {
  if (!songOrMeta) return '';
  return String(songOrMeta.key || songOrMeta.uri || songOrMeta.fileName || '');
}

const pendingNativeCoverPromises = new Map();
const nativeBoundImgMap = new Map();
const nativeCoverTaskQueue = [];
const queuedNativeKeys = new Set();
let activeNativeCoverWorkers = 0;
const MAX_NATIVE_COVER_WORKERS = 3;

function registerNativeBoundImage(trackKey, imgEl) {
  if (!trackKey || !imgEl) return;
  let set = nativeBoundImgMap.get(trackKey);
  if (!set) {
    set = new Set();
    nativeBoundImgMap.set(trackKey, set);
  }
  set.add(imgEl);
}

function updateNativeBoundImages(trackKey, url, fp = null) {
  if (!trackKey || !url) return;
  const set = nativeBoundImgMap.get(trackKey);
  if (!set) return;
  set.forEach(img => {
    if (!img || !img.isConnected) {
      set.delete(img);
      return;
    }
    if (img.dataset && img.dataset.nativeCoverKey === trackKey) {
      if (fp) img.dataset.coverFp = fp;
      img.src = url;
    }
  });
  if (set.size === 0) nativeBoundImgMap.delete(trackKey);
}

function resolveSongCandidateForBinding(songOrMeta) {
  if (!songOrMeta) return null;
  if (songOrMeta && Array.isArray(songOrMeta._repCandidates) && songOrMeta._repCandidates.length) {
    const ready = songOrMeta._repCandidates.find(s => s && (!isDefaultCover(s.coverUrl) || s.coverFp));
    if (ready) return ready;
    const nextUnchecked = songOrMeta._repCandidates.find(s => s && isNativePlayableTrackUri(s.uri) && !s._nativeCoverChecked);
    if (nextUnchecked) return nextUnchecked;
    return songOrMeta._repCandidates[0];
  }
  return songOrMeta;
}

function applyHydratedCoverUrl(fp, url) {
  if (!fp || !url) return;
  if (Array.isArray(allSongs)) {
    for (let i = 0; i < allSongs.length; i++) {
      const s = allSongs[i];
      if (s && s.coverFp === fp && (!s.coverUrl || isDefaultCover(s.coverUrl) || (s.coverUrl.startsWith('blob:') && !activeCoverUrls.has(s.coverUrl)))) {
        s.coverUrl = url;
        const tk = getNativeTrackElementKey(s);
        if (tk) updateNativeBoundImages(tk, url, fp);
      }
    }
  }
  const waitingImgs = pendingCoverQueue.get(fp);
  if (waitingImgs) {
    pendingCoverQueue.delete(fp);
    waitingImgs.forEach(img => {
      if (img && img.isConnected && img.dataset && img.dataset.coverFp === fp) {
        img.src = url;
      }
    });
  }
}

function flushCoverHydrationBatch() {
  window.coverHydrationTimer = null;
  if (!idb || !pendingCoverQueue.size || !idb.objectStoreNames.contains('cover_thumbs')) return;

  const fps = Array.from(pendingCoverQueue.keys());
  const unresolved = [];
  for (const fp of fps) {
    if (coverThumbCache.has(fp)) {
      const cached = coverThumbCache.get(fp);
      touchCoverCacheEntry(fp, cached);
      if (cached && cached.url) applyHydratedCoverUrl(fp, cached.url);
    } else {
      unresolved.push(fp);
    }
  }
  if (!unresolved.length) return;

  try {
    const tx = idb.transaction('cover_thumbs', 'readonly');
    const store = tx.objectStore('cover_thumbs');
    unresolved.forEach(fp => {
      const req = store.get(fp);
      req.onsuccess = () => {
        const rec = req.result;
        if (rec && rec.blob instanceof Blob) {
          const url = registerCoverBlobUrl(rec.blob);
          touchCoverCacheEntry(fp, { blob: rec.blob, url, saved: true });
          applyHydratedCoverUrl(fp, url);
        } else {
          pendingCoverQueue.delete(fp);
        }
      };
      req.onerror = () => pendingCoverQueue.delete(fp);
    });
  } catch (e) {
    unresolved.forEach(fp => pendingCoverQueue.delete(fp));
  }
}

function scheduleCoverHydration(fp, imgEl = null) {
  if (!fp) return;
  if (coverThumbCache.has(fp)) {
    const cached = coverThumbCache.get(fp);
    touchCoverCacheEntry(fp, cached);
    if (cached && cached.url) {
      if (imgEl) imgEl.src = cached.url;
      applyHydratedCoverUrl(fp, cached.url);
      return;
    }
  }
  let set = pendingCoverQueue.get(fp);
  if (!set) {
    set = new Set();
    pendingCoverQueue.set(fp, set);
  }
  if (imgEl) set.add(imgEl);
  if (!window.coverHydrationTimer) {
    window.coverHydrationTimer = setTimeout(flushCoverHydrationBatch, 24);
  }
}

function decodeBase64ToUint8Array(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  const bstr = atob(clean);
  const u8 = new Uint8Array(bstr.length);
  for (let i = 0; i < bstr.length; i++) u8[i] = bstr.charCodeAt(i);
  return u8;
}

async function fetchNativeCoverForSong(song, maxDim = 256) {
  if (!song || !isNativePlayableTrackUri(song.uri)) return defaultSvgCover;
  if (typeof hasCapacitorLocalMusicBridge !== 'function' || !hasCapacitorLocalMusicBridge()) return defaultSvgCover;
  if (!window.YMSNative || typeof window.YMSNative.getTrackCover !== 'function') return defaultSvgCover;

  const trackKey = getNativeTrackElementKey(song);
  if (trackKey && pendingNativeCoverPromises.has(trackKey)) {
    return pendingNativeCoverPromises.get(trackKey);
  }

  const taskPromise = (async () => {
    try {
      song._nativeCoverChecked = true;
      const res = await window.YMSNative.getTrackCover({
        uri: song.uri,
        coverUri: song.coverUri || null,
        albumId: (typeof song.albumId === 'number' && song.albumId > 0) ? song.albumId : -1,
        sourceType: song.sourceType || '',
        maxDim: maxDim
      });
      const dataUrl = res && res.success && res.dataUrl ? String(res.dataUrl) : '';
      if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        return defaultSvgCover;
      }

      const coverHash = res.coverHash ? String(res.coverHash) : '';
      const coverSource = res.coverSource ? String(res.coverSource) : '';
      const genFp = coverHash ? `native_${coverHash}` : `native_${hashStringFNV1a(song.uri)}`;
      if (coverSource) song.coverSource = coverSource;

      storeNativeCoverDataUrl(genFp, dataUrl);
      const songCacheKey = getNativeCoverCacheKey(song);
      if (songCacheKey && songCacheKey !== genFp) storeNativeCoverDataUrl(songCacheKey, dataUrl);

      if (coverThumbCache.has(genFp)) {
        const existingCached = coverThumbCache.get(genFp);
        touchCoverCacheEntry(genFp, existingCached);
        if (existingCached && existingCached.url) {
          song.coverFp = genFp;
          song.coverUrl = existingCached.url;
          if (trackKey) updateNativeBoundImages(trackKey, existingCached.url, genFp);
          applyHydratedCoverUrl(genFp, existingCached.url);
          if (typeof persistSongMetaBatch === 'function') {
            persistSongMetaBatch([{ ...song, order: song.id, _newThumbBlob: null, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);
          }
          return existingCached.url;
        }
      }

      const comma = dataUrl.indexOf(',');
      if (comma <= 0) return defaultSvgCover;
      let rawBlob = null;
      try {
        rawBlob = await fetch(dataUrl).then(r => r.blob());
      } catch (convErr) {
        const headerMime = dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/jpeg';
        const u8 = decodeBase64ToUint8Array(dataUrl.slice(comma + 1));
        rawBlob = new Blob([u8], { type: headerMime });
      }
      // Native YmsArtworkExtractor already scales and JPEG-compresses to <= maxDim
      const thumbBlob = (maxDim <= 280) ? rawBlob : ((await createCompressedThumbnail(rawBlob)) || rawBlob);
      const blobUrl = registerCoverBlobUrl(thumbBlob);

      song.coverFp = genFp;
      song.coverUrl = blobUrl;
      touchCoverCacheEntry(genFp, { blob: thumbBlob, url: blobUrl, saved: true });
      if (trackKey) updateNativeBoundImages(trackKey, blobUrl, genFp);
      applyHydratedCoverUrl(genFp, blobUrl);

      if (typeof persistSongMetaBatch === 'function') {
        persistSongMetaBatch([{ ...song, order: song.id, _newThumbBlob: thumbBlob, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);
      }
      return blobUrl;
    } catch (e) {
      return defaultSvgCover;
    } finally {
      if (trackKey) pendingNativeCoverPromises.delete(trackKey);
    }
  })();

  if (trackKey) pendingNativeCoverPromises.set(trackKey, taskPromise);
  return taskPromise;
}

function pumpNativeCoverQueue() {
  const maxWorkers = (typeof window !== 'undefined' && window.YMSPerf && typeof window.YMSPerf.getProfile === 'function')
    ? (window.YMSPerf.getProfile().maxCoverWorkers || MAX_NATIVE_COVER_WORKERS)
    : MAX_NATIVE_COVER_WORKERS;
  while (activeNativeCoverWorkers < maxWorkers && nativeCoverTaskQueue.length > 0) {
    const job = nativeCoverTaskQueue.shift();
    if (!job || !job.song) continue;
    queuedNativeKeys.delete(job.trackKey);
    activeNativeCoverWorkers++;
    fetchNativeCoverForSong(job.song, job.maxDim || 256)
      .then((url) => {
        if (typeof job.onDone === 'function') job.onDone(url);
      })
      .finally(() => {
        activeNativeCoverWorkers--;
        pumpNativeCoverQueue();
      });
  }
}

function scheduleNativeCoverHydration(song, imgEl = null, priority = false) {
  if (!song || !isNativePlayableTrackUri(song.uri)) return;
  const trackKey = getNativeTrackElementKey(song);
  if (imgEl && trackKey) {
    imgEl.dataset.nativeCoverKey = trackKey;
    registerNativeBoundImage(trackKey, imgEl);
  }
  if (song.coverFp) {
    scheduleCoverHydration(song.coverFp, imgEl);
    return;
  }
  if (song._nativeCoverChecked) return;
  if (trackKey && queuedNativeKeys.has(trackKey)) return;

  if (trackKey) queuedNativeKeys.add(trackKey);
  const job = {
    song,
    trackKey,
    maxDim: priority ? 512 : 256,
    onDone: (url) => {
      if ((!url || isDefaultCover(url)) && imgEl && imgEl._groupOwner && Array.isArray(imgEl._groupOwner._repCandidates)) {
        const nextCand = imgEl._groupOwner._repCandidates.find(c => c && isNativePlayableTrackUri(c.uri) && !c._nativeCoverChecked);
        if (nextCand) {
          const nextAttempt = Number(imgEl._repAttemptCount || 0) + 1;
          if (nextAttempt < 3) {
            imgEl._repAttemptCount = nextAttempt;
            scheduleNativeCoverHydration(nextCand, imgEl, false);
          }
        }
      }
      if (url && !isDefaultCover(url) && typeof imgEl?._onHydratedCallback === 'function') {
        try { imgEl._onHydratedCallback(url, song); } catch (e) {}
      }
    }
  };
  if (priority) nativeCoverTaskQueue.unshift(job);
  else nativeCoverTaskQueue.push(job);
  pumpNativeCoverQueue();
}
window.scheduleNativeCoverHydration = scheduleNativeCoverHydration;

function getCoverIntersectionObserver() {
  if (window.coverObserver || typeof IntersectionObserver === 'undefined') return window.coverObserver;
  window.coverObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const el = entry.target;
      window.coverObserver.unobserve(el);
      if (typeof el._onVisibleCoverCallback === 'function') {
        try { el._onVisibleCoverCallback(el); } catch (e) {}
        return;
      }
      const fp = el.dataset ? el.dataset.coverFp : '';
      if (fp) {
        scheduleCoverHydration(fp, el);
        return;
      }
      const nKey = el.dataset ? el.dataset.nativeCoverKey : '';
      if (nKey && el._nativeSongRef) {
        scheduleNativeCoverHydration(el._nativeSongRef, el, false);
      }
    });
  }, { rootMargin: '200px 0px' });
  return window.coverObserver;
}
window.getCoverIntersectionObserver = getCoverIntersectionObserver;

function bindSongCoverImg(imgEl, songOrMeta) {
  if (!imgEl) return;
  const resolved = resolveSongCandidateForBinding(songOrMeta);
  if (songOrMeta && Array.isArray(songOrMeta._repCandidates)) {
    imgEl._groupOwner = songOrMeta;
    imgEl._repAttemptCount = 0;
  } else {
    imgEl._groupOwner = null;
  }
  const targetObj = resolved || songOrMeta;
  const fp = targetObj && targetObj.coverFp ? targetObj.coverFp : null;
  const rawUrl = targetObj && targetObj.coverUrl ? targetObj.coverUrl : defaultSvgCover;
  const isDeadBlob = String(rawUrl).startsWith('blob:') && !activeCoverUrls.has(rawUrl);
  const initialUrl = isDeadBlob ? defaultSvgCover : rawUrl;
  const cachedEntry = fp && coverThumbCache.has(fp) ? coverThumbCache.get(fp) : null;
  if (cachedEntry) {
    touchCoverCacheEntry(fp, cachedEntry);
    if (cachedEntry.url && targetObj && typeof targetObj === 'object' && 'coverUrl' in targetObj) {
      targetObj.coverUrl = cachedEntry.url;
    }
  }
  const resolvedUrl = (cachedEntry && cachedEntry.url) ? cachedEntry.url : initialUrl;
  if (imgEl.getAttribute('src') !== resolvedUrl) {
    imgEl.src = resolvedUrl;
  }

  if (fp) {
    if (cachedEntry && cachedEntry.url) {
      return;
    }
    if (isDefaultCover(initialUrl)) {
      imgEl.dataset.coverFp = fp;
      const obs = getCoverIntersectionObserver();
      if (obs) obs.observe(imgEl);
      else scheduleCoverHydration(fp, imgEl);
    }
    return;
  }

  if (
    targetObj &&
    isDefaultCover(initialUrl) &&
    isNativePlayableTrackUri(targetObj.uri) &&
    !targetObj._nativeCoverChecked &&
    typeof hasCapacitorLocalMusicBridge === 'function' &&
    hasCapacitorLocalMusicBridge()
  ) {
    const trackKey = getNativeTrackElementKey(targetObj);
    if (trackKey) {
      imgEl.dataset.nativeCoverKey = trackKey;
      imgEl._nativeSongRef = targetObj;
      registerNativeBoundImage(trackKey, imgEl);
      const obs = getCoverIntersectionObserver();
      if (obs) obs.observe(imgEl);
      else scheduleNativeCoverHydration(targetObj, imgEl, false);
    }
  }
}

function ensureSongCoverLoaded(song, options = {}) {
  return new Promise((resolve) => {
    if (!song) return resolve(defaultSvgCover);
    const cur = song.coverUrl;
    if (cur && !isDefaultCover(cur) && (!String(cur).startsWith('blob:') || activeCoverUrls.has(cur))) {
      return resolve(cur);
    }
    const fp = song.coverFp;
    if (!fp) {
      if (
        isNativePlayableTrackUri(song.uri) &&
        typeof hasCapacitorLocalMusicBridge === 'function' &&
        hasCapacitorLocalMusicBridge() &&
        (!song._nativeCoverChecked || options.forceRefresh)
      ) {
        fetchNativeCoverForSong(song, options.maxDim || 512).then(resolve).catch(() => resolve(defaultSvgCover));
        return;
      }
      return resolve(cur && !String(cur).startsWith('blob:') ? cur : defaultSvgCover);
    }
    if (coverThumbCache.has(fp)) {
      const cached = coverThumbCache.get(fp);
      touchCoverCacheEntry(fp, cached);
      if (cached && cached.url) {
        song.coverUrl = cached.url;
        return resolve(cached.url);
      }
    }
    if (!idb || !idb.objectStoreNames.contains('cover_thumbs')) return resolve(defaultSvgCover);
    try {
      const tx = idb.transaction('cover_thumbs', 'readonly');
      const req = tx.objectStore('cover_thumbs').get(fp);
      req.onsuccess = () => {
        const rec = req.result;
        if (rec && rec.blob instanceof Blob) {
          const url = registerCoverBlobUrl(rec.blob);
          touchCoverCacheEntry(fp, { blob: rec.blob, url, saved: true });
          song.coverUrl = url;
          resolve(url);
        } else {
          if (isNativePlayableTrackUri(song.uri) && typeof hasCapacitorLocalMusicBridge === 'function' && hasCapacitorLocalMusicBridge()) {
            song.coverFp = null;
            song._nativeCoverChecked = false;
            fetchNativeCoverForSong(song, options.maxDim || 512).then(resolve).catch(() => resolve(defaultSvgCover));
          } else {
            resolve(defaultSvgCover);
          }
        }
      };
      req.onerror = () => resolve(defaultSvgCover);
    } catch (e) {
      resolve(defaultSvgCover);
    }
  });
}

const activeNativeCoverDataUrlCache = new Map();
const activeNativeHqCoverDataUrlCache = new Map();
const pendingNativeCoverDataUrlReads = new Map();
const pendingNativeHqCoverPromises = new Map();

function getNativeCoverCacheKey(song) {
  if (!song) return '';
  return String(song.coverFp || song.key || song.fileName || '');
}

function getNativeHqCoverKeysForSong(song, extraKey = '') {
  const keys = [];
  if (extraKey) keys.push(String(extraKey));
  if (song) {
    if (song.coverFp) keys.push(String(song.coverFp));
    if (song.key) keys.push(`track:${song.key}`);
    if (song.uri) keys.push(`uri:${song.uri}`);
    if (song.fileName && !song.key && !song.uri) keys.push(`file:${song.fileName}`);
  }
  return Array.from(new Set(keys.filter(Boolean)));
}

function storeNativeCoverDataUrl(cacheKey, dataUrl) {
  if (!cacheKey || !dataUrl || !String(dataUrl).startsWith('data:image/') || String(dataUrl).startsWith('data:image/svg')) return;
  if (activeNativeCoverDataUrlCache.has(cacheKey)) activeNativeCoverDataUrlCache.delete(cacheKey);
  activeNativeCoverDataUrlCache.set(cacheKey, dataUrl);
  while (activeNativeCoverDataUrlCache.size > 4) {
    const oldestKey = activeNativeCoverDataUrlCache.keys().next().value;
    activeNativeCoverDataUrlCache.delete(oldestKey);
  }
}

function storeNativeHqCoverDataUrl(keys, dataUrl) {
  if (!dataUrl || !String(dataUrl).startsWith('data:image/') || String(dataUrl).startsWith('data:image/svg')) return;
  const list = Array.isArray(keys) ? keys : [keys];
  for (let i = 0; i < list.length; i++) {
    const k = list[i];
    if (!k) continue;
    if (activeNativeHqCoverDataUrlCache.has(k)) activeNativeHqCoverDataUrlCache.delete(k);
    activeNativeHqCoverDataUrlCache.set(k, dataUrl);
  }
  while (activeNativeHqCoverDataUrlCache.size > 10) {
    const oldestKey = activeNativeHqCoverDataUrlCache.keys().next().value;
    activeNativeHqCoverDataUrlCache.delete(oldestKey);
  }
}

function clearNativeHqCoverCacheForSong(song) {
  if (!song) return;
  const keys = getNativeHqCoverKeysForSong(song);
  keys.forEach((k) => {
    activeNativeHqCoverDataUrlCache.delete(k);
    activeNativeCoverDataUrlCache.delete(k);
  });
  const ck = getNativeCoverCacheKey(song);
  if (ck) {
    activeNativeHqCoverDataUrlCache.delete(ck);
    activeNativeCoverDataUrlCache.delete(ck);
  }
}
window.clearNativeHqCoverCacheForSong = clearNativeHqCoverCacheForSong;

function blobToDataUrlSafe(blob) {
  return new Promise((resolve) => {
    if (!(blob instanceof Blob)) return resolve('');
    try {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = typeof reader.result === 'string' ? reader.result : '';
        resolve(res.startsWith('data:image/') && !res.startsWith('data:image/svg') ? res : '');
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    } catch (e) {
      resolve('');
    }
  });
}

function ensureNativeArtworkDataUrlForSong(song) {
  if (!song) return Promise.resolve('');
  const direct = (song.coverUrl && !String(song.coverUrl).startsWith('blob:') && !isDefaultCover(song.coverUrl))
    ? String(song.coverUrl)
    : '';
  if (direct) return Promise.resolve(direct);

  const hqKeys = getNativeHqCoverKeysForSong(song);
  for (let i = 0; i < hqKeys.length; i++) {
    if (activeNativeHqCoverDataUrlCache.has(hqKeys[i])) {
      return Promise.resolve(activeNativeHqCoverDataUrlCache.get(hqKeys[i]));
    }
  }

  const cacheKey = getNativeCoverCacheKey(song);
  if (!cacheKey) return Promise.resolve('');
  if (activeNativeCoverDataUrlCache.has(cacheKey)) {
    return Promise.resolve(activeNativeCoverDataUrlCache.get(cacheKey));
  }
  if (pendingNativeCoverDataUrlReads.has(cacheKey)) {
    return pendingNativeCoverDataUrlReads.get(cacheKey);
  }

  const task = (async () => {
    try {
      const fp = song.coverFp || '';
      if (fp && !coverThumbCache.has(fp)) {
        await ensureSongCoverLoaded(song);
      }
      let blob = fp && coverThumbCache.has(fp) ? coverThumbCache.get(fp)?.blob : null;
      if (!(blob instanceof Blob) && song.coverUrl && String(song.coverUrl).startsWith('blob:') && activeCoverUrls.has(song.coverUrl)) {
        try {
          const resp = await fetch(song.coverUrl);
          if (resp && resp.ok) blob = await resp.blob();
        } catch (e) {}
      }
      const dataUrl = await blobToDataUrlSafe(blob);
      if (dataUrl) {
        if (!activeNativeHqCoverDataUrlCache.has(cacheKey)) {
          storeNativeCoverDataUrl(cacheKey, dataUrl);
        }
        if (Array.isArray(allSongs) && curIndex >= 0 && allSongs[curIndex] === song) {
          if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
          if (typeof window.YMSFloatingPiP !== 'undefined') {
            if (typeof window.YMSFloatingPiP.syncAllPlaybackSurfaces === 'function') {
              window.YMSFloatingPiP.syncAllPlaybackSurfaces(true, { startIfNeeded: isAppPlayingNow(), reason: 'native_artwork_ready' });
            }
            if (typeof window.YMSFloatingPiP.update === 'function') {
              window.YMSFloatingPiP.update();
            }
          }
        }
      }
      return dataUrl;
    } finally {
      pendingNativeCoverDataUrlReads.delete(cacheKey);
    }
  })();

  pendingNativeCoverDataUrlReads.set(cacheKey, task);
  return task;
}

async function ensureNativeHqCoverDataUrlForSong(song, options = {}) {
  if (!song || !isNativePlayableTrackUri(song.uri)) return '';
  if (typeof hasCapacitorLocalMusicBridge !== 'function' || !hasCapacitorLocalMusicBridge()) return '';
  if (!window.YMSNative || typeof window.YMSNative.getTrackCover !== 'function') return '';
  const opts = (typeof options === 'object' && options) ? options : {};
  const forceRefresh = !!opts.forceRefresh;
  const reqMaxDim = Math.max(512, Math.min(1440, Number(opts.maxDim || 1024)));

  if (!forceRefresh) {
    const hqKeys = getNativeHqCoverKeysForSong(song);
    for (let i = 0; i < hqKeys.length; i++) {
      if (activeNativeHqCoverDataUrlCache.has(hqKeys[i])) {
        return activeNativeHqCoverDataUrlCache.get(hqKeys[i]);
      }
    }
  }

  const dedupeKey = getNativeTrackElementKey(song) || getNativeCoverCacheKey(song);
  if (!forceRefresh && dedupeKey && pendingNativeHqCoverPromises.has(dedupeKey)) {
    return pendingNativeHqCoverPromises.get(dedupeKey);
  }

  const task = (async () => {
    try {
      const res = await window.YMSNative.getTrackCover({
        uri: song.uri,
        coverUri: song.coverUri || null,
        albumId: (typeof song.albumId === 'number' && song.albumId > 0) ? song.albumId : -1,
        sourceType: song.sourceType || '',
        maxDim: reqMaxDim
      });
      const dataUrl = res && res.success && res.dataUrl ? String(res.dataUrl) : '';
      if (!dataUrl || !dataUrl.startsWith('data:image/')) return '';
      const nextFp = res.coverHash ? `native_${res.coverHash}` : '';
      if (res.coverSource) song.coverSource = String(res.coverSource);
      if (nextFp && !song.coverFp) song.coverFp = nextFp;
      const storeKeys = getNativeHqCoverKeysForSong(song, nextFp);
      storeNativeHqCoverDataUrl(storeKeys, dataUrl);
      const thumbCacheKey = getNativeCoverCacheKey(song);
      if (thumbCacheKey) storeNativeCoverDataUrl(thumbCacheKey, dataUrl);
      if (nextFp) storeNativeCoverDataUrl(nextFp, dataUrl);
      return dataUrl;
    } catch (e) {
      return '';
    } finally {
      if (dedupeKey && pendingNativeHqCoverPromises.get(dedupeKey) === task) {
        pendingNativeHqCoverPromises.delete(dedupeKey);
      }
    }
  })();

  if (dedupeKey) pendingNativeHqCoverPromises.set(dedupeKey, task);
  return task;
}
window.ensureNativeHqCoverDataUrlForSong = ensureNativeHqCoverDataUrlForSong;

function getCachedNativeArtworkForSong(song) {
  if (!song) return '';
  if (song.coverUrl && !String(song.coverUrl).startsWith('blob:') && !isDefaultCover(song.coverUrl)) {
    return String(song.coverUrl);
  }
  const hqKeys = getNativeHqCoverKeysForSong(song);
  for (let i = 0; i < hqKeys.length; i++) {
    if (activeNativeHqCoverDataUrlCache.has(hqKeys[i])) {
      return activeNativeHqCoverDataUrlCache.get(hqKeys[i]);
    }
  }
  const cacheKey = getNativeCoverCacheKey(song);
  if (cacheKey && activeNativeCoverDataUrlCache.has(cacheKey)) {
    return activeNativeCoverDataUrlCache.get(cacheKey);
  }
  if (cacheKey && (song.coverFp || (song.coverUrl && String(song.coverUrl).startsWith('blob:')))) {
    ensureNativeArtworkDataUrlForSong(song);
  }
  return '';
}

const YMS_META_SCANNER_VERSION = 2;

function sanitizeMetadataField(raw, kind = 'text') {
  if (raw === null || raw === undefined) return null;
  let s = String(raw);
  if (!s) return null;
  // Replace internal NUL separators (common in ID3v2.4 multi-value frames) with ", "
  s = s.replace(/\0+/g, '\0').replace(/^\0+|\0+$/g, '');
  if (!s) return null;
  if (s.indexOf('\0') !== -1) {
    const seen = new Set();
    const parts = [];
    s.split('\0').forEach((seg) => {
      const cleanedSeg = seg.replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
      const lowerSeg = cleanedSeg.toLowerCase();
      if (cleanedSeg && !seen.has(lowerSeg)) {
        seen.add(lowerSeg);
        parts.push(cleanedSeg);
      }
    });
    s = parts.join(', ');
  } else {
    s = s.replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  }
  s = s.replace(/^,+|,+$/g, '').trim();
  if (!s) return null;

  const lower = s.toLowerCase();
  if (lower === '<unknown>' || lower === '[unknown]' || lower === '(unknown)' ||
      lower === 'null' || lower === 'undefined' || lower === 'n/a' || lower === 'none') {
    return null;
  }
  if (kind === 'artist') {
    if (lower === 'unknown' || lower === 'unknown artist' || lower === 'nghệ sĩ chưa biết' ||
        lower === 'nghe si chua biet' || lower === 'artist' || lower === 'ca sĩ' ||
        lower === 'ca si' || lower === 'nghệ sĩ' || lower === 'nghe si' || lower === 'various') {
      return null;
    }
  } else if (kind === 'album') {
    if (lower === 'unknown' || lower === 'unknown album' || lower === 'album chưa biết' ||
        lower === 'album chua biet' || lower === 'album') {
      return null;
    }
  } else if (kind === 'genre') {
    if (lower === 'unknown' || lower === 'chưa phân loại' || lower === 'chua phan loai') {
      return null;
    }
  } else if (kind === 'title') {
    if (lower === 'unknown title') return null;
  }
  return s;
}

function normalizeMetaCompareKey(str) {
  if (!str) return '';
  return String(str)
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_MUSIC_FOLDERS = new Set([
  'music', 'nhac', 'nhac tre', 'nhac vang', 'nhac viet', 'nhac hay', 'my music',
  'download', 'downloads', 'tai xuong', 'mp3', 'flac', 'wav', 'audio', 'songs',
  'tracks', 'mediastore', 'thu muc saf', 'tep saf', 'thu muc nhac', 'nhac tren may',
  'zingmp3', 'zing mp3', 'nhaccuatui', 'nct', 'storage', 'emulated', '0', 'sdcard',
  'internal storage', 'favorites', 'playlist', 'playlists', 'unknown', 'album',
  'albums', 'artists', 'cd', 'cd1', 'cd2', 'disc 1', 'disc 2', 'root'
]);

function isGenericMusicFolderName(name) {
  const norm = normalizeMetaCompareKey(name);
  if (!norm || norm.length < 2) return true;
  return GENERIC_MUSIC_FOLDERS.has(norm);
}

function isVersionOrQualifierSegment(seg) {
  const norm = normalizeMetaCompareKey(seg);
  if (!norm) return true;
  if (/^\d{4}$/.test(norm)) return true;
  if (/^(?:feat|ft|featuring|prod|remix by|cover by|live at|live from|ost|nhac phim)\b/.test(norm)) {
    return true;
  }
  const tokens = norm.split(' ');
  if (tokens.length > 6) return false;
  const qualifierPattern = /^(?:(?:official|original|acoustic|piano|guitar|violin|cello|sax|saxophone|lofi|lo fi|chill|slowed|reverb|speed up|sped up|nightcore|remix|mix|mashup|cover|instrumental|beat|karaoke|off vocal|live|unplugged|demo|intro|outro|interlude|skit|ost|soundtrack|radio edit|extended|club mix|dub|remaster|remastered|ver|version|edit|mv|music video|audio|lyric|lyrics|lyric video|teaser|trailer|full|hd|hq|lossless|flac|320kbps|128kbps|hi res|explicit|clean|bonus track|tap \d+|part \d+|pt \d+|vol \d+)(?:\s+(?:version|ver|mix|edit|video|audio|cover|remix|live|reverb|slowed|acoustic|instrumental|\d+))*)$/;
  return qualifierPattern.test(norm);
}

function hasExplicitArtistCollabCue(seg) {
  if (!seg) return false;
  const raw = String(seg).trim();
  if (/\b(?:feat\.?|ft\.?|featuring)\b/i.test(raw)) return true;
  if (/\s+(?:x|vs\.?|&)\s+/i.test(raw) && raw.split(/\s+/).length <= 8) return true;
  if (/[^,\s],\s*[^,\s]/.test(raw)) {
    const commaParts = raw.split(',').map(p => p.trim()).filter(Boolean);
    if (commaParts.length >= 2 && commaParts.every(p => p.split(/\s+/).length <= 4 && p.length <= 32)) {
      return true;
    }
  }
  return false;
}

function stripFilenameToBase(fileName) {
  const rawStem = String(fileName || 'Unknown')
    .replace(/\.(mp3|flac|wav|m4a|mp4|aac|ogg|opus|webm|wma|alac|aiff|aif|ape|dsf|dff|mka)$/i, '')
    .trim();

  let base = rawStem
    .replace(/\[(320kbps|128kbps|flac|lossless|hi-res|official(\s*(mv|video|audio))?|mv|audio|lyric|lyrics)\]/gi, '')
    .replace(/\((official\s*(mv|music\s*video|video|audio|lyric\s*video)?|audio\s*only|lyric\s*video|m\/v|hd|hq)\)/gi, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let trackNo = 0;
  let m = base.match(/^(\d{1,3})\s*[\.\)]\s+(.+)$/);
  if (!m) m = base.match(/^(\d{1,2})\s+[-–—]\s+(.+)$/);
  if (!m) m = base.match(/^(0\d)\s+(.+)$/);
  if (m) {
    const parsedNo = parseInt(m[1], 10) || 0;
    const rest = (m[2] || '').trim();
    if (parsedNo > 0 && rest) {
      trackNo = parsedNo;
      base = rest;
    }
  }

  return { rawStem: rawStem || 'Unknown', base: base || rawStem || 'Unknown', trackNo };
}

function parseSmartFilename(fileName, options = {}) {
  const stripped = stripFilenameToBase(fileName);
  const base = stripped.base;
  const rawStem = stripped.rawStem;
  const trackNo = stripped.trackNo;

  const rawParts = base.split(/\s+[-–—]\s+/).map(p => p.trim()).filter(Boolean);
  if (rawParts.length < 2) {
    return {
      artist: null,
      title: base,
      trackNo,
      rawStem,
      base,
      artistConfidence: 'none'
    };
  }

  const workingParts = rawParts.slice();
  let titleSuffix = '';
  if (workingParts.length >= 2 && isVersionOrQualifierSegment(workingParts[workingParts.length - 1])) {
    if (workingParts.length === 2) {
      return {
        artist: null,
        title: base,
        trackNo,
        rawStem,
        base,
        artistConfidence: 'none'
      };
    }
    const popped = workingParts.pop();
    titleSuffix = ' - ' + popped;
  }

  const left = workingParts[0];
  const right = workingParts.slice(1).join(' - ').trim();
  const normLeft = normalizeMetaCompareKey(left);
  const normRight = normalizeMetaCompareKey(right);
  const cleanTitleWithSuffix = (core) => (core + titleSuffix).trim() || base;

  // 1. Embedded real title hint takes precedence when artist tag is missing
  if (options.embeddedTitle && !options.embeddedTitleIsFilenameFallback) {
    const normEmb = normalizeMetaCompareKey(options.embeddedTitle);
    if (normEmb && normLeft && normRight) {
      if (normEmb === normLeft && normEmb !== normRight && !isVersionOrQualifierSegment(right)) {
        return {
          artist: sanitizeMetadataField(right, 'artist'),
          title: cleanTitleWithSuffix(left),
          trackNo,
          rawStem,
          base,
          artistConfidence: 'tag_inferred'
        };
      }
      if (normEmb === normRight && normEmb !== normLeft && !isVersionOrQualifierSegment(left)) {
        return {
          artist: sanitizeMetadataField(left, 'artist'),
          title: cleanTitleWithSuffix(right),
          trackNo,
          rawStem,
          base,
          artistConfidence: 'tag_inferred'
        };
      }
    }
    return {
      artist: null,
      title: base,
      trackNo,
      rawStem,
      base,
      artistConfidence: 'none'
    };
  }

  // 2. Known artist lookup from library tags
  const knownArtists = options.knownArtists || (options.batchHints && options.batchHints.knownArtists) || null;
  if (knownArtists && typeof knownArtists.has === 'function') {
    const leftKnown = !!normLeft && knownArtists.has(normLeft);
    const rightKnown = !!normRight && knownArtists.has(normRight);
    if (rightKnown && !leftKnown && !isVersionOrQualifierSegment(right)) {
      return {
        artist: sanitizeMetadataField(right, 'artist'),
        title: cleanTitleWithSuffix(left),
        trackNo,
        rawStem,
        base,
        artistConfidence: 'known_artist'
      };
    }
    if (leftKnown && !rightKnown && !isVersionOrQualifierSegment(left)) {
      return {
        artist: sanitizeMetadataField(left, 'artist'),
        title: cleanTitleWithSuffix(right),
        trackNo,
        rawStem,
        base,
        artistConfidence: 'known_artist'
      };
    }
  }

  // 3. Non-generic folder name match
  if (options.folderName && !isGenericMusicFolderName(options.folderName)) {
    const normFolder = normalizeMetaCompareKey(options.folderName);
    if (normFolder) {
      const folderMatchesRight = normRight === normFolder;
      const folderMatchesLeft = normLeft === normFolder;
      if (folderMatchesRight && !folderMatchesLeft) {
        return {
          artist: sanitizeMetadataField(right, 'artist'),
          title: cleanTitleWithSuffix(left),
          trackNo,
          rawStem,
          base,
          artistConfidence: 'folder_match'
        };
      }
      if (folderMatchesLeft && !folderMatchesRight) {
        return {
          artist: sanitizeMetadataField(left, 'artist'),
          title: cleanTitleWithSuffix(right),
          trackNo,
          rawStem,
          base,
          artistConfidence: 'folder_match'
        };
      }
    }
  }

  // 4. Sibling frequency consensus within the folder or scan batch
  const batchHints = options.batchHints || null;
  if (batchHints) {
    const folderKey = String(options.folderPath || options.folderName || '').toLowerCase();
    const scopedFreq = (batchHints.byFolder && batchHints.byFolder.get(folderKey)) || batchHints;
    const lFreq = (scopedFreq.leftFreq && normLeft) ? (scopedFreq.leftFreq.get(normLeft) || 0) : 0;
    const rFreq = (scopedFreq.rightFreq && normRight) ? (scopedFreq.rightFreq.get(normRight) || 0) : 0;
    const lGlobal = (batchHints.leftFreq && normLeft) ? (batchHints.leftFreq.get(normLeft) || 0) : lFreq;
    const rGlobal = (batchHints.rightFreq && normRight) ? (batchHints.rightFreq.get(normRight) || 0) : rFreq;
    const lScore = Math.max(lFreq, lGlobal >= 3 ? lGlobal : 0);
    const rScore = Math.max(rFreq, rGlobal >= 3 ? rGlobal : 0);

    if (rScore >= 2 && lScore <= 1 && !isVersionOrQualifierSegment(right)) {
      return {
        artist: sanitizeMetadataField(right, 'artist'),
        title: cleanTitleWithSuffix(left),
        trackNo,
        rawStem,
        base,
        artistConfidence: 'sibling_consensus'
      };
    }
    if (lScore >= 2 && rScore <= 1 && !isVersionOrQualifierSegment(left)) {
      return {
        artist: sanitizeMetadataField(left, 'artist'),
        title: cleanTitleWithSuffix(right),
        trackNo,
        rawStem,
        base,
        artistConfidence: 'sibling_consensus'
      };
    }
  }

  // 5. Explicit artist collaboration / multi-artist structure
  if (/^(?:feat\.?|ft\.?|featuring)\b/i.test(right)) {
    return {
      artist: null,
      title: base,
      trackNo,
      rawStem,
      base,
      artistConfidence: 'none'
    };
  }
  const leftCollab = hasExplicitArtistCollabCue(left);
  const rightCollab = hasExplicitArtistCollabCue(right);
  if (rightCollab && !leftCollab && !isVersionOrQualifierSegment(right)) {
    return {
      artist: sanitizeMetadataField(right, 'artist'),
      title: cleanTitleWithSuffix(left),
      trackNo,
      rawStem,
      base,
      artistConfidence: 'collab_cue'
    };
  }
  if (leftCollab && !rightCollab && !isVersionOrQualifierSegment(left)) {
    return {
      artist: sanitizeMetadataField(left, 'artist'),
      title: cleanTitleWithSuffix(right),
      trackNo,
      rawStem,
      base,
      artistConfidence: 'collab_cue'
    };
  }

  // 6. Ambiguous "A - B" with no reliable context: avoid turning track titles into fake artists
  return {
    artist: null,
    title: base,
    trackNo,
    rawStem,
    base,
    artistConfidence: 'ambiguous',
    isAmbiguousSplit: true,
    leftPart: left,
    rightPart: right,
    titleSuffix
  };
}

function buildFilenameBatchHints(items, existingKnownArtists = null) {
  const leftFreq = new Map();
  const rightFreq = new Map();
  const byFolder = new Map();
  const knownArtists = new Set();

  if (existingKnownArtists && typeof existingKnownArtists.forEach === 'function') {
    existingKnownArtists.forEach((a) => {
      const k = normalizeMetaCompareKey(a);
      if (k) knownArtists.add(k);
    });
  }

  if (Array.isArray(items)) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it) continue;
      if (it.artist && (it.artistSource === 'tag' || it.artistSource === 'custom')) {
        const ak = normalizeMetaCompareKey(it.artist);
        if (ak) knownArtists.add(ak);
      }
      const fn = it.fileName || it.name || '';
      if (!fn) continue;
      const stripped = stripFilenameToBase(fn);
      const parts = stripped.base.split(/\s+[-–—]\s+/).map(p => p.trim()).filter(Boolean);
      if (parts.length < 2) continue;
      if (parts.length >= 2 && isVersionOrQualifierSegment(parts[parts.length - 1])) {
        if (parts.length === 2) continue;
        parts.pop();
      }
      const normL = normalizeMetaCompareKey(parts[0]);
      const normR = normalizeMetaCompareKey(parts.slice(1).join(' - '));
      if (!normL || !normR) continue;

      leftFreq.set(normL, (leftFreq.get(normL) || 0) + 1);
      rightFreq.set(normR, (rightFreq.get(normR) || 0) + 1);

      const folderKey = String(it.folderPath || it.folder || it.path || '').toLowerCase();
      if (folderKey) {
        let fObj = byFolder.get(folderKey);
        if (!fObj) {
          fObj = { leftFreq: new Map(), rightFreq: new Map() };
          byFolder.set(folderKey, fObj);
        }
        fObj.leftFreq.set(normL, (fObj.leftFreq.get(normL) || 0) + 1);
        fObj.rightFreq.set(normR, (fObj.rightFreq.get(normR) || 0) + 1);
      }
    }
  }

  return { leftFreq, rightFreq, byFolder, knownArtists };
}

function resolveTrackMetadataFromSources(params = {}) {
  const fileName = params.fileName || 'Unknown.mp3';
  const folderName = params.folderName || '';
  const folderPath = params.folderPath || folderName;
  const c = params.customMeta || {};

  const customTitle = sanitizeMetadataField(c.title, 'title');
  const customArtist = sanitizeMetadataField(c.artist, 'artist');
  const customAlbum = sanitizeMetadataField(c.album, 'album');
  const customGenre = sanitizeMetadataField(c.genre, 'genre');

  const embTitle = sanitizeMetadataField(params.embeddedTitle, 'title');
  const embArtist = sanitizeMetadataField(params.embeddedArtist, 'artist');
  const embAlbum = sanitizeMetadataField(params.embeddedAlbum, 'album');
  const embGenre = sanitizeMetadataField(params.embeddedGenre, 'genre');

  const stripped = stripFilenameToBase(fileName);
  const isMediaStoreFallbackTitle = !!(
    params.embeddedTitleIsFilenameFallback ||
    (!embArtist && embTitle && normalizeMetaCompareKey(embTitle) === normalizeMetaCompareKey(stripped.rawStem))
  );

  const smart = parseSmartFilename(fileName, {
    embeddedTitle: embTitle,
    embeddedTitleIsFilenameFallback: isMediaStoreFallbackTitle,
    folderName,
    folderPath,
    batchHints: params.batchHints || null,
    knownArtists: params.knownArtists || null
  });

  let title = '';
  let titleSource = 'filename';
  if (customTitle) {
    title = customTitle;
    titleSource = 'custom';
  } else if (embTitle && !isMediaStoreFallbackTitle) {
    title = embTitle;
    titleSource = params.embeddedTagSource || 'tag';
  } else if (smart.title) {
    title = smart.title;
    titleSource = 'filename';
  } else if (embTitle) {
    title = embTitle;
    titleSource = 'filename';
  } else {
    title = 'Unknown';
    titleSource = 'filename';
  }

  let artist = '';
  let artistSource = 'none';
  if (customArtist) {
    artist = customArtist;
    artistSource = 'custom';
  } else if (embArtist) {
    artist = embArtist;
    artistSource = params.embeddedTagSource || 'tag';
  } else if (smart.artist) {
    artist = smart.artist;
    artistSource = 'filename';
  } else {
    artist = 'Nghệ sĩ chưa biết';
    artistSource = 'none';
  }

  const album = customAlbum || embAlbum || folderName || 'Album chưa biết';
  const genre = customGenre || embGenre || 'Chưa phân loại';

  return {
    title,
    artist,
    album,
    genre,
    trackNo: Number(params.trackNo || smart.trackNo || 0),
    titleSource,
    artistSource,
    metaVer: YMS_META_SCANNER_VERSION,
    smart
  };
}

if (typeof window !== 'undefined') {
  window.YMS_META_SCANNER_VERSION = YMS_META_SCANNER_VERSION;
  window.sanitizeMetadataField = sanitizeMetadataField;
  window.normalizeMetaCompareKey = normalizeMetaCompareKey;
  window.isGenericMusicFolderName = isGenericMusicFolderName;
  window.isVersionOrQualifierSegment = isVersionOrQualifierSegment;
  window.stripFilenameToBase = stripFilenameToBase;
  window.parseSmartFilename = parseSmartFilename;
  window.buildFilenameBatchHints = buildFilenameBatchHints;
  window.resolveTrackMetadataFromSources = resolveTrackMetadataFromSources;
}

function decodeTextBytes(bytes, encodingByte) {
  if (!bytes || !bytes.length) return '';
  try {
    let raw = '';
    if (encodingByte === 1 || encodingByte === 2) {
      let littleEndian = (encodingByte === 1);
      let start = 0;
      if (bytes.length >= 2) {
        if (bytes[0] === 0xFF && bytes[1] === 0xFE) { littleEndian = true; start = 2; }
        else if (bytes[0] === 0xFE && bytes[1] === 0xFF) { littleEndian = false; start = 2; }
      }
      const dec = new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be');
      raw = dec.decode(bytes.subarray(start));
    } else if (encodingByte === 3) {
      raw = new TextDecoder('utf-8').decode(bytes);
    } else {
      const utf8Try = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      raw = !utf8Try.includes('\uFFFD') ? utf8Try : new TextDecoder('iso-8859-1').decode(bytes);
    }
    return sanitizeMetadataField(raw, 'text') || '';
  } catch (e) {
    return '';
  }
}

function readSynchsafeInt(view, offset) {
  return ((view.getUint8(offset) & 0x7F) << 21) |
         ((view.getUint8(offset + 1) & 0x7F) << 14) |
         ((view.getUint8(offset + 2) & 0x7F) << 7) |
         (view.getUint8(offset + 3) & 0x7F);
}

function parseMpegAudioInfo(buf, startOffset, totalFileSize) {
  const view = new DataView(buf);
  const len = buf.byteLength;
  const srTable = [
    [11025, 12000, 8000],
    [0, 0, 0],
    [22050, 24000, 16000],
    [44100, 48000, 32000]
  ];
  const brV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const brV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

  const scanLimit = Math.min(len - 4, startOffset + 65536);
  for (let i = Math.max(0, startOffset); i < scanLimit; i++) {
    if (view.getUint8(i) !== 0xFF || (view.getUint8(i + 1) & 0xE0) !== 0xE0) continue;
    const b1 = view.getUint8(i + 1);
    const b2 = view.getUint8(i + 2);
    const b3 = view.getUint8(i + 3);

    const verBits = (b1 >> 3) & 0x03;
    const layerBits = (b1 >> 1) & 0x03;
    const brIdx = (b2 >> 4) & 0x0F;
    const srIdx = (b2 >> 2) & 0x03;
    const channelMode = (b3 >> 6) & 0x03;

    if (verBits === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;

    const sampleRate = srTable[verBits][srIdx];
    const bitrateKbps = (verBits === 3) ? brV1L3[brIdx] : brV2L3[brIdx];
    if (!sampleRate || !bitrateKbps) continue;

    const samplesPerFrame = (verBits === 3) ? 1152 : 576;
    let duration = 0;

    const xingOffset = i + 4 + (verBits === 3 ? (channelMode === 3 ? 17 : 32) : (channelMode === 3 ? 9 : 17));
    if (xingOffset + 12 <= len) {
      const tag = String.fromCharCode(
        view.getUint8(xingOffset), view.getUint8(xingOffset + 1),
        view.getUint8(xingOffset + 2), view.getUint8(xingOffset + 3)
      );
      if (tag === 'Xing' || tag === 'Info') {
        const flags = view.getUint32(xingOffset + 4);
        if (flags & 0x01) {
          const frames = view.getUint32(xingOffset + 8);
          if (frames > 0) duration = (frames * samplesPerFrame) / sampleRate;
        }
      }
    }

    if (!duration && i + 36 + 18 <= len) {
      const vbriTag = String.fromCharCode(
        view.getUint8(i + 36), view.getUint8(i + 37), view.getUint8(i + 38), view.getUint8(i + 39)
      );
      if (vbriTag === 'VBRI') {
        const frames = view.getUint32(i + 50);
        if (frames > 0) duration = (frames * samplesPerFrame) / sampleRate;
      }
    }

    if (!duration && totalFileSize > i) {
      const audioBytes = Math.max(0, totalFileSize - i - 128);
      duration = (audioBytes * 8) / (bitrateKbps * 1000);
    }

    return { sampleRate, bitrate: bitrateKbps, duration };
  }
  return { sampleRate: 44100, bitrate: 0, duration: 0 };
}

const ID3V1_GENRES = [
  'Blues','Classic Rock','Country','Dance','Disco','Funk','Grunge','Hip-Hop','Jazz','Metal',
  'New Age','Oldies','Other','Pop','R&B','Rap','Reggae','Rock','Techno','Industrial',
  'Alternative','Ska','Death Metal','Pranks','Soundtrack','Euro-Techno','Ambient','Trip-Hop','Vocal','Jazz+Funk',
  'Fusion','Trance','Classical','Instrumental','Acid','House','Game','Sound Clip','Gospel','Noise',
  'AlternRock','Bass','Soul','Punk','Space','Meditative','Instrumental Pop','Instrumental Rock','Ethnic','Gothic',
  'Darkwave','Techno-Industrial','Electronic','Pop-Folk','Eurodance','Dream','Southern Rock','Comedy','Cult','Gangsta',
  'Top 40','Christian Rap','Pop/Funk','Jungle','Native American','Cabaret','New Wave','Psychadelic','Rave','Showtunes',
  'Trailer','Lo-Fi','Tribal','Acid Punk','Acid Jazz','Polka','Retro','Musical','Rock & Roll','Hard Rock',
  'Folk','Folk-Rock','National Folk','Swing','Fast Fusion','Bebob','Latin','Revival','Celtic','Bluegrass',
  'Avantgarde','Gothic Rock','Progressive Rock','Psychedelic Rock','Symphonic Rock','Slow Rock','Big Band','Chorus','Easy Listening','Acoustic',
  'Humour','Speech','Chanson','Opera','Chamber Music','Sonata','Symphony','Booty Bass','Primus','Porn Groove',
  'Satire','Slow Jam','Club','Tango','Samba','Folklore','Ballad','Power Ballad','Rhythmic Soul','Freestyle',
  'Duet','Punk Rock','Drum Solo','A capella','Euro-House','Dance Hall','Goa','Drum & Bass','Club-House','Hardcore',
  'Terror','Indie','BritPop','Negerpunk','Polsk Punk','Beat','Christian Gangsta Rap','Heavy Metal','Black Metal','Crossover',
  'Contemporary Christian','Christian Rock','Merengue','Salsa','Thrash Metal','Anime','JPop','Synthpop'
];

function decodeId3Genre(raw) {
  if (!raw) return null;
  let clean = String(raw).replace(/\0+/g, ' ').trim();
  if (!clean) return null;
  const parenMatch = clean.match(/^\((\d+)\)(.*)$/);
  if (parenMatch) {
    const idx = parseInt(parenMatch[1], 10);
    const tail = parenMatch[2].trim();
    if (tail) return tail;
    if (idx >= 0 && idx < ID3V1_GENRES.length) return ID3V1_GENRES[idx];
  }
  if (/^\d+$/.test(clean)) {
    const idx = parseInt(clean, 10);
    if (idx >= 0 && idx < ID3V1_GENRES.length) return ID3V1_GENRES[idx];
  }
  clean = clean.split(/[;\/]/)[0].trim();
  return clean || null;
}

function normalizeImageMime(rawMime, payloadBytes = null) {
  if (payloadBytes && payloadBytes.length >= 12) {
    if (payloadBytes[0] === 0x89 && payloadBytes[1] === 0x50 && payloadBytes[2] === 0x4E && payloadBytes[3] === 0x47) return 'image/png';
    if (payloadBytes[0] === 0xFF && payloadBytes[1] === 0xD8 && payloadBytes[2] === 0xFF) return 'image/jpeg';
    if (payloadBytes[0] === 0x52 && payloadBytes[1] === 0x49 && payloadBytes[2] === 0x46 && payloadBytes[3] === 0x46 &&
        payloadBytes[8] === 0x57 && payloadBytes[9] === 0x45 && payloadBytes[10] === 0x42 && payloadBytes[11] === 0x50) return 'image/webp';
    if (payloadBytes[0] === 0x47 && payloadBytes[1] === 0x49 && payloadBytes[2] === 0x46 && payloadBytes[3] === 0x38) return 'image/gif';
  }
  const m = String(rawMime || '').trim().toLowerCase();
  if (m.includes('/')) {
    if (m === 'image/jpg') return 'image/jpeg';
    return m;
  }
  if (m === 'png') return 'image/png';
  if (m === 'webp') return 'image/webp';
  if (m === 'gif') return 'image/gif';
  return 'image/jpeg';
}

function removeId3UnsyncBytes(bytes) {
  if (!bytes || !bytes.length) return bytes;
  const out = new Uint8Array(bytes.length);
  let j = 0;
  for (let i = 0; i < bytes.length; i++) {
    out[j++] = bytes[i];
    if (bytes[i] === 0xFF && i + 1 < bytes.length && bytes[i + 1] === 0x00) {
      i++;
    }
  }
  return out.subarray(0, j);
}

function parseFlacPictureBytes(picBytes) {
  try {
    if (!picBytes || picBytes.length < 32) return null;
    const view = new DataView(picBytes.buffer, picBytes.byteOffset, picBytes.byteLength);
    const picType = view.getUint32(0);
    let p = 4;
    const mimeLen = view.getUint32(p); p += 4;
    if (mimeLen > 256 || p + mimeLen + 4 > picBytes.length) return null;
    const rawMime = new TextDecoder('ascii').decode(picBytes.subarray(p, p + mimeLen));
    p += mimeLen;
    const descLen = view.getUint32(p); p += 4;
    if (p + descLen + 20 > picBytes.length) return null;
    p += descLen + 16; // width, height, depth, color count
    const dataLen = view.getUint32(p); p += 4;
    if (dataLen <= 16 || p + dataLen > picBytes.length) return null;
    const imgBytes = picBytes.subarray(p, p + dataLen);
    return {
      picType,
      blob: new Blob([imgBytes], { type: normalizeImageMime(rawMime, imgBytes) })
    };
  } catch (e) {
    return null;
  }
}

function applyVorbisCommentEntry(entry, out) {
  const eqIdx = entry.indexOf('=');
  if (eqIdx <= 0) return;
  const k = entry.slice(0, eqIdx).trim().toUpperCase();
  const rawVal = entry.slice(eqIdx + 1);
  if (!rawVal || !rawVal.trim()) return;
  if (k === 'TITLE') {
    const v = sanitizeMetadataField(rawVal, 'title');
    if (v) out.title = v;
  } else if (k === 'ARTIST') {
    const v = sanitizeMetadataField(rawVal, 'artist');
    if (v) {
      if (!out._artists) out._artists = [];
      if (!out._artists.some(x => x.toLowerCase() === v.toLowerCase())) {
        out._artists.push(v);
      }
      out.artist = out._artists.join(', ');
    }
  } else if (k === 'ALBUMARTIST' || k === 'ALBUM ARTIST') {
    const v = sanitizeMetadataField(rawVal, 'artist');
    if (v && !out._albumArtist) out._albumArtist = v;
  } else if (k === 'PERFORMER') {
    const v = sanitizeMetadataField(rawVal, 'artist');
    if (v && !out._performer) out._performer = v;
  } else if (k === 'ALBUM') {
    const v = sanitizeMetadataField(rawVal, 'album');
    if (v) out.album = v;
  } else if (k === 'GENRE') {
    const v = sanitizeMetadataField(rawVal, 'genre');
    if (v) out.genre = v;
  } else if (k === 'DATE' || k === 'YEAR') {
    const v = sanitizeMetadataField(rawVal, 'text');
    if (v) out.year = v.slice(0, 4);
  } else if (k === 'TRACKNUMBER') {
    out.trackNo = parseInt(rawVal.trim().split('/')[0], 10) || out.trackNo;
  } else if (k === 'LYRICS' || k === 'UNSYNCEDLYRICS') {
    const v = rawVal.trim();
    if (v) out.lyrics = v;
  } else if (k === 'METADATA_BLOCK_PICTURE' && (!out.pictureBlob || !out._hasFrontCover) && rawVal.trim().length <= 5600000) {
    try {
      const picBytes = decodeBase64ToUint8Array(rawVal.trim());
      const parsedPic = parseFlacPictureBytes(picBytes);
      if (parsedPic && parsedPic.blob) {
        if (!out.pictureBlob || parsedPic.picType === 3) {
          out.pictureBlob = parsedPic.blob;
          if (parsedPic.picType === 3) out._hasFrontCover = true;
        }
      }
    } catch (e) {}
  }
}

function parseId3TagBuffer(bytes, out) {
  if (!bytes || bytes.length < 10) return 0;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const verMajor = bytes[3];
  const flags = bytes[5];
  const tagSize = readSynchsafeInt(view, 6);
  const audioOffset = 10 + tagSize;
  const globalUnsync = (flags & 0x80) !== 0;

  let tagSlice = bytes.subarray(10, Math.min(bytes.length, 10 + tagSize));
  if (globalUnsync && verMajor < 4) {
    tagSlice = removeId3UnsyncBytes(tagSlice);
  }
  const tagView = new DataView(tagSlice.buffer, tagSlice.byteOffset, tagSlice.byteLength);

  let pos = 0;
  if ((flags & 0x40) && pos + 4 <= tagSlice.length) {
    if (verMajor === 4) {
      const extSize = readSynchsafeInt(tagView, pos);
      pos += Math.max(4, extSize);
    } else {
      const extSize = tagView.getUint32(pos);
      pos += 4 + Math.max(0, extSize);
    }
  }

  const isV22 = (verMajor === 2);
  const hdrLen = isV22 ? 6 : 10;

  while (pos + hdrLen <= tagSlice.length) {
    if (tagSlice[pos] === 0) break;
    let frameId = '', frameSize = 0, frameFlags = 0;
    if (isV22) {
      frameId = String.fromCharCode(tagSlice[pos], tagSlice[pos + 1], tagSlice[pos + 2]);
      frameSize = (tagSlice[pos + 3] << 16) | (tagSlice[pos + 4] << 8) | tagSlice[pos + 5];
    } else {
      frameId = String.fromCharCode(tagSlice[pos], tagSlice[pos + 1], tagSlice[pos + 2], tagSlice[pos + 3]);
      frameSize = (verMajor === 4) ? readSynchsafeInt(tagView, pos + 4) : tagView.getUint32(pos + 4);
      frameFlags = tagView.getUint16(pos + 8);
    }
    pos += hdrLen;
    if (frameSize <= 0 || pos + frameSize > tagSlice.length) break;

    let fData = tagSlice.subarray(pos, pos + frameSize);
    if (verMajor === 4 && (globalUnsync || (frameFlags & 0x0002) !== 0)) {
      fData = removeId3UnsyncBytes(fData);
    }
    if (verMajor === 4 && (frameFlags & 0x0001) !== 0 && fData.length > 4) {
      fData = fData.subarray(4);
    }
    if (frameId === 'TIT2' || frameId === 'TT2') {
      const val = sanitizeMetadataField(decodeTextBytes(fData.subarray(1), fData[0]), 'title');
      if (val) out.title = val;
    } else if (frameId === 'TPE1' || frameId === 'TP1') {
      const val = sanitizeMetadataField(decodeTextBytes(fData.subarray(1), fData[0]), 'artist');
      if (val) out.artist = val;
    } else if (frameId === 'TPE2' || frameId === 'TP2' || frameId === 'TPE3' || frameId === 'TP3') {
      const val = sanitizeMetadataField(decodeTextBytes(fData.subarray(1), fData[0]), 'artist');
      if (val && !out._albumArtist) out._albumArtist = val;
    } else if (frameId === 'TALB' || frameId === 'TAL') {
      const val = sanitizeMetadataField(decodeTextBytes(fData.subarray(1), fData[0]), 'album');
      if (val) out.album = val;
    } else if (frameId === 'TCON' || frameId === 'TCO') {
      const g = sanitizeMetadataField(decodeId3Genre(decodeTextBytes(fData.subarray(1), fData[0])), 'genre');
      if (g) out.genre = g;
    } else if (frameId === 'TYER' || frameId === 'TDRC' || frameId === 'TYE') {
      const yr = sanitizeMetadataField(decodeTextBytes(fData.subarray(1), fData[0]), 'text');
      if (yr) out.year = yr.slice(0, 4);
    } else if (frameId === 'TRCK' || frameId === 'TRK') {
      const trk = decodeTextBytes(fData.subarray(1), fData[0]);
      if (trk) out.trackNo = parseInt(trk.split('/')[0], 10) || out.trackNo;
    } else if ((frameId === 'USLT' || frameId === 'ULT') && fData.length > 4) {
      const enc = fData[0];
      let p = 4;
      if (enc === 1 || enc === 2) {
        while (p + 1 < fData.length && !(fData[p] === 0 && fData[p + 1] === 0)) p += 2;
        p += 2;
      } else {
        while (p < fData.length && fData[p] !== 0) p++;
        p += 1;
      }
      if (p < fData.length) out.lyrics = decodeTextBytes(fData.subarray(p), enc) || out.lyrics;
    } else if ((frameId === 'APIC' || frameId === 'PIC') && (!out.pictureBlob || !out._hasFrontCover) && fData.length > 6) {
      const enc = fData[0];
      let p = 1, rawMime = 'image/jpeg';
      if (isV22) {
        rawMime = String.fromCharCode(fData[1], fData[2], fData[3]);
        p = 4;
      } else {
        let endMime = p;
        while (endMime < fData.length && fData[endMime] !== 0) endMime++;
        rawMime = new TextDecoder('ascii').decode(fData.subarray(p, endMime));
        p = endMime + 1;
      }
      const picType = p < fData.length ? fData[p] : 3;
      p += 1;
      if (enc === 1 || enc === 2) {
        while (p + 1 < fData.length && !(fData[p] === 0 && fData[p + 1] === 0)) p += 2;
        p += 2;
      } else {
        while (p < fData.length && fData[p] !== 0) p++;
        p += 1;
      }
      if (p + 16 < fData.length) {
        const imgPayload = fData.subarray(p);
        if (!out.pictureBlob || picType === 3) {
          out.pictureBlob = new Blob([imgPayload], { type: normalizeImageMime(rawMime, imgPayload) });
          if (picType === 3) out._hasFrontCover = true;
        }
      }
    }
    pos += frameSize;
  }
  return audioOffset;
}

async function parseId3Metadata(file) {
  const out = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 44100, bitrate: 0, duration: 0 };
  const headSize = Math.min(file.size, 393216);
  let buf = await file.slice(0, headSize).arrayBuffer();
  let view = new DataView(buf);
  let audioOffset = 0;

  if (buf.byteLength >= 10 && view.getUint8(0) === 0x49 && view.getUint8(1) === 0x44 && view.getUint8(2) === 0x33) {
    const tagSize = readSynchsafeInt(view, 6);
    const fullEnd = 10 + tagSize;
    if (fullEnd > headSize && fullEnd <= 16777216 && file.size >= fullEnd) {
      buf = await file.slice(0, fullEnd).arrayBuffer();
      view = new DataView(buf);
    }
    audioOffset = parseId3TagBuffer(new Uint8Array(buf), out);
  } else if (buf.byteLength >= 8) {
    const ftyp = String.fromCharCode(view.getUint8(4), view.getUint8(5), view.getUint8(6), view.getUint8(7));
    if (ftyp === 'ftyp') {
      return await parseMp4Metadata(file);
    }
  }

  if ((!out.title || !out.artist || !out.genre) && file.size > 128) {
    try {
      const tailBuf = await file.slice(file.size - 128, file.size).arrayBuffer();
      const tail = new Uint8Array(tailBuf);
      if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) {
        if (!out.title) out.title = sanitizeMetadataField(decodeTextBytes(tail.subarray(3, 33), 0), 'title');
        if (!out.artist) out.artist = sanitizeMetadataField(decodeTextBytes(tail.subarray(33, 63), 0), 'artist');
        if (!out.album) out.album = sanitizeMetadataField(decodeTextBytes(tail.subarray(63, 93), 0), 'album');
        if (!out.year) out.year = sanitizeMetadataField(decodeTextBytes(tail.subarray(93, 97), 0), 'text');
        if (!out.genre && tail[127] < ID3V1_GENRES.length) out.genre = sanitizeMetadataField(ID3V1_GENRES[tail[127]], 'genre');
      }
    } catch (e) {}
  }

  if (!out.artist && out._albumArtist) {
    out.artist = out._albumArtist;
  }

  if (file.name && file.name.toLowerCase().endsWith('.mp3')) {
    const mpeg = parseMpegAudioInfo(buf, audioOffset < buf.byteLength ? audioOffset : 0, file.size);
    out.sampleRate = mpeg.sampleRate;
    out.bitrate = mpeg.bitrate;
    out.duration = mpeg.duration;
  }
  return out;
}

async function parseFlacMetadata(file) {
  const result = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 44100, bitDepth: 16, bitrate: 0, duration: 0 };
  try {
    let flacStart = 0;
    const headProbeSize = Math.min(file.size, 65536);
    const headProbeBuf = await file.slice(0, headProbeSize).arrayBuffer();
    const headView = new DataView(headProbeBuf);
    const headBytes = new Uint8Array(headProbeBuf);

    if (headProbeBuf.byteLength >= 4 && headView.getUint32(0) === 0x664C6143) {
      flacStart = 0;
    } else if (headProbeBuf.byteLength >= 10 && headBytes[0] === 0x49 && headBytes[1] === 0x44 && headBytes[2] === 0x33) {
      const id3TagSize = readSynchsafeInt(headView, 6);
      const id3End = 10 + id3TagSize;
      if (id3End <= headProbeBuf.byteLength) {
        parseId3TagBuffer(headBytes.subarray(0, id3End), result);
      } else if (id3End <= 16777216 && file.size >= id3End) {
        const fullId3Buf = await file.slice(0, id3End).arrayBuffer();
        parseId3TagBuffer(new Uint8Array(fullId3Buf), result);
      }
      const searchStart = Math.max(0, id3End);
      const searchBuf = await file.slice(searchStart, Math.min(file.size, searchStart + 4096)).arrayBuffer();
      const sb = new Uint8Array(searchBuf);
      let found = -1;
      for (let i = 0; i + 4 <= sb.length; i++) {
        if (sb[i] === 0x66 && sb[i + 1] === 0x4C && sb[i + 2] === 0x61 && sb[i + 3] === 0x43) {
          found = searchStart + i;
          break;
        }
      }
      if (found < 0) {
        if (!result.artist && result._albumArtist) result.artist = result._albumArtist;
        return result;
      }
      flacStart = found;
    } else {
      return result;
    }

    let offset = flacStart + 4;
    while (offset + 4 < file.size) {
      const hdrBuf = await file.slice(offset, offset + 4).arrayBuffer();
      const hdrView = new DataView(hdrBuf);
      const header = hdrView.getUint8(0);
      const isLast = (header & 0x80) !== 0;
      const blockType = header & 0x7F;
      const length = (hdrView.getUint8(1) << 16) | (hdrView.getUint8(2) << 8) | hdrView.getUint8(3);
      offset += 4;

      if (blockType === 0 && length >= 18 && offset + length <= file.size) {
        const siBuf = await file.slice(offset, offset + 18).arrayBuffer();
        const si = new DataView(siBuf);
        const b10 = si.getUint8(10), b11 = si.getUint8(11), b12 = si.getUint8(12), b13 = si.getUint8(13);
        const sr = (b10 << 12) | (b11 << 4) | (b12 >> 4);
        const bps = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;
        const totalSamplesHigh = b13 & 0x0F;
        const totalSamplesLow = si.getUint32(14);
        const totalSamples = totalSamplesHigh * 4294967296 + totalSamplesLow;
        if (sr > 0) {
          result.sampleRate = sr;
          result.bitDepth = bps;
          if (totalSamples > 0) {
            result.duration = totalSamples / sr;
            result.bitrate = Math.round((file.size * 8) / (result.duration * 1000));
          }
        }
      } else if (blockType === 4 && offset + length <= file.size && length <= 16777216) {
        const vcBuf = await file.slice(offset, offset + length).arrayBuffer();
        const view = new DataView(vcBuf);
        const dec = new TextDecoder('utf-8');
        let p = 0;
        const vendorLen = view.getUint32(p, true); p += 4 + vendorLen;
        if (p + 4 <= length) {
          const commentCount = view.getUint32(p, true); p += 4;
          for (let c = 0; c < commentCount && p + 4 <= length; c++) {
            const cLen = view.getUint32(p, true); p += 4;
            if (p + cLen > length) break;
            const entry = dec.decode(new Uint8Array(vcBuf, p, cLen));
            p += cLen;
            applyVorbisCommentEntry(entry, result);
          }
        }
      } else if (blockType === 6 && (!result.pictureBlob || !result._hasFrontCover) && offset + length <= file.size && length <= 16777216) {
        const picBuf = await file.slice(offset, offset + length).arrayBuffer();
        const parsedPic = parseFlacPictureBytes(new Uint8Array(picBuf));
        if (parsedPic && parsedPic.blob && (!result.pictureBlob || parsedPic.picType === 3)) {
          result.pictureBlob = parsedPic.blob;
          if (parsedPic.picType === 3) result._hasFrontCover = true;
        }
      }

      offset += length;
      if (isLast) break;
    }
    if (!result.artist) {
      result.artist = result._albumArtist || result._performer || null;
    }
  } catch (e) {}
  return result;
}

async function parseMp4Metadata(file) {
  const out = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 44100, bitrate: 0, duration: 0 };
  try {
    let offset = 0;
    let moovOffset = -1, moovSize = 0;
    while (offset + 8 <= file.size) {
      const hdr = await file.slice(offset, offset + 8).arrayBuffer();
      const v = new DataView(hdr);
      let size = v.getUint32(0);
      const type = String.fromCharCode(v.getUint8(4), v.getUint8(5), v.getUint8(6), v.getUint8(7));
      if (size === 1 && offset + 16 <= file.size) {
        const ext = await file.slice(offset + 8, offset + 16).arrayBuffer();
        const ev = new DataView(ext);
        size = ev.getUint32(0) * 4294967296 + ev.getUint32(4);
      }
      if (size < 8) break;
      if (type === 'moov') { moovOffset = offset; moovSize = size; break; }
      offset += size;
    }
    if (moovOffset < 0 || moovSize > 16777216) return out;

    const buf = await file.slice(moovOffset, moovOffset + moovSize).arrayBuffer();
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    const decUtf8 = new TextDecoder('utf-8');
    const decUtf16 = new TextDecoder('utf-16be');

    function isValidChildList(start, end) {
      if (start + 8 > end) return false;
      const childSz = view.getUint32(start);
      return childSz >= 8 && start + childSz <= end;
    }

    function walkAtoms(start, end) {
      let p = start;
      while (p + 8 <= end) {
        const sz = view.getUint32(p);
        if (sz < 8 || p + sz > end) break;
        const atom = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
        if (atom === 'mvhd' && sz >= 28) {
          const ver = bytes[p + 8];
          if (ver === 0) {
            const ts = view.getUint32(p + 20);
            const dur = view.getUint32(p + 24);
            if (ts > 0 && dur > 0) out.duration = dur / ts;
          } else if (ver === 1 && sz >= 36) {
            const ts = view.getUint32(p + 28);
            const dur = view.getUint32(p + 32) * 4294967296 + view.getUint32(p + 36);
            if (ts > 0 && dur > 0) out.duration = dur / ts;
          }
        } else if (atom === 'trak' || atom === 'mdia' || atom === 'udta' || atom === 'ilst') {
          walkAtoms(p + 8, p + sz);
        } else if (atom === 'meta' && sz > 12) {
          if (isValidChildList(p + 12, p + sz)) walkAtoms(p + 12, p + sz);
          else if (isValidChildList(p + 8, p + sz)) walkAtoms(p + 8, p + sz);
        } else if (atom === '\xA9nam' || atom === '\xA9ART' || atom === 'aART' || atom === '\xA9alb' || atom === '\xA9gen' || atom === 'gnre' || atom === '\xA9day' || atom === 'trkn' || atom === '\xA9lyr' || atom === 'covr') {
          let dp = p + 8;
          while (dp + 16 <= p + sz) {
            const dsz = view.getUint32(dp);
            if (dsz < 16 || dp + dsz > p + sz) break;
            const dType = String.fromCharCode(bytes[dp + 4], bytes[dp + 5], bytes[dp + 6], bytes[dp + 7]);
            if (dType === 'data') {
              const flag = view.getUint32(dp + 8) & 0xFFFFFF;
              const payload = bytes.subarray(dp + 16, dp + dsz);
              if (atom === 'covr' && !out.pictureBlob && payload.length > 16) {
                const declaredMime = flag === 14 ? 'image/png' : (flag === 13 ? 'image/jpeg' : '');
                out.pictureBlob = new Blob([payload], { type: normalizeImageMime(declaredMime, payload) });
              } else if (atom === 'gnre' && payload.length >= 2 && !out.genre) {
                const gCode = ((payload[0] << 8) | payload[1]) - 1;
                if (gCode >= 0 && gCode < ID3V1_GENRES.length) out.genre = sanitizeMetadataField(ID3V1_GENRES[gCode], 'genre');
              } else if (atom === 'trkn' && payload.length >= 4 && !out.trackNo) {
                out.trackNo = (payload[2] << 8) | payload[3];
              } else if (flag === 1 || flag === 2) {
                const rawTxt = (flag === 2) ? decUtf16.decode(payload) : decUtf8.decode(payload);
                if (atom === '\xA9nam') {
                  const txt = sanitizeMetadataField(rawTxt, 'title');
                  if (txt) out.title = txt;
                } else if (atom === '\xA9ART') {
                  const txt = sanitizeMetadataField(rawTxt, 'artist');
                  if (txt) out._trackArtist = txt;
                } else if (atom === 'aART') {
                  const txt = sanitizeMetadataField(rawTxt, 'artist');
                  if (txt && !out._albumArtist) out._albumArtist = txt;
                } else if (atom === '\xA9alb') {
                  const txt = sanitizeMetadataField(rawTxt, 'album');
                  if (txt) out.album = txt;
                } else if (atom === '\xA9gen') {
                  const txt = sanitizeMetadataField(rawTxt, 'genre');
                  if (txt) out.genre = txt;
                } else if (atom === '\xA9day') {
                  const txt = sanitizeMetadataField(rawTxt, 'text');
                  if (txt) out.year = txt.slice(0, 4);
                } else if (atom === '\xA9lyr') {
                  const txt = rawTxt.replace(/\0+$/, '').trim();
                  if (txt) out.lyrics = txt;
                }
              }
            }
            dp += dsz;
          }
        }
        p += sz;
      }
    }
    walkAtoms(8, buf.byteLength);
    out.artist = out._trackArtist || out._albumArtist || null;
    if (out.duration > 0) out.bitrate = Math.round((file.size * 8) / (out.duration * 1000));
  } catch (e) {}
  return out;
}

async function parseWavMetadata(file) {
  const out = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 44100, bitDepth: 16, bitrate: 0, duration: 0 };
  try {
    if (file.size < 12) return out;
    const riffHdr = await file.slice(0, 12).arrayBuffer();
    const rBytes = new Uint8Array(riffHdr);
    const riff = String.fromCharCode(rBytes[0], rBytes[1], rBytes[2], rBytes[3]);
    const wave = String.fromCharCode(rBytes[8], rBytes[9], rBytes[10], rBytes[11]);
    if (riff !== 'RIFF' || wave !== 'WAVE') return out;

    let p = 12, byteRate = 0, dataSize = 0, chunkGuard = 0;
    while (p + 8 <= file.size && chunkGuard < 256) {
      chunkGuard++;
      const chBuf = await file.slice(p, p + 8).arrayBuffer();
      const chView = new DataView(chBuf);
      const chBytes = new Uint8Array(chBuf);
      const chunkId = String.fromCharCode(chBytes[0], chBytes[1], chBytes[2], chBytes[3]);
      const chunkSize = chView.getUint32(4, true);
      const payloadStart = p + 8;
      if (chunkSize < 0 || payloadStart > file.size) break;

      if (chunkId === 'fmt ' && chunkSize >= 16 && payloadStart + 16 <= file.size) {
        const fmtBuf = await file.slice(payloadStart, payloadStart + 16).arrayBuffer();
        const fv = new DataView(fmtBuf);
        out.sampleRate = fv.getUint32(4, true) || 44100;
        byteRate = fv.getUint32(8, true);
        out.bitDepth = fv.getUint16(14, true) || 16;
        out.bitrate = Math.round((byteRate * 8) / 1000);
      } else if (chunkId === 'data') {
        dataSize = chunkSize;
      } else if (chunkId === 'LIST' && chunkSize >= 4 && chunkSize <= 1048576 && payloadStart + chunkSize <= file.size) {
        const listBuf = await file.slice(payloadStart, payloadStart + chunkSize).arrayBuffer();
        const lb = new Uint8Array(listBuf);
        const lv = new DataView(listBuf);
        const listType = String.fromCharCode(lb[0], lb[1], lb[2], lb[3]);
        if (listType === 'INFO') {
          let ip = 4;
          while (ip + 8 <= lb.length) {
            const subId = String.fromCharCode(lb[ip], lb[ip + 1], lb[ip + 2], lb[ip + 3]);
            const subSz = lv.getUint32(ip + 4, true);
            ip += 8;
            if (ip + subSz <= lb.length) {
              const rawVal = decodeTextBytes(lb.subarray(ip, ip + subSz), 0);
              if (subId === 'INAM') {
                const v = sanitizeMetadataField(rawVal, 'title');
                if (v && !out.title) out.title = v;
              } else if (subId === 'IART') {
                const v = sanitizeMetadataField(rawVal, 'artist');
                if (v && !out.artist) out.artist = v;
              } else if (subId === 'IPRD') {
                const v = sanitizeMetadataField(rawVal, 'album');
                if (v && !out.album) out.album = v;
              } else if (subId === 'IGNR') {
                const v = sanitizeMetadataField(rawVal, 'genre');
                if (v && !out.genre) out.genre = v;
              } else if (subId === 'ICRD') {
                const v = sanitizeMetadataField(rawVal, 'text');
                if (v && !out.year) out.year = v.slice(0, 4);
              }
            }
            ip += subSz + (subSz % 2);
          }
        }
      } else if ((chunkId === 'id3 ' || chunkId === 'ID3 ' || chunkId === 'ID32') && chunkSize >= 10 && chunkSize <= 4194304 && payloadStart + chunkSize <= file.size) {
        const id3Buf = await file.slice(payloadStart, payloadStart + chunkSize).arrayBuffer();
        parseId3TagBuffer(new Uint8Array(id3Buf), out);
      }

      const step = 8 + chunkSize + (chunkSize % 2);
      if (step <= 8) break;
      p += step;
    }

    if (!out.artist && out._albumArtist) out.artist = out._albumArtist;
    if (byteRate > 0) {
      const effectiveData = dataSize > 0 ? dataSize : Math.max(0, file.size - 44);
      out.duration = effectiveData / byteRate;
    }
  } catch (e) {}
  return out;
}

function collectOggInitialPackets(bytes, maxPackets = 2) {
  const packets = [];
  let pos = 0;
  let currentParts = [];
  let currentTotal = 0;

  while (pos + 27 <= bytes.length && packets.length < maxPackets) {
    if (bytes[pos] !== 0x4F || bytes[pos + 1] !== 0x67 || bytes[pos + 2] !== 0x67 || bytes[pos + 3] !== 0x53) {
      break;
    }
    const segCount = bytes[pos + 26];
    const segStart = pos + 27;
    if (segStart + segCount > bytes.length) break;
    let bodyPos = segStart + segCount;

    for (let s = 0; s < segCount; s++) {
      const segLen = bytes[segStart + s];
      if (bodyPos + segLen > bytes.length) return packets;
      if (segLen > 0) {
        currentParts.push(bytes.subarray(bodyPos, bodyPos + segLen));
        currentTotal += segLen;
      }
      bodyPos += segLen;
      if (segLen < 255) {
        const pkt = new Uint8Array(currentTotal);
        let wp = 0;
        for (let k = 0; k < currentParts.length; k++) {
          pkt.set(currentParts[k], wp);
          wp += currentParts[k].length;
        }
        packets.push(pkt);
        currentParts = [];
        currentTotal = 0;
        if (packets.length >= maxPackets) return packets;
      }
    }
    pos = bodyPos;
  }
  if (currentTotal > 0 && packets.length < maxPackets) {
    const pkt = new Uint8Array(currentTotal);
    let wp = 0;
    for (let k = 0; k < currentParts.length; k++) {
      pkt.set(currentParts[k], wp);
      wp += currentParts[k].length;
    }
    packets.push(pkt);
  }
  return packets;
}

async function parseOggMetadata(file) {
  const out = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 48000, bitrate: 0, duration: 0 };
  try {
    const dec = new TextDecoder('utf-8');
    let headCap = Math.min(file.size, 262144);
    let headBuf = await file.slice(0, headCap).arrayBuffer();
    let packets = collectOggInitialPackets(new Uint8Array(headBuf), 2);

    if (packets.length < 2 && file.size > headCap) {
      headCap = Math.min(file.size, 4194304);
      headBuf = await file.slice(0, headCap).arrayBuffer();
      packets = collectOggInitialPackets(new Uint8Array(headBuf), 2);
    }

    if (packets.length >= 1) {
      const p0 = packets[0];
      if (p0.length >= 16 && p0[0] === 0x01 && p0[1] === 0x76 && p0[2] === 0x6F && p0[3] === 0x72 && p0[4] === 0x62 && p0[5] === 0x69 && p0[6] === 0x73) {
        const v0 = new DataView(p0.buffer, p0.byteOffset, p0.byteLength);
        out.sampleRate = v0.getUint32(12, true) || 44100;
      } else if (p0.length >= 8 && p0[0] === 0x4F && p0[1] === 0x70 && p0[2] === 0x75 && p0[3] === 0x73 && p0[4] === 0x48 && p0[5] === 0x65 && p0[6] === 0x61 && p0[7] === 0x64) {
        out.sampleRate = 48000;
      }
    }

    if (packets.length >= 2) {
      const p1 = packets[1];
      let commentStart = -1;
      if (p1.length >= 7 && p1[0] === 0x03 && p1[1] === 0x76 && p1[2] === 0x6F && p1[3] === 0x72 && p1[4] === 0x62 && p1[5] === 0x69 && p1[6] === 0x73) {
        commentStart = 7;
      } else if (p1.length >= 8 && p1[0] === 0x4F && p1[1] === 0x70 && p1[2] === 0x75 && p1[3] === 0x73 && p1[4] === 0x54 && p1[5] === 0x61 && p1[6] === 0x67 && p1[7] === 0x73) {
        commentStart = 8;
      }
      if (commentStart > 0 && commentStart + 8 <= p1.length) {
        const v1 = new DataView(p1.buffer, p1.byteOffset, p1.byteLength);
        let cp = commentStart;
        const vLen = v1.getUint32(cp, true); cp += 4 + vLen;
        if (cp + 4 <= p1.length) {
          const count = v1.getUint32(cp, true); cp += 4;
          for (let c = 0; c < count && cp + 4 <= p1.length; c++) {
            const cLen = v1.getUint32(cp, true); cp += 4;
            if (cp + cLen > p1.length) break;
            const entry = dec.decode(p1.subarray(cp, cp + cLen));
            cp += cLen;
            applyVorbisCommentEntry(entry, out);
          }
        }
      }
    }

    if (!out.artist) {
      out.artist = out._albumArtist || out._performer || null;
    }

    const tailStart = Math.max(0, file.size - 65536);
    const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
    const tBytes = new Uint8Array(tailBuf);
    const tView = new DataView(tailBuf);
    for (let i = tBytes.length - 14; i >= 0; i--) {
      if (tBytes[i] === 0x4F && tBytes[i + 1] === 0x67 && tBytes[i + 2] === 0x67 && tBytes[i + 3] === 0x53) {
        const granLow = tView.getUint32(i + 6, true);
        const granHigh = tView.getUint32(i + 10, true);
        const granule = granHigh * 4294967296 + granLow;
        if (granule > 0 && out.sampleRate > 0) {
          out.duration = granule / out.sampleRate;
          out.bitrate = Math.round((file.size * 8) / (out.duration * 1000));
          break;
        }
      }
    }
  } catch (e) {}
  return out;
}

async function extractUnifiedAudioMetadata(fileObj) {
  const lower = (fileObj && fileObj.name ? fileObj.name : '').toLowerCase();
  if (lower.endsWith('.flac')) return await parseFlacMetadata(fileObj);
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return await parseMp4Metadata(fileObj);
  if (lower.endsWith('.wav')) return await parseWavMetadata(fileObj);
  if (lower.endsWith('.ogg') || lower.endsWith('.opus')) return await parseOggMetadata(fileObj);
  return await parseId3Metadata(fileObj);
}

function probeAudioDurationFallback(fileObj) {
  return new Promise((resolve) => {
    const probe = document.createElement('audio');
    probe.preload = 'metadata';
    const url = URL.createObjectURL(fileObj);
    let settled = false;
    const finish = (dur) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      probe.src = '';
      resolve(dur);
    };
    const timer = setTimeout(() => finish(0), 1800);
    probe.onloadedmetadata = () => {
      clearTimeout(timer);
      const d = probe.duration;
      finish(isFinite(d) && d > 0 ? d : 0);
    };
    probe.onerror = () => {
      clearTimeout(timer);
      finish(0);
    };
    probe.src = url;
  });
}

async function computeCoverFingerprint(blob) {
  if (!(blob instanceof Blob) || blob.size === 0) return null;
  const head = new Uint8Array(await blob.slice(0, Math.min(512, blob.size)).arrayBuffer());
  let h = blob.size ^ 0x811c9dc5;
  for (let i = 0; i < head.length; i++) {
    h ^= head[i];
    h = Math.imul(h, 16777619);
  }
  if (blob.size > 1024) {
    const midStart = Math.floor(blob.size / 2);
    const mid = new Uint8Array(await blob.slice(midStart, Math.min(blob.size, midStart + 256)).arrayBuffer());
    for (let i = 0; i < mid.length; i++) {
      h ^= mid[i];
      h = Math.imul(h, 16777619);
    }
  }
  return `${blob.size}_${(h >>> 0).toString(36)}`;
}

async function buildLightweightSongRecord(fileObj, key, folderPath, folderName, fileHandle, existingSong = null, scanContext = null) {
  const parsed = await extractUnifiedAudioMetadata(fileObj);
  let duration = parsed.duration || 0;
  if (duration <= 0) {
    duration = await probeAudioDurationFallback(fileObj);
  }

  const c = customMetaDb[key] || customMetaDb[fileObj.name] || {};
  const ext = (fileObj.name.split('.').pop() || 'AUDIO').toUpperCase();
  const cleanFolderPath = (folderPath || '').replace(/\/$/, '') || folderName;
  const resolved = resolveTrackMetadataFromSources({
    fileName: fileObj.name,
    folderName: folderName,
    folderPath: cleanFolderPath,
    embeddedTitle: parsed.title,
    embeddedArtist: parsed.artist,
    embeddedAlbum: parsed.album,
    embeddedGenre: parsed.genre,
    trackNo: parsed.trackNo,
    customMeta: c,
    batchHints: scanContext && scanContext.batchHints ? scanContext.batchHints : null,
    knownArtists: scanContext && scanContext.knownArtists ? scanContext.knownArtists : null
  });

  const resolvedTitle = resolved.title;
  const resolvedArtist = resolved.artist;
  const resolvedAlbum = resolved.album;
  const resolvedGenre = resolved.genre;

  const song = existingSong || {
    id: allSongs.length,
    key: key,
    path: key,
    fileName: fileObj.name,
    coverUrl: defaultSvgCover,
    lrcText: null,
    addedAt: Date.now()
  };

  song.size = fileObj.size || 0;
  song.lastModified = fileObj.lastModified || 0;
  song.addedAt = song.addedAt || fileObj.lastModified || Date.now();
  song.format = ext;
  song.sampleRate = parsed.sampleRate || 44100;
  song.bitrate = parsed.bitrate || 0;
  song.bitDepth = parsed.bitDepth || 0;
  song.duration = duration;
  song.title = resolvedTitle;
  song.artist = resolvedArtist;
  song.album = resolvedAlbum;
  song.genre = resolvedGenre;
  song.titleSource = resolved.titleSource;
  song.artistSource = resolved.artistSource;
  song.metaVer = YMS_META_SCANNER_VERSION;
  song.year = parsed.year || null;
  song.trackNo = resolved.trackNo || 0;
  song.folder = folderName;
  song.folderPath = cleanFolderPath;
  song.missing = false;
  song.handle = fileHandle;

  const lrcPath = key.replace(/\.[^/.]+$/, '').toLowerCase() + '.lrc';
  if (auxFilesMap.has(lrcPath)) {
    try {
      const entry = auxFilesMap.get(lrcPath);
      const lrcFile = entry.getFile ? await entry.getFile() : entry;
      song.lrcText = await lrcFile.text();
    } catch (e) {}
  } else if (parsed.lyrics && !song.lrcText) {
    song.lrcText = parsed.lyrics;
  }

  let rawCoverBlob = parsed.pictureBlob || null;
  let coverSource = rawCoverBlob ? 'embedded' : null;
  const fCovKey = String(folderPath || '').toLowerCase();
  if (!rawCoverBlob && folderCoverMap.has(fCovKey)) {
    try {
      const covRaw = folderCoverMap.get(fCovKey);
      const covEntry = (covRaw && covRaw.entry) ? covRaw.entry : covRaw;
      rawCoverBlob = covEntry.getFile ? await covEntry.getFile() : covEntry;
      if (rawCoverBlob) coverSource = 'folder';
    } catch (e) {}
  }

  let coverFp = null;
  let newThumbBlob = null;
  if (rawCoverBlob) {
    const fp = await computeCoverFingerprint(rawCoverBlob);
    if (fp && coverThumbCache.has(fp)) {
      const cached = coverThumbCache.get(fp);
      touchCoverCacheEntry(fp, cached);
      coverFp = fp;
      song.coverFp = fp;
      song.coverUrl = cached.url;
      song.coverSource = coverSource;
      if (!cached.saved && cached.blob) {
        newThumbBlob = cached.blob;
        cached.saved = true;
      }
    } else {
      const compressed = await createCompressedThumbnail(rawCoverBlob);
      if (compressed) {
        const url = registerCoverBlobUrl(compressed);
        song.coverUrl = url;
        coverFp = fp || `fp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        song.coverFp = coverFp;
        song.coverSource = coverSource;
        newThumbBlob = compressed;
        touchCoverCacheEntry(coverFp, { blob: compressed, url, saved: true });
      }
    }
  } else {
    song.coverFp = null;
    song.coverUrl = defaultSvgCover;
    song.coverSource = null;
  }

  if (!existingSong) {
    allSongs.push(song);
  }

  const persistedLrc = song.lrcText ? String(song.lrcText).slice(0, 65536) : null;
  song.hasLrc = !!(persistedLrc || song.hasLrc);
  song.lrcText = null;

  return {
    key: song.key,
    order: song.id,
    path: song.path,
    folderPath: song.folderPath,
    size: song.size,
    lastModified: song.lastModified,
    addedAt: song.addedAt,
    format: song.format,
    sampleRate: song.sampleRate,
    bitrate: song.bitrate,
    bitDepth: song.bitDepth,
    duration: song.duration,
    title: song.title,
    artist: song.artist,
    album: song.album,
    genre: song.genre,
    titleSource: song.titleSource,
    artistSource: song.artistSource,
    metaVer: song.metaVer,
    year: song.year,
    trackNo: song.trackNo,
    folder: song.folder,
    fileName: song.fileName,
    missing: false,
    coverFp: coverFp,
    coverSource: song.coverSource || null,
    _newThumbBlob: newThumbBlob,
    lrcText: persistedLrc,
    _preserveExistingLrc: !!song.hasLrc && !persistedLrc
  };
}

async function createCompressedThumbnail(blob, maxDim = 240) {
  const targetMax = Math.max(140, Math.min(480, Number(maxDim) || 240));
  if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
    try {
      const rawBmp = await createImageBitmap(blob);
      const srcW = Math.max(1, rawBmp.width || targetMax);
      const srcH = Math.max(1, rawBmp.height || targetMax);
      const scale = Math.min(1, targetMax / Math.max(srcW, srcH));
      const dstW = Math.max(1, Math.round(srcW * scale));
      const dstH = Math.max(1, Math.round(srcH * scale));
      const off = new OffscreenCanvas(dstW, dstH);
      const ctx = off.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(rawBmp, 0, 0, dstW, dstH);
      rawBmp.close();
      return await off.convertToBlob({ type: 'image/jpeg', quality: 0.84 });
    } catch (e) {}
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const srcW = Math.max(1, img.naturalWidth || img.width || targetMax);
        const srcH = Math.max(1, img.naturalHeight || img.height || targetMax);
        const scale = Math.min(1, targetMax / Math.max(srcW, srcH));
        const dstW = Math.max(1, Math.round(srcW * scale));
        const dstH = Math.max(1, Math.round(srcH * scale));
        const cvs = document.createElement('canvas');
        cvs.width = dstW; cvs.height = dstH;
        const ctx = cvs.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, dstW, dstH);
        cvs.toBlob(outBlob => {
          URL.revokeObjectURL(url);
          resolve(outBlob || null);
        }, 'image/jpeg', 0.84);
      } catch (e) { URL.revokeObjectURL(url); resolve(null); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

async function extractFullResCoverUrl(fileObj, song = null) {
  if (fileObj) {
    const parsed = await extractUnifiedAudioMetadata(fileObj);
    if (parsed && parsed.pictureBlob) {
      return URL.createObjectURL(parsed.pictureBlob);
    }
  }
  if (song && typeof folderCoverMap !== 'undefined' && folderCoverMap && folderCoverMap.size > 0) {
    const rawFolder = String(song.folderPath || song.folder || '').trim();
    const candidates = [
      rawFolder.toLowerCase(),
      rawFolder ? `${rawFolder.replace(/\/$/, '')}/`.toLowerCase() : '',
      String(song.folder || '').trim().toLowerCase(),
      song.folder ? `${String(song.folder).trim().replace(/\/$/, '')}/`.toLowerCase() : ''
    ].filter(Boolean);
    for (let i = 0; i < candidates.length; i++) {
      if (folderCoverMap.has(candidates[i])) {
        try {
          const covRaw = folderCoverMap.get(candidates[i]);
          const covEntry = (covRaw && covRaw.entry) ? covRaw.entry : covRaw;
          const rawCoverBlob = covEntry && covEntry.getFile ? await covEntry.getFile() : covEntry;
          if (rawCoverBlob instanceof Blob) {
            return URL.createObjectURL(rawCoverBlob);
          }
        } catch (e) {}
      }
    }
  }
  return null;
}
window.extractFullResCoverUrl = extractFullResCoverUrl;
