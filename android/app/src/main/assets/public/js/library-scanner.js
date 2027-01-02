/* ==========================================================================
   YMS Local Music Scanner, SAF/MediaStore Bridge & Poweramp Library Browser
   - Zero-copy indexing for Android Capacitor YMSNative plugin, SAF & FSA
   - Chunked async rendering, A-Z fast scrubber, format filters & tag editor
   - Deferred DOM & bridge listener setup via initLibraryScanner()
   ========================================================================== */
'use strict';

const NATIVE_STREAM_BASE = 'https://local-media.internal';

function getAndroidBridge() {
  const legacy = window.AndroidMusicBridge || window.AndroidBridge || null;
  if (legacy) return legacy;
  return hasCapacitorLocalMusicBridge() ? (window.YMSNativeBridge || window.YMSNative || null) : null;
}

function hasCapacitorLocalMusicBridge() {
  try {
    return !!(typeof window !== 'undefined' &&
      window.YMSNative &&
      typeof window.YMSNative.isAvailable === 'function' &&
      window.YMSNative.isAvailable() &&
      typeof window.YMSNative.pickMusicFolder === 'function');
  } catch (e) {
    return false;
  }
}

function hasNativeMusicBridge() {
  if (hasCapacitorLocalMusicBridge()) return true;
  const b = getAndroidBridge();
  return !!(b && (
    typeof b.scanAllMusic === 'function' ||
    typeof b.scanSafLibraries === 'function' ||
    typeof b.scanMediaStore === 'function' ||
    typeof b.pickMusicFolder === 'function'
  ));
}

function resolveNativeStreamUrl(song) {
  if (!song || !song.uri) return null;
  const b = getAndroidBridge();
  if (b && typeof b.getStreamUrl === 'function') {
    try {
      const customUrl = b.getStreamUrl(song.uri);
      if (customUrl) return customUrl;
    } catch (e) {}
  }
  if (b && typeof b.useDirectContentUri === 'function') {
    try {
      if (b.useDirectContentUri()) return song.uri;
    } catch (e) {}
  }
  if (song.uri.startsWith('http://') || song.uri.startsWith('https://')) {
    return song.uri;
  }
  if ((song.uri.startsWith('content://') || song.uri.startsWith('file://')) && typeof window !== 'undefined' && window.Capacitor && typeof window.Capacitor.convertFileSrc === 'function') {
    try {
      return window.Capacitor.convertFileSrc(song.uri);
    } catch (e) {}
  }
  if (song.uri.startsWith('file://')) {
    return song.uri;
  }
  return `${NATIVE_STREAM_BASE}/stream?uri=${encodeURIComponent(song.uri)}`;
}

function resolveNativeCoverUrl(rawTrack, trackId) {
  if (rawTrack && rawTrack.coverUrl) return rawTrack.coverUrl;
  const b = getAndroidBridge();
  if (b && typeof b.getCoverUrl === 'function') {
    try {
      const u = b.getCoverUrl(trackId);
      if (u) return u;
    } catch (e) {}
  }
  if (b && typeof b.hasCoverEndpoint === 'function') {
    try {
      if (b.hasCoverEndpoint()) return `${NATIVE_STREAM_BASE}/cover?id=${encodeURIComponent(trackId)}`;
    } catch (e) {}
  }
  const legacyBridge = window.AndroidMusicBridge || window.AndroidBridge || null;
  if (hasCapacitorLocalMusicBridge() && !legacyBridge) {
    return defaultSvgCover;
  }
  return hasNativeMusicBridge() ? `${NATIVE_STREAM_BASE}/cover?id=${encodeURIComponent(trackId)}` : defaultSvgCover;
}

function configureLibraryPickerMode() {
  const capNative = hasCapacitorLocalMusicBridge();
  const nativeAvailable = hasNativeMusicBridge();
  const b = getAndroidBridge();
  const btnSaf = document.getElementById('btn-native-saf');
  const btnMs = document.getElementById('btn-native-mediastore');
  const btnDir = document.getElementById('btn-dir-api');
  const btnFbFolder = document.getElementById('btn-fallback-folder');
  const btnFbFiles = document.getElementById('btn-fallback-files');

  if (nativeAvailable) {
    if (btnSaf) btnSaf.style.display = (capNative || (b && typeof b.pickMusicFolder === 'function')) ? 'inline-flex' : 'none';
    if (btnMs) btnMs.style.display = (capNative || (b && (typeof b.scanMediaStore === 'function' || typeof b.scanAllMusic === 'function'))) ? 'inline-flex' : 'none';
    if (btnDir) btnDir.style.display = 'none';
    if (btnFbFolder) btnFbFolder.style.display = 'none';
    if (btnFbFiles) btnFbFiles.style.display = 'none';
  } else {
    if (btnSaf) btnSaf.style.display = 'none';
    if (btnMs) btnMs.style.display = 'none';
    if (btnDir) btnDir.style.display = window.showDirectoryPicker ? 'inline-flex' : 'none';
    if (btnFbFolder) btnFbFolder.style.display = 'inline-flex';
    if (btnFbFiles) btnFbFiles.style.display = 'inline-flex';
  }
}

async function runPaginatedNativeImport(fetchPageFn, options = {}) {
  const silent = !!options.silent;
  const scanScope = options.scanScope || 'all';
  const pageSize = Math.max(50, Math.min(500, Number(options.limit || 200)));
  const state = createNativeIngestSession(scanScope, { silent });
  let offset = 0;
  let pageNum = 0;
  let abortedOrDenied = false;

  while (pageNum < 250) {
    const res = await fetchPageFn(offset, pageSize);
    if (!res || res.cancelled) {
      return { cancelled: true, count: state.nextSongs.length };
    }
    if (res.denied) {
      return { denied: true, count: state.nextSongs.length };
    }
    ingestNativePageIntoSession(res, state);

    const total = Number(res.total || (offset + (Array.isArray(res.tracks) ? res.tracks.length : 0)) || 0);
    const loadedSoFar = state.stats.totalReceived;
    if (!silent) {
      const pct = total > 0 ? Math.min(96, Math.max(15, Math.round((loadedSoFar / total) * 90) + 6)) : 65;
      updateScanProgressUI(
        true,
        total > 0 ? `Đang lập chỉ mục (${loadedSoFar}/${total})...` : `Đang lập chỉ mục (${loadedSoFar} bài)...`,
        pct,
        'Chỉ lưu URI gốc & thông tin nhẹ — không sao chép tệp...'
      );
    }

    if (!res.hasMore) break;
    const nextOff = Number(res.nextOffset);
    if (!isFinite(nextOff) || nextOff <= offset) break;
    offset = nextOff;
    pageNum++;
    await new Promise(r => setTimeout(r, 0));
  }

  if (!abortedOrDenied) {
    await finalizeNativeIngestSession(state, silent);
  }
  return { cancelled: false, denied: false, count: state.nextSongs.length };
}

function requestNativeSafFolder() {
  if (hasCapacitorLocalMusicBridge()) {
    if (isImporting) return true;
    window.isImporting = true;
    updateScanProgressUI(true, 'Đang chọn thư mục SAF...', 15, 'Cấp quyền đọc thư mục nhạc bền vững trên Android...');
    Promise.resolve(window.YMSNative.pickMusicFolder({ limit: 200 }))
      .then(async (firstPage) => {
        if (!firstPage || firstPage.cancelled || !firstPage.success) return;
        const state = createNativeIngestSession('saf', { silent: false });
        ingestNativePageIntoSession(firstPage, state);
        if (firstPage.hasMore && typeof window.YMSNative.scanSafLibraries === 'function') {
          let offset = Number(firstPage.nextOffset || 200);
          let pageNum = 1;
          while (pageNum < 250) {
            const total = Number(firstPage.total || offset);
            const pct = total > 0 ? Math.min(96, Math.round((state.stats.totalReceived / total) * 90) + 6) : 70;
            updateScanProgressUI(true, `Đang lập chỉ mục (${state.stats.totalReceived}/${total})...`, pct, 'Quét phân trang SAF không tải nặng RAM...');
            const nextPage = await window.YMSNative.scanSafLibraries({ offset, limit: 200 });
            if (!nextPage || !nextPage.success) break;
            ingestNativePageIntoSession(nextPage, state);
            if (!nextPage.hasMore || Number(nextPage.nextOffset) <= offset) break;
            offset = Number(nextPage.nextOffset);
            pageNum++;
            await new Promise(r => setTimeout(r, 0));
          }
        }
        await finalizeNativeIngestSession(state, false);
      })
      .catch(() => {
        showToast('Không mở được trình chọn thư mục');
      })
      .finally(() => {
        window.isImporting = false;
        setTimeout(() => updateScanProgressUI(false), 300);
      });
    return true;
  }
  const b = getAndroidBridge();
  if (b && typeof b.pickMusicFolder === 'function') {
    try {
      b.pickMusicFolder();
      return true;
    } catch (e) {
      showToast('Không mở được trình chọn thư mục');
    }
  }
  return false;
}

function requestNativeMusicFiles() {
  if (hasCapacitorLocalMusicBridge() && typeof window.YMSNative.pickMusicFiles === 'function') {
    if (isImporting) return true;
    window.isImporting = true;
    updateScanProgressUI(true, 'Đang mở bộ chọn tệp nhạc...', 25, 'Chọn bài hát từ thiết bị Android...');
    Promise.resolve(window.YMSNative.pickMusicFiles())
      .then(async (res) => {
        if (!res || res.cancelled || !res.success) return;
        await ingestNativeTrackList(res, false, { scanScope: 'saf_file' });
      })
      .catch(() => {
        showToast('Không mở được bộ chọn tệp');
      })
      .finally(() => {
        window.isImporting = false;
        setTimeout(() => updateScanProgressUI(false), 300);
      });
    return true;
  }
  return false;
}

function getBridgeDeclaredDurationUnit(bridge) {
  if (!bridge) return null;
  try {
    if (typeof bridge.getDurationUnit === 'function') {
      const u = String(bridge.getDurationUnit() || '').trim().toLowerCase();
      if (u) return u;
    }
    if (typeof bridge.isDurationInMs === 'function') {
      return bridge.isDurationInMs() ? 'ms' : 's';
    }
    if (typeof bridge.isDurationInMilliseconds === 'function') {
      return bridge.isDurationInMilliseconds() ? 'ms' : 's';
    }
  } catch (e) {}
  return null;
}

function resolveNativeTrackDurationSec(raw, payloadDurationUnit = null, bridgeUnit = null) {
  if (!raw || typeof raw !== 'object') return 0;
  const explicitSec = raw.durationSec ?? raw.durationSeconds;
  if (explicitSec !== undefined && explicitSec !== null && isFinite(Number(explicitSec)) && Number(explicitSec) > 0) {
    return Number(explicitSec);
  }
  const explicitMs = raw.durationMs ?? raw.durationMillis;
  if (explicitMs !== undefined && explicitMs !== null && isFinite(Number(explicitMs)) && Number(explicitMs) > 0) {
    return Number(explicitMs) / 1000;
  }

  const rawDur = Number(raw.duration || 0);
  if (!isFinite(rawDur) || rawDur <= 0) return 0;

  const unitHint = String(raw.durationUnit || payloadDurationUnit || bridgeUnit || '').trim().toLowerCase();
  if (unitHint === 'ms' || unitHint === 'millis' || unitHint === 'millisecond' || unitHint === 'milliseconds') {
    return rawDur / 1000;
  }
  if (unitHint === 's' || unitHint === 'sec' || unitHint === 'secs' || unitHint === 'second' || unitHint === 'seconds') {
    return rawDur;
  }

  if (!Number.isInteger(rawDur)) return rawDur;

  const sizeBytes = Number(raw.size || 0);
  const bitrateKbps = Number(raw.bitrate || 0);
  if (sizeBytes > 0 && bitrateKbps > 0) {
    const estSec = (sizeBytes * 8) / (bitrateKbps * 1000);
    if (estSec > 0.2) {
      const errAsSec = Math.abs(rawDur - estSec);
      const errAsMs = Math.abs((rawDur / 1000) - estSec);
      return errAsMs < errAsSec ? (rawDur / 1000) : rawDur;
    }
  }

  return rawDur > 36000 ? rawDur / 1000 : rawDur;
}

function buildPhysicalTrackSignature(track) {
  if (!track) return '';
  const fname = String(track.fileName || '').trim().toLowerCase();
  const size = Number(track.size || 0);
  if (fname && size > 0) return `${fname}::${size}`;
  const folder = String(track.folder || '').trim().toLowerCase();
  const dur = Math.round(Number(track.duration || 0));
  if (fname) return `meta::${folder}::${fname}::${dur}`;
  return String(track.key || track.uri || '');
}

function normalizeNativeTrackItem(raw, idx, payloadDurationUnit = null, bridgeUnit = null, scanHints = null) {
  const uri = String(raw.uri || raw.contentUri || raw.path || '');
  const fileName = raw.fileName || raw.displayName || uri.split('/').pop() || `track_${idx}.mp3`;
  const trackKey = uri || raw.key || `${raw.folder || 'SAF'}/${fileName}`;
  const c = customMetaDb[trackKey] || customMetaDb[fileName] || customMetaDb[uri] || {};
  const ext = (raw.format || fileName.split('.').pop() || 'AUDIO').toUpperCase();
  const trackId = String(raw.id || uri || fileName);
  const durationSec = resolveNativeTrackDurationSec(raw, payloadDurationUnit, bridgeUnit);
  const folderName = raw.folder || raw.bucketDisplayName || (uri.startsWith('content://media/') ? 'MediaStore' : 'Thư mục SAF');
  const folderPath = raw.folderPath || raw.relativePath || raw.bucketPath || folderName;
  const incomingLrc = raw.lrcText || raw.lyrics || null;
  const lrcUri = raw.lrcUri ? String(raw.lrcUri) : null;
  const rawAlbumClean = sanitizeMetadataField(raw.album, 'album');
  const resolved = resolveTrackMetadataFromSources({
    fileName,
    folderName,
    folderPath,
    embeddedTitle: raw.title,
    embeddedArtist: raw.artist,
    embeddedAlbum: rawAlbumClean,
    embeddedGenre: raw.genre,
    trackNo: raw.trackNo,
    customMeta: c,
    batchHints: scanHints && scanHints.batchHints ? scanHints.batchHints : null,
    knownArtists: scanHints && scanHints.knownArtists ? scanHints.knownArtists : null
  });
  const hasNativeMeta = !!(
    durationSec > 0 &&
    (resolved.titleSource === 'tag' || resolved.titleSource === 'custom') &&
    (resolved.artistSource === 'tag' || resolved.artistSource === 'custom') &&
    rawAlbumClean
  );
  const albumId = Number(raw.albumId || 0);
  const coverUri = raw.coverUri ? String(raw.coverUri) : null;
  const coverSource = raw.coverSource ? String(raw.coverSource) : (coverUri ? 'folder' : null);

  return {
    id: idx,
    key: trackKey,
    uri: uri,
    sourceType: raw.sourceType || (uri.startsWith('content://media/') ? 'mediastore' : 'saf'),
    path: uri || raw.path || fileName,
    folderPath: folderPath,
    size: Number(raw.size || 0),
    lastModified: Number(raw.lastModified || raw.dateModified || 0),
    addedAt: Number(raw.addedAt || raw.lastModified || Date.now()),
    format: ext,
    sampleRate: Number(raw.sampleRate || 44100),
    bitrate: Number(raw.bitrate || 0),
    bitDepth: Number(raw.bitDepth || 0),
    duration: durationSec,
    title: resolved.title,
    artist: resolved.artist,
    album: resolved.album,
    genre: resolved.genre,
    titleSource: resolved.titleSource,
    artistSource: resolved.artistSource,
    metaVer: YMS_META_SCANNER_VERSION,
    year: raw.year || null,
    trackNo: Number(resolved.trackNo || 0),
    folder: folderName,
    fileName: fileName,
    missing: false,
    albumId: isFinite(albumId) && albumId > 0 ? albumId : 0,
    coverUri: coverUri,
    coverSource: coverSource,
    coverFp: raw.coverFp || null,
    coverUrl: resolveNativeCoverUrl(raw, trackId),
    lrcUri: lrcUri,
    hasLrc: !!(incomingLrc || raw.hasLrc || lrcUri),
    lrcText: incomingLrc,
    _nativeMetaHydrated: hasNativeMeta
  };
}

function createNativeIngestSession(scanScope = 'all', options = {}) {
  const bridge = getAndroidBridge();
  const bridgeUnit = getBridgeDeclaredDurationUnit(bridge);
  const existingScopedNative = allSongs.filter(s => {
    if (!s || !s.uri) return false;
    if (scanScope === 'all') return true;
    return s.sourceType === scanScope;
  });
  const keptOtherTracks = allSongs.filter(s => {
    if (!s) return false;
    if (!s.uri) return true;
    if (scanScope === 'all') return false;
    return s.sourceType !== scanScope;
  });
  const existingByKey = new Map(allSongs.map(s => [s.key, s]));
  const activeKeys = new Set();
  const seenSignatures = new Map();
  keptOtherTracks.forEach(s => {
    const sig = buildPhysicalTrackSignature(s);
    if (sig) seenSignatures.set(sig, s);
  });
  return {
    scanScope,
    bridge,
    bridgeUnit,
    forceRefreshFolderCovers: options && options.silent === false,
    playingCoverChanged: false,
    existingScopedNative,
    keptOtherTracks,
    existingByKey,
    activeKeys,
    seenSignatures,
    nextSongs: [],
    stats: { added: 0, updated: 0, skippedDup: 0, missingChanged: 0, totalReceived: 0 },
    playingSongKey: (curIndex >= 0 && allSongs[curIndex]) ? allSongs[curIndex].key : null,
    playingSongSig: (curIndex >= 0 && allSongs[curIndex]) ? buildPhysicalTrackSignature(allSongs[curIndex]) : null
  };
}

function ingestNativePageIntoSession(rawPayload, state) {
  let rawList = null;
  let payloadDurationUnit = null;
  if (Array.isArray(rawPayload)) {
    rawList = rawPayload;
  } else if (rawPayload && typeof rawPayload === 'object') {
    payloadDurationUnit = rawPayload.durationUnit || rawPayload.unit || null;
    rawList = Array.isArray(rawPayload.tracks) ? rawPayload.tracks
      : (Array.isArray(rawPayload.items) ? rawPayload.items
        : (Array.isArray(rawPayload.list) ? rawPayload.list : null));
  }
  if (!Array.isArray(rawList) || !rawList.length) return;

  const toPersist = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || (!item.uri && !item.key)) continue;
    state.stats.totalReceived++;
    const orderIdx = state.nextSongs.length;
    const normalized = normalizeNativeTrackItem(item, orderIdx, payloadDurationUnit, state.bridgeUnit);
    if (state.activeKeys.has(normalized.key)) {
      state.stats.skippedDup++;
      continue;
    }

    const sig = buildPhysicalTrackSignature(normalized);
    if (sig && state.seenSignatures.has(sig)) {
      const existingWinner = state.seenSignatures.get(sig);
      if (existingWinner) {
        if ((!existingWinner.duration || existingWinner.duration <= 0) && normalized.duration > 0) existingWinner.duration = normalized.duration;
        if (!existingWinner.bitrate && normalized.bitrate) existingWinner.bitrate = normalized.bitrate;
        if ((!existingWinner.albumId || existingWinner.albumId <= 0) && normalized.albumId > 0) existingWinner.albumId = normalized.albumId;
        if (!existingWinner.coverUri && normalized.coverUri) existingWinner.coverUri = normalized.coverUri;
        if (!existingWinner.coverSource && normalized.coverSource) existingWinner.coverSource = normalized.coverSource;
        if (!existingWinner.coverFp && normalized.coverFp) existingWinner.coverFp = normalized.coverFp;
        if (isDefaultCover(existingWinner.coverUrl) && normalized.coverUrl && !isDefaultCover(normalized.coverUrl)) {
          existingWinner.coverUrl = normalized.coverUrl;
        }
        if (!existingWinner.lrcUri && normalized.lrcUri) {
          existingWinner.lrcUri = normalized.lrcUri;
          existingWinner.hasLrc = true;
        }
        if (!existingWinner.hasLrc && normalized.hasLrc) {
          existingWinner.hasLrc = true;
        }
      }
      state.stats.skippedDup++;
      continue;
    }

    state.activeKeys.add(normalized.key);
    if (sig) state.seenSignatures.set(sig, normalized);

    const prev = state.existingByKey.get(normalized.key);
    if (prev) {
      const custom = customMetaDb[normalized.key] || customMetaDb[normalized.fileName] || customMetaDb[normalized.uri] || {};
      const prevAlbumId = Number(prev.albumId || 0);
      const prevCoverUri = prev.coverUri || null;
      if ((!normalized.albumId || normalized.albumId <= 0) && prevAlbumId > 0) {
        normalized.albumId = prevAlbumId;
      }
      if (!normalized.coverUri && prevCoverUri) {
        normalized.coverUri = prevCoverUri;
      }
      const fileChanged = (
        prev.size !== normalized.size ||
        prev.lastModified !== normalized.lastModified ||
        prev.uri !== normalized.uri
      );
      const coverRefChanged = (
        prevCoverUri !== (normalized.coverUri || null) ||
        (normalized.albumId > 0 && prevAlbumId > 0 && prevAlbumId !== normalized.albumId)
      );
      const prevWasFolderCover = (
        prev.coverSource === 'folder' ||
        (prev.coverFp && String(prev.coverFp).startsWith('native_fld_'))
      );
      const invalidateCover = fileChanged || coverRefChanged || (!!state.forceRefreshFolderCovers && prevWasFolderCover);

      normalized.addedAt = prev.addedAt || normalized.addedAt;
      if (invalidateCover) {
        if (normalized.coverFp && normalized.coverFp === prev.coverFp) normalized.coverFp = null;
        if (!normalized.coverFp) normalized.coverUrl = defaultSvgCover;
        normalized._nativeCoverChecked = false;
        if (state.playingSongKey && state.playingSongKey === normalized.key) {
          state.playingCoverChanged = true;
        }
      } else {
        normalized.coverFp = normalized.coverFp || prev.coverFp || null;
        normalized.coverSource = normalized.coverSource || prev.coverSource || null;
        normalized._nativeCoverChecked = !!prev._nativeCoverChecked;
        if (isDefaultCover(normalized.coverUrl) && prev.coverUrl && !isDefaultCover(prev.coverUrl) && (!prev.coverUrl.startsWith('blob:') || activeCoverUrls.has(prev.coverUrl))) {
          normalized.coverUrl = prev.coverUrl;
        }
      }

      // Preserve reliably hydrated tags when re-scanning directory index
      const prevHydratedFresh = !!(prev._nativeMetaHydrated && (prev.metaVer || 0) >= YMS_META_SCANNER_VERSION);
      if (prevHydratedFresh && !normalized._nativeMetaHydrated && !fileChanged) {
        normalized.title = custom.title || prev.title || normalized.title;
        normalized.artist = custom.artist || prev.artist || normalized.artist;
        normalized.album = custom.album || prev.album || normalized.album;
        normalized.genre = custom.genre || prev.genre || normalized.genre;
        normalized.titleSource = custom.title ? 'custom' : (prev.titleSource || normalized.titleSource);
        normalized.artistSource = custom.artist ? 'custom' : (prev.artistSource || normalized.artistSource);
        normalized.year = prev.year || normalized.year;
        normalized.trackNo = prev.trackNo || normalized.trackNo;
        if (!normalized.duration && prev.duration > 0) normalized.duration = prev.duration;
        if (!normalized.bitrate && prev.bitrate > 0) normalized.bitrate = prev.bitrate;
        if (prev.sampleRate > 0) normalized.sampleRate = prev.sampleRate;
        normalized._nativeMetaHydrated = true;
      } else if (!fileChanged && (prev.metaVer || 0) < YMS_META_SCANNER_VERSION && !custom.title && !custom.artist) {
        normalized._nativeMetaHydrated = false;
      }
      normalized.lrcUri = normalized.lrcUri || prev.lrcUri || null;
      const hadLrc = !!(normalized.lrcText || normalized.lrcUri || prev.hasLrc || prev.lrcText);
      normalized.hasLrc = hadLrc;
      const inlineLrc = normalized.lrcText || prev.lrcText || null;
      const wasMissing = !!prev.missing;
      if (wasMissing) state.stats.missingChanged++;

      const textMetaChanged = (
        prev.title !== normalized.title ||
        prev.artist !== normalized.artist ||
        prev.album !== normalized.album ||
        prev.genre !== normalized.genre ||
        (prev.metaVer || 0) !== (normalized.metaVer || 0)
      );
      const metaChanged = (
        fileChanged ||
        coverRefChanged ||
        invalidateCover ||
        textMetaChanged ||
        prev.lrcUri !== normalized.lrcUri ||
        wasMissing ||
        (normalized.duration > 0 && Math.abs((prev.duration || 0) - normalized.duration) > 1.5) ||
        !!normalized.lrcText
      );
      if (metaChanged) {
        state.stats.updated++;
        toPersist.push({
          ...normalized,
          lrcText: inlineLrc,
          _preserveExistingLrc: !inlineLrc && hadLrc,
          order: orderIdx,
          _newThumbBlob: null
        });
      }
      normalized.lrcText = null;
    } else {
      state.stats.added++;
      toPersist.push({
        ...normalized,
        order: orderIdx,
        _newThumbBlob: null
      });
      normalized.lrcText = null;
    }
    state.nextSongs.push(normalized);
  }
  if (toPersist.length) persistSongMetaBatch(toPersist);
}

async function finalizeNativeIngestSession(state, silent = false) {
  if (state.stats.totalReceived === 0 && state.existingScopedNative.length > 0) {
    let hasPerm = true;
    if (hasCapacitorLocalMusicBridge() && typeof window.YMSNative.hasPersistedMusicAccess === 'function') {
      try {
        const pRes = await window.YMSNative.hasPersistedMusicAccess();
        hasPerm = !!(pRes && pRes.granted);
      } catch (e) {}
    } else if (state.bridge && typeof state.bridge.hasPersistedAccess === 'function') {
      try { hasPerm = !!state.bridge.hasPersistedAccess(); } catch (e) {}
    }
    if (silent || !hasPerm) {
      if (!hasPerm && typeof setLibraryPermissionWarning === 'function') {
        setLibraryPermissionWarning(true);
      }
      return;
    }
    const marked = [];
    state.existingScopedNative.forEach(s => {
      if (!s.missing) {
        s.missing = true;
        marked.push({ ...s, order: s.id, _newThumbBlob: null, _preserveExistingLrc: true });
      }
    });
    if (marked.length) persistSongMetaBatch(marked);
    markLibraryStatsDirty();
    updateMissingFilesBanner();
    updateLibraryStatsBar(true);
    renderLibraryView();
    showToast('Không có tệp nhạc mới — giữ chỉ mục cũ');
    return;
  }

  const removedKeys = [];
  for (const prev of state.existingScopedNative) {
    if (!state.activeKeys.has(prev.key)) {
      removedKeys.push(prev.key);
    }
  }

  window.allSongs = [...state.nextSongs, ...state.keptOtherTracks];
  allSongs.forEach((s, idx) => { s.id = idx; });

  reconcileLibraryFilenameMetadata(state.nextSongs);

  if (state.playingSongKey) {
    let nextCur = allSongs.findIndex(s => s.key === state.playingSongKey);
    if (nextCur === -1 && state.playingSongSig) {
      nextCur = allSongs.findIndex(s => buildPhysicalTrackSignature(s) === state.playingSongSig);
    }
    window.curIndex = nextCur;
  }

  if (removedKeys.length) deleteSongMetaKeys(removedKeys);

  markLibraryStatsDirty();
  setLibraryPermissionWarning(false);
  updateMissingFilesBanner();

  const hasVisibleChanges = state.stats.added > 0 || state.stats.updated > 0 || removedKeys.length > 0 || state.stats.missingChanged > 0;
  if (hasVisibleChanges || !silent) {
    updateLibraryStatsBar(true);
    renderLibraryView();
  }
  if (typeof tryRestorePersistedPlaybackState === 'function') {
    tryRestorePersistedPlaybackState();
  }
  if (state.playingCoverChanged && window.curIndex >= 0 && allSongs[window.curIndex]) {
    const playingSong = allSongs[window.curIndex];
    if (typeof clearNativeHqCoverCacheForSong === 'function') {
      clearNativeHqCoverCacheForSong(playingSong);
    }
    const applyCoverToPlayer = (coverSrc, isHq) => {
      if (!coverSrc || isDefaultCover(coverSrc) || allSongs[window.curIndex] !== playingSong) return;
      if (!isHq && window.activeHqCoverBlobUrl) return;
      if (isHq) {
        if (window.activeHqCoverBlobUrl && String(window.activeHqCoverBlobUrl).startsWith('blob:')) {
          try { URL.revokeObjectURL(window.activeHqCoverBlobUrl); } catch (e) {}
        }
        window.activeHqCoverBlobUrl = coverSrc;
      }
      const pKey = typeof getSongPrimaryKey === 'function' ? getSongPrimaryKey(playingSong) : (playingSong.key || playingSong.fileName || playingSong.uri);
      if (typeof applyActivePlayerCover === 'function') {
        applyActivePlayerCover(coverSrc, pKey, { quality: isHq ? 2 : 1, applyTheme: true });
      } else {
        const playerArtImg = document.getElementById('art-img');
        const miniArt = document.getElementById('mini-art');
        const lrcHeaderArt = document.getElementById('lrc-header-art');
        if (playerArtImg && playerArtImg.src !== coverSrc) playerArtImg.src = coverSrc;
        if (typeof setBackdropCover === 'function') setBackdropCover(coverSrc);
        else {
          const bgBlurEl = document.getElementById('bg-blur');
          if (bgBlurEl && bgBlurEl.src !== coverSrc) bgBlurEl.src = coverSrc;
        }
        if (miniArt && miniArt.src !== coverSrc) miniArt.src = coverSrc;
        if (lrcHeaderArt && lrcHeaderArt.src !== coverSrc) lrcHeaderArt.src = coverSrc;
        if (typeof applyDynamicTheme === 'function' && playerArtImg) applyDynamicTheme(playerArtImg);
      }
      if (typeof syncWebViewMediaSession === 'function') syncWebViewMediaSession(isAppPlayingNow(), true);
    };
    if (typeof ensureSongCoverLoaded === 'function') {
      ensureSongCoverLoaded(playingSong, { forceRefresh: true, maxDim: 512 }).then((freshCover) => {
        applyCoverToPlayer(freshCover, false);
      });
    }
    if (playingSong.uri && typeof ensureNativeHqCoverDataUrlForSong === 'function') {
      ensureNativeHqCoverDataUrlForSong(playingSong, { forceRefresh: true, maxDim: 1024 }).then((hqCover) => {
        if (hqCover && hqCover.startsWith('data:image/')) {
          applyCoverToPlayer(hqCover, true);
        }
      });
    }
  }

  if (!silent) {
    showToast(`Đồng bộ ${state.nextSongs.length} bài (+${state.stats.added}${removedKeys.length ? `, -${removedKeys.length}` : ''}${state.stats.skippedDup ? `, ${state.stats.skippedDup} trùng` : ''})`);
  }

  scheduleNativeMetadataBatchHydration();
}

async function ingestNativeTrackList(rawPayload, silent = false, options = {}) {
  if (!rawPayload) return;
  const scanScope = options.scanScope || 'all';
  const state = createNativeIngestSession(scanScope, { silent });
  ingestNativePageIntoSession(rawPayload, state);
  if (!Array.isArray(rawPayload) && typeof rawPayload === 'object' &&
    !Array.isArray(rawPayload.tracks) && !Array.isArray(rawPayload.items) && !Array.isArray(rawPayload.list)) {
    return;
  }
  await finalizeNativeIngestSession(state, silent);
}

function getKnownLibraryArtistsSet(songsList = allSongs) {
  const known = new Set();
  if (!Array.isArray(songsList)) return known;
  for (let i = 0; i < songsList.length; i++) {
    const s = songsList[i];
    if (!s || !s.artist) continue;
    if (s.artistSource !== 'tag' && s.artistSource !== 'custom') continue;
    const clean = sanitizeMetadataField(s.artist, 'artist');
    if (clean) {
      const k = normalizeMetaCompareKey(clean);
      if (k) known.add(k);
    }
  }
  return known;
}

function reconcileLibraryFilenameMetadata(targetSongs = allSongs, extraPersistBucket = null) {
  if (!Array.isArray(targetSongs) || !targetSongs.length) return 0;
  const knownArtists = getKnownLibraryArtistsSet(allSongs);
  const batchHints = buildFilenameBatchHints(targetSongs, knownArtists);
  const toSave = [];

  for (let i = 0; i < targetSongs.length; i++) {
    const song = targetSongs[i];
    if (!song || !song.fileName) continue;
    const custom = customMetaDb[song.key] || customMetaDb[song.fileName] || customMetaDb[song.uri] || {};
    if (custom.artist && custom.title) continue;
    if (song.artistSource === 'tag' || song.artistSource === 'custom') continue;

    const resolved = resolveTrackMetadataFromSources({
      fileName: song.fileName,
      folderName: song.folder || '',
      folderPath: song.folderPath || song.folder || '',
      embeddedTitle: song.titleSource === 'tag' ? song.title : null,
      embeddedTitleIsFilenameFallback: song.titleSource !== 'tag',
      embeddedArtist: null,
      embeddedAlbum: song.album && song.album !== song.folder ? song.album : null,
      embeddedGenre: song.genre && song.genre !== 'Chưa phân loại' ? song.genre : null,
      trackNo: song.trackNo,
      customMeta: custom,
      batchHints,
      knownArtists
    });

    let changed = false;
    if (!custom.title && song.titleSource !== 'tag' && resolved.title && resolved.title !== song.title) {
      song.title = resolved.title;
      song.titleSource = resolved.titleSource;
      changed = true;
    }
    if (!custom.artist && resolved.artist && resolved.artist !== song.artist) {
      song.artist = resolved.artist;
      song.artistSource = resolved.artistSource;
      changed = true;
    }
    if (!song.metaVer || song.metaVer < YMS_META_SCANNER_VERSION) {
      if (resolved.artistSource === 'filename' || changed) {
        song.metaVer = YMS_META_SCANNER_VERSION;
      }
    }
    if (changed) {
      toSave.push({
        ...song,
        order: song.id,
        _newThumbBlob: null,
        _preserveExistingLrc: !!song.hasLrc && !song.lrcText
      });
    }
  }

  if (toSave.length) {
    if (Array.isArray(extraPersistBucket)) {
      extraPersistBucket.push(...toSave);
    } else {
      persistSongMetaBatch(toSave);
    }
  }
  return toSave.length;
}
window.reconcileLibraryFilenameMetadata = reconcileLibraryFilenameMetadata;

function reconcileAndRepairLegacyLibraryMetadata() {
  if (!Array.isArray(allSongs) || !allSongs.length) return 0;
  const knownArtists = getKnownLibraryArtistsSet(allSongs);
  const batchHints = buildFilenameBatchHints(allSongs, knownArtists);
  const repaired = [];

  for (let i = 0; i < allSongs.length; i++) {
    const song = allSongs[i];
    if (!song || !song.fileName) continue;
    if ((song.metaVer || 0) >= YMS_META_SCANNER_VERSION) continue;

    const custom = customMetaDb[song.key] || customMetaDb[song.fileName] || customMetaDb[song.uri] || {};
    let changed = false;

    const cleanArtist = sanitizeMetadataField(song.artist, 'artist');
    if (!custom.artist && song.artist && !cleanArtist) {
      song.artist = 'Nghệ sĩ chưa biết';
      song.artistSource = 'none';
      changed = true;
    }

    const stripped = stripFilenameToBase(song.fileName);
    const parts = stripped.base.split(/\s+[-–—]\s+/).map(p => p.trim()).filter(Boolean);
    if (!custom.artist && !custom.title && parts.length >= 2) {
      const legacyLeft = parts[0];
      const legacyRight = parts.slice(1).join(' - ').trim();
      const artistMatchedLeft = normalizeMetaCompareKey(song.artist) === normalizeMetaCompareKey(legacyLeft);
      const titleMatchedRight = normalizeMetaCompareKey(song.title) === normalizeMetaCompareKey(legacyRight);
      const titleMatchedFullStem = normalizeMetaCompareKey(song.title) === normalizeMetaCompareKey(stripped.rawStem) ||
        normalizeMetaCompareKey(song.title) === normalizeMetaCompareKey(stripped.base);
      const isRightQualifier = isVersionOrQualifierSegment(legacyRight);

      const smart = parseSmartFilename(song.fileName, {
        folderName: song.folder || '',
        folderPath: song.folderPath || song.folder || '',
        batchHints,
        knownArtists
      });
      const hasConfidentOppositeFlip = !!(
        titleMatchedRight &&
        smart &&
        smart.artist &&
        smart.artistConfidence !== 'ambiguous' &&
        smart.artistConfidence !== 'none' &&
        normalizeMetaCompareKey(smart.artist) !== normalizeMetaCompareKey(song.artist)
      );

      if (artistMatchedLeft && (titleMatchedFullStem || (titleMatchedRight && (isRightQualifier || hasConfidentOppositeFlip)))) {
        song.title = smart.title || stripped.base;
        song.artist = smart.artist || 'Nghệ sĩ chưa biết';
        song.titleSource = 'filename';
        song.artistSource = smart.artist ? 'filename' : 'none';
        if (!song.uri) song.metaVer = YMS_META_SCANNER_VERSION;
        changed = true;
      }
    }

    if (changed) {
      repaired.push({
        ...song,
        order: song.id,
        _newThumbBlob: null,
        _preserveExistingLrc: !!song.hasLrc && !song.lrcText
      });
    }
  }

  if (repaired.length) {
    persistSongMetaBatch(repaired);
  }
  return repaired.length;
}
window.reconcileAndRepairLegacyLibraryMetadata = reconcileAndRepairLegacyLibraryMetadata;

function applyNativeTrackMetadataToSong(song, meta) {
  if (!song || !meta) return false;
  const custom = customMetaDb[song.key] || customMetaDb[song.fileName] || customMetaDb[song.uri] || {};
  const metaTitle = sanitizeMetadataField(meta.title, 'title');
  const metaArtist = sanitizeMetadataField(meta.artist || meta.albumArtist, 'artist');
  const metaAlbum = sanitizeMetadataField(meta.album, 'album');
  const metaGenre = sanitizeMetadataField(meta.genre, 'genre');
  const knownArtists = getKnownLibraryArtistsSet(allSongs);
  let updated = false;

  if (!custom.title && metaTitle) {
    if (song.titleSource !== 'tag' || song.title !== metaTitle) {
      song.title = metaTitle;
      song.titleSource = 'tag';
      updated = true;
    }
  }

  if (!custom.artist) {
    if (metaArtist) {
      if (song.artistSource !== 'tag' || song.artist !== metaArtist) {
        song.artist = metaArtist;
        song.artistSource = 'tag';
        updated = true;
      }
    } else if (metaTitle) {
      const inferred = parseSmartFilename(song.fileName, {
        embeddedTitle: metaTitle,
        embeddedTitleIsFilenameFallback: false,
        folderName: song.folder || '',
        folderPath: song.folderPath || song.folder || '',
        knownArtists
      });
      if (inferred.artist && song.artist !== inferred.artist) {
        song.artist = inferred.artist;
        song.artistSource = 'filename';
        updated = true;
      } else if (!inferred.artist && song.artistSource !== 'tag' && song.artist !== 'Nghệ sĩ chưa biết') {
        // Clear old naive filename guess when file actually has no embedded artist tag
        const stripped = stripFilenameToBase(song.fileName);
        const parts = stripped.base.split(/\s+[-–—]\s+/).map(p => p.trim()).filter(Boolean);
        if (parts.length >= 2 && normalizeMetaCompareKey(song.artist) === normalizeMetaCompareKey(parts[0]) &&
            normalizeMetaCompareKey(metaTitle) === normalizeMetaCompareKey(parts[0])) {
          song.artist = 'Nghệ sĩ chưa biết';
          song.artistSource = 'none';
          updated = true;
        }
      }
    }
  }

  if (!custom.album && metaAlbum && (!song.album || song.album === song.folder || song.album === 'Album chưa biết')) {
    song.album = metaAlbum;
    updated = true;
  }
  if (!custom.genre && metaGenre && (!song.genre || song.genre === 'Chưa phân loại')) {
    song.genre = metaGenre;
    updated = true;
  }
  if (meta.year && !song.year) { song.year = String(meta.year); updated = true; }
  if (meta.trackNo > 0 && !song.trackNo) { song.trackNo = Number(meta.trackNo); updated = true; }
  if (meta.durationMs > 0 && (!song.duration || Math.abs(song.duration - (meta.durationMs / 1000)) > 1)) {
    song.duration = meta.durationMs / 1000;
    updated = true;
  }
  if (meta.bitrate > 0 && !song.bitrate) { song.bitrate = Number(meta.bitrate); updated = true; }
  if (meta.sampleRate > 0 && song.sampleRate !== Number(meta.sampleRate)) { song.sampleRate = Number(meta.sampleRate); updated = true; }
  if (meta.bitDepth > 0 && !song.bitDepth) { song.bitDepth = Number(meta.bitDepth); updated = true; }

  song._nativeMetaHydrated = true;
  song.metaVer = YMS_META_SCANNER_VERSION;
  return updated;
}

const pendingNativeMetaHydration = new Map();
async function hydrateNativeTrackMetadataLazy(song) {
  if (!song || !song.uri || !String(song.uri).startsWith('content://')) return null;
  if (!hasCapacitorLocalMusicBridge() || typeof window.YMSNative.getTrackMetadata !== 'function') return null;
  const key = song.key || song.uri;
  if (pendingNativeMetaHydration.has(key)) {
    return pendingNativeMetaHydration.get(key);
  }
  const promise = (async () => {
    try {
      const meta = await window.YMSNative.getTrackMetadata({ uri: song.uri });
      if (!meta || meta.available === false) return null;
      const updated = applyNativeTrackMetadataToSong(song, meta);
      persistSongMetaBatch([{ ...song, order: song.id, _newThumbBlob: null, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);
      if (updated) {
        markLibraryStatsDirty();
      }
      return { updated, song };
    } catch (e) {
      return null;
    } finally {
      pendingNativeMetaHydration.delete(key);
    }
  })();
  pendingNativeMetaHydration.set(key, promise);
  return promise;
}
window.hydrateNativeTrackMetadataLazy = hydrateNativeTrackMetadataLazy;

function patchVisibleLocalSongCards(songsSubset) {
  const box = getLibDomRef('song-list');
  if (!box || !Array.isArray(songsSubset) || !songsSubset.length) return;
  const byId = new Map();
  for (let i = 0; i < songsSubset.length; i++) {
    const s = songsSubset[i];
    if (s && s.id !== undefined) byId.set(String(s.id), s);
  }
  const cards = box.querySelectorAll('.song-card[data-song-id]');
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const song = byId.get(card.dataset.songId || '');
    if (!song) continue;
    const titleEl = card.querySelector('.song-card-title');
    if (titleEl && titleEl.textContent !== song.title) titleEl.textContent = song.title;
    const subEl = card.querySelector('.song-card-sub');
    if (subEl) {
      const durLabel = song.duration > 0 ? ` • ${fmtTime(song.duration)}` : '';
      const fmtClass = song.missing ? 'song-fmt-pill missing-pill' : (isHiResSong(song) ? 'song-fmt-pill hires' : 'song-fmt-pill');
      const fmtText = song.missing ? 'MẤT TỆP' : formatAudioSpecShort(song);
      const nextSubHtml = `<span class="${fmtClass}">${escapeHtml(fmtText)}</span><span>${escapeHtml(song.artist)}${durLabel}</span>`;
      if (subEl._lastSubHtml !== nextSubHtml) {
        subEl._lastSubHtml = nextSubHtml;
        subEl.innerHTML = nextSubHtml;
      }
    }
  }
}

let _nativeBatchHydrationToken = 0;
async function scheduleNativeMetadataBatchHydration() {
  if (!hasCapacitorLocalMusicBridge()) return;
  const hasBatch = typeof window.YMSNative.getTrackMetadataBatch === 'function';
  const hasSingle = typeof window.YMSNative.getTrackMetadata === 'function';
  if (!hasBatch && !hasSingle) return;
  if (!Array.isArray(allSongs) || !allSongs.length) return;

  const myToken = ++_nativeBatchHydrationToken;
  const targets = allSongs.filter(s =>
    s && s.uri && String(s.uri).startsWith('content://') &&
    (!s._nativeMetaHydrated || (s.metaVer || 0) < YMS_META_SCANNER_VERSION)
  );
  if (!targets.length) return;

  const BATCH_SIZE = 10;
  let dirtySinceRender = false;
  let batchesDone = 0;

  // Brief cold-start yield so initial UI render and permission dialogs stay unobstructed.
  await new Promise(r => setTimeout(r, 900));
  if (myToken !== _nativeBatchHydrationToken || isImporting) return;

  for (let start = 0; start < targets.length; start += BATCH_SIZE) {
    if (myToken !== _nativeBatchHydrationToken || isImporting) return;
    const chunk = targets.slice(start, start + BATCH_SIZE);
    const uris = chunk.map(s => s.uri);
    const toPersist = [];

    try {
      let items = null;
      if (hasBatch) {
        const res = await window.YMSNative.getTrackMetadataBatch({ uris });
        if (myToken !== _nativeBatchHydrationToken) return;
        if (res && res.success && Array.isArray(res.items)) {
          items = res.items;
        }
      }
      if (!items && hasSingle) {
        items = [];
        for (let j = 0; j < chunk.length; j++) {
          if (myToken !== _nativeBatchHydrationToken) return;
          const singleRes = await window.YMSNative.getTrackMetadata({ uri: chunk[j].uri });
          items.push(singleRes || { uri: chunk[j].uri, success: false });
        }
      }

      if (Array.isArray(items)) {
        const byUri = new Map();
        for (let k = 0; k < items.length; k++) {
          if (items[k] && items[k].uri) byUri.set(items[k].uri, items[k]);
        }
        for (let j = 0; j < chunk.length; j++) {
          const song = chunk[j];
          const meta = byUri.get(song.uri) || items[j];
          if (meta && meta.available !== false) {
            const changed = applyNativeTrackMetadataToSong(song, meta);
            if (changed) dirtySinceRender = true;
            toPersist.push({
              ...song,
              order: song.id,
              _newThumbBlob: null,
              _preserveExistingLrc: !!song.hasLrc && !song.lrcText
            });
          }
        }
      }
    } catch (e) {}

    if (toPersist.length) {
      persistSongMetaBatch(toPersist);
    }

    batchesDone++;
    if (dirtySinceRender && (batchesDone % 3 === 0 || start + BATCH_SIZE >= targets.length)) {
      dirtySinceRender = false;
      markLibraryStatsDirty();
      updateLibraryStatsBar();
      const onFoldersTab = !!getLibDomRef('tab-folders')?.classList.contains('active');
      if (onFoldersTab) {
        if (currentLibCategory === 'songs' || activeLibGroupDetail) {
          patchVisibleLocalSongCards(chunk);
        } else {
          renderLibraryView();
        }
      } else {
        window._libViewDirty = true;
      }
      if (typeof curIndex === 'number' && curIndex >= 0 && allSongs[curIndex]) {
        const curSong = allSongs[curIndex];
        if (chunk.includes(curSong)) {
          if (typeof checkTitleMarquee === 'function') checkTitleMarquee(curSong.title);
          const artistAlbum = curSong.album && curSong.album !== curSong.folder ? `${curSong.artist} - ${curSong.album}` : curSong.artist;
          const artistEl = document.getElementById('artist');
          const miniArtistEl = document.getElementById('mini-artist');
          const hvTitleEl = document.getElementById('hv-title');
          const hvArtistEl = document.getElementById('hv-artist');
          const curvedLabelEl = document.getElementById('vinyl-curved-label');
          if (artistEl && artistEl.innerText !== artistAlbum) artistEl.innerText = artistAlbum;
          if (miniArtistEl && miniArtistEl.innerText !== curSong.artist) miniArtistEl.innerText = curSong.artist;
          if (hvTitleEl && hvTitleEl.innerText !== curSong.title) hvTitleEl.innerText = curSong.title;
          if (hvArtistEl && hvArtistEl.innerText !== curSong.artist) hvArtistEl.innerText = curSong.artist;
          if (curvedLabelEl) {
            const phrase = `${String(curSong.artist || '').toUpperCase()} • ${String(curSong.title || '').toUpperCase()} • `;
            const nextLabel = (phrase.repeat(5)).slice(0, 88);
            if (curvedLabelEl.textContent !== nextLabel) curvedLabelEl.textContent = nextLabel;
          }
          if (typeof updateLyricsHeaderInfo === 'function') updateLyricsHeaderInfo(curSong.title, artistAlbum);
        }
      }
    }

    await new Promise(r => setTimeout(r, 120));
  }

  if (myToken === _nativeBatchHydrationToken) {
    const postReconciled = reconcileLibraryFilenameMetadata(allSongs);
    if (postReconciled > 0 || dirtySinceRender) {
      markLibraryStatsDirty();
      updateLibraryStatsBar(true);
      const onFoldersTab = !!getLibDomRef('tab-folders')?.classList.contains('active');
      if (onFoldersTab) {
        if (!postReconciled && (currentLibCategory === 'songs' || activeLibGroupDetail)) {
          patchVisibleLocalSongCards(targets);
        } else {
          renderLibraryView();
        }
      } else {
        window._libViewDirty = true;
      }
    }
  }
}
window.scheduleNativeMetadataBatchHydration = scheduleNativeMetadataBatchHydration;

async function scanNativeMediaStore(silent = false) {
  const capNative = hasCapacitorLocalMusicBridge();
  const b = getAndroidBridge();
  if (!b && !capNative) return false;
  if (isImporting) return true;
  window.isImporting = true;
  if (!silent) updateScanProgressUI(true, 'Đang quét MediaStore...', 25, 'Truy xuất trực tiếp URI âm thanh từ thiết bị...');
  try {
    if (capNative && typeof window.YMSNative.scanMediaStore === 'function') {
      const outcome = await runPaginatedNativeImport(
        (offset, limit) => window.YMSNative.scanMediaStore({ offset, limit }),
        { silent, scanScope: 'mediastore', limit: 200 }
      );
      if (outcome.denied) {
        if (!silent) showToast('Cần quyền đọc nhạc để quét');
        return false;
      }
      return true;
    }
    let rawJson = '[]';
    let scanScope = 'mediastore';
    if (b && typeof b.scanMediaStore === 'function') {
      rawJson = b.scanMediaStore();
      scanScope = 'mediastore';
    } else if (b && typeof b.scanAllMusic === 'function') {
      rawJson = b.scanAllMusic();
      scanScope = 'all';
    }
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    await ingestNativeTrackList(parsed, silent, { scanScope });
    return true;
  } catch (e) {
    if (!silent) showToast('Lỗi đọc MediaStore');
    return false;
  } finally {
    window.isImporting = false;
    if (!silent) setTimeout(() => updateScanProgressUI(false), 300);
  }
}

async function syncNativeLibrary(silent = false) {
  const capNative = hasCapacitorLocalMusicBridge();
  const b = getAndroidBridge();
  if (!b && !capNative) return false;
  if (isImporting) return true;
  window.isImporting = true;
  if (!silent) updateScanProgressUI(true, 'Đang quét thư viện SAF / MediaStore...', 25, 'Chỉ đọc metadata nhẹ & URI gốc, không sao chép tệp...');
  try {
    if (capNative && typeof window.YMSNative.scanAllMusic === 'function') {
      let checkedPermissionFallback = false;
      const outcome = await runPaginatedNativeImport(
        async (offset, limit) => {
          const page = await window.YMSNative.scanAllMusic({ offset, limit });
          if (offset === 0 && !silent && page && page.count === 0 && !page.hasAudioPermission && (page.treeCount || 0) === 0) {
            checkedPermissionFallback = true;
            return { cancelled: true };
          }
          return page;
        },
        { silent, scanScope: 'all', limit: 200 }
      );
      if (checkedPermissionFallback && outcome.cancelled) {
        window.isImporting = false;
        return await scanNativeMediaStore(false);
      }
      return true;
    }
    let rawJson = '[]';
    let scanScope = 'all';
    if (b && typeof b.scanAllMusic === 'function') {
      rawJson = b.scanAllMusic();
      scanScope = 'all';
    } else if (b && typeof b.scanSafLibraries === 'function') {
      rawJson = b.scanSafLibraries();
      scanScope = 'saf';
    } else if (b && typeof b.scanMediaStore === 'function') {
      rawJson = b.scanMediaStore();
      scanScope = 'mediastore';
    }
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    await ingestNativeTrackList(parsed, silent, { scanScope });
    return true;
  } catch (e) {
    if (!silent) showToast('Lỗi đồng bộ thư viện');
    return false;
  } finally {
    window.isImporting = false;
    if (!silent) setTimeout(() => updateScanProgressUI(false), 300);
  }
}

window.onSafFolderGranted = async function () {
  await syncNativeLibrary(false);
};
window.onNativeMusicScanned = async function (jsonPayload) {
  if (jsonPayload) {
    try {
      const list = typeof jsonPayload === 'string' ? JSON.parse(jsonPayload) : jsonPayload;
      await ingestNativeTrackList(list, false, { scanScope: 'all' });
      return;
    } catch (e) {}
  }
  await syncNativeLibrary(false);
};
window.onAndroidPermissionChanged = async function (granted) {
  setLibraryPermissionWarning(!granted);
  if (granted) {
    await syncNativeLibrary(true);
  }
};

const SUPPORTED_AUDIO_REGEX = /\.(mp3|flac|wav|aac|m4a|mp4|ogg|opus|webm|wma)$/i;
const IGNORED_DIRS = new Set([
  'android', 'data', 'obb', '.thumbnails', '.cache', 'cache', 'temp', 'tmp',
  '.trash', '.trashed', 'lost.dir', 'system volume information', '$recycle.bin',
  'whatsapp', 'telegram', 'dcim', 'pictures', 'movies', 'alarms', 'notifications', 'ringtones',
  'voice recorder', 'recordings', 'call recordings', 'sound_recorder'
]);

function isIgnoredDirectory(dirName) {
  if (!dirName) return false;
  const lower = dirName.toLowerCase().trim();
  return lower.startsWith('.') || IGNORED_DIRS.has(lower);
}

function isValidAudioCandidate(fileName, fileSize) {
  if (!fileName || fileName.startsWith('.') || fileName.startsWith('._') || fileName.toLowerCase().startsWith('.trashed-')) return false;
  if (!SUPPORTED_AUDIO_REGEX.test(fileName)) return false;
  if (typeof fileSize === 'number' && fileSize < 2048) return false;
  return true;
}

// Filename smart parsing & context heuristics are provided by metadata-parser.js

const _libBannerState = {
  scanning: false,
  permMissing: false,
  permText: 'Phiên đọc tệp đã hết hạn — chạm Cho phép để kết nối lại thư mục nhạc',
  missingCount: 0
};

let _libStatsCache = {
  dirty: true,
  len: -1,
  firstKey: '',
  lastKey: '',
  text: 'Chưa có bài hát'
};

function markLibraryStatsDirty() {
  _libStatsCache.dirty = true;
}

function updateLibraryStatsBar(force = false) {
  const subEl = document.getElementById('lib-header-sub');
  const songs = Array.isArray(allSongs) ? allSongs : [];
  const len = songs.length;
  const firstKey = len > 0 && songs[0] ? (songs[0].key || songs[0].fileName || '') : '';
  const lastKey = len > 0 && songs[len - 1] ? (songs[len - 1].key || songs[len - 1].fileName || '') : '';

  if (force || _libStatsCache.dirty || _libStatsCache.len !== len || _libStatsCache.firstKey !== firstKey || _libStatsCache.lastKey !== lastKey) {
    let nextText = 'Chưa có bài hát';
    if (len > 0) {
      const folderSet = new Set();
      let totalSec = 0;
      for (let i = 0; i < len; i++) {
        const s = songs[i];
        if (!s) continue;
        folderSet.add(s.folderPath || s.folder || 'Thư mục nhạc');
        totalSec += (Number(s.duration) || 0);
      }
      const totalMins = Math.round(totalSec / 60);
      nextText = `${len} bài hát · ${folderSet.size} thư mục · ${totalMins} phút`;
    }
    _libStatsCache = {
      dirty: false,
      len,
      firstKey,
      lastKey,
      text: nextText
    };
  }

  if (subEl && subEl.innerText !== _libStatsCache.text) {
    subEl.innerText = _libStatsCache.text;
  }
  return _libStatsCache.text;
}

function updateLibraryStatusBanner() {
  const scanCard = document.getElementById('scan-status-card');
  const permBanner = document.getElementById('perm-banner');
  const missingBanner = document.getElementById('missing-files-banner');

  const isScanning = !!_libBannerState.scanning;
  const hasPermWarning = !isScanning && !!_libBannerState.permMissing;
  const hasMissingWarning = !isScanning && !hasPermWarning && _libBannerState.missingCount > 0;

  if (scanCard) scanCard.classList.toggle('active', isScanning);
  if (permBanner) {
    if (_libBannerState.permText) {
      const permTxtEl = document.getElementById('perm-banner-text');
      if (permTxtEl) permTxtEl.innerText = _libBannerState.permText;
    }
    permBanner.classList.toggle('active', hasPermWarning);
  }
  if (missingBanner) {
    if (_libBannerState.missingCount > 0) {
      const missingTxtEl = document.getElementById('missing-files-banner-text');
      if (missingTxtEl) {
        missingTxtEl.innerText = `${_libBannerState.missingCount} bài mất đường dẫn`;
      }
    }
    missingBanner.classList.toggle('active', hasMissingWarning);
  }
}

function setLibraryPermissionWarning(hasWarning, customText = null) {
  _libBannerState.permMissing = !!hasWarning;
  if (typeof customText === 'string' && customText.trim()) {
    _libBannerState.permText = customText.trim();
  } else if (!hasWarning) {
    _libBannerState.permText = 'Phiên đọc tệp đã hết hạn — chạm Cho phép để kết nối lại thư mục nhạc';
  }
  updateLibraryStatusBanner();
}

function updateMissingFilesBanner() {
  const songs = Array.isArray(allSongs) ? allSongs : [];
  let missingCount = 0;
  for (let i = 0; i < songs.length; i++) {
    if (songs[i] && songs[i].missing) missingCount++;
  }
  _libBannerState.missingCount = missingCount;
  updateLibraryStatusBanner();
}

function updateScanProgressUI(active, title = '', pct = 0, sub = '') {
  _libBannerState.scanning = !!active;
  if (active) {
    const titleEl = document.getElementById('scan-status-title');
    const pctEl = document.getElementById('scan-status-pct');
    const fillEl = document.getElementById('scan-progress-fill');
    const subEl = document.getElementById('scan-status-sub');
    if (titleEl) titleEl.innerText = title;
    if (pctEl) pctEl.innerText = `${Math.round(pct)}%`;
    if (fillEl) fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    if (subEl) subEl.innerText = sub;
  }
  updateLibraryStatusBanner();
}

function openLibrarySourceSheet() {
  const missingCount = Array.isArray(allSongs) ? allSongs.filter(s => s && s.missing).length : 0;
  const pruneLabel = missingCount > 0
    ? `Dọn bài mất đường dẫn (${missingCount})`
    : 'Dọn các bài hát bị mất đường dẫn';

  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.openOptionSheet === 'function') {
    YMSSettings.openOptionSheet({
      title: 'Nguồn nhạc thư viện',
      subtitle: 'Zero-Copy • Giữ nguyên URI gốc & quyền truy cập',
      currentVal: '',
      options: [
        { val: 'rescan', label: 'Quét cập nhật nhạc mới' },
        { val: 'mediastore', label: 'Quét toàn bộ bộ nhớ thiết bị (MediaStore)' },
        { val: 'folder', label: 'Chọn thư mục nhạc (SAF)' },
        { val: 'files', label: 'Thêm tệp nhạc lẻ' },
        { val: 'prune', label: pruneLabel }
      ],
      onSelect: (val) => {
        if (val === 'rescan') {
          if (typeof rescanLibraryIncremental === 'function') rescanLibraryIncremental();
        } else if (val === 'mediastore') {
          if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.scanDeviceMediaStore === 'function') {
            YMSSettings.scanDeviceMediaStore();
          } else if (typeof scanNativeMediaStore === 'function') {
            scanNativeMediaStore(false);
          }
        } else if (val === 'folder') {
          if (typeof triggerAddMoreMusic === 'function') triggerAddMoreMusic();
        } else if (val === 'files') {
          const picker = document.getElementById('files-picker');
          if (picker) picker.click();
          else if (typeof showToast === 'function') showToast('Không mở được bộ chọn tệp');
        } else if (val === 'prune') {
          if (typeof pruneMissingLibraryTracks === 'function') pruneMissingLibraryTracks();
        }
      }
    });
  } else {
    showToast('Không mở được bảng nguồn nhạc');
  }
}

window.markLibraryStatsDirty = markLibraryStatsDirty;
window.updateLibraryStatsBar = updateLibraryStatsBar;
window.updateLibraryStatusBanner = updateLibraryStatusBanner;
window.setLibraryPermissionWarning = setLibraryPermissionWarning;
window.updateMissingFilesBanner = updateMissingFilesBanner;
window.openLibrarySourceSheet = openLibrarySourceSheet;

function cancelActiveScan() {
  if (scanAbortController) {
    scanAbortController.abort();
    showToast('Đang dừng quét...');
  }
}

async function requestDirectoryAccess() {
  if (!window.showDirectoryPicker) {
    const picker = document.getElementById('folder-picker');
    if (picker) picker.click();
    return;
  }
  if (isImporting) return;
  try {
    const prevDirHandle = currentDirHandle;
    const pickedHandle = await window.showDirectoryPicker({ mode: 'read' });
    let isSameDir = false;
    if (prevDirHandle && typeof prevDirHandle.isSameEntry === 'function') {
      try { isSameDir = await prevDirHandle.isSameEntry(pickedHandle); } catch (e) {}
    }
    window.currentDirHandle = pickedHandle;
    if (!isSameDir) {
      const chunkSz = getLibChunkSize();
      libRenderLimit = chunkSz;
      libGroupRenderLimit = chunkSz;
      activeLibGroupDetail = null;
    }
    setLibraryPermissionWarning(false);
    if (idb) {
      const tx = idb.transaction('sys_handles', 'readwrite');
      tx.objectStore('sys_handles').put(currentDirHandle, 'root_dir');
    }
    await scanAndBuildLibrary(currentDirHandle, isSameDir);
  } catch (e) {}
}

async function rescanLibraryIncremental() {
  if (isImporting) {
    showToast('Đang quét...');
    return;
  }
  if (hasNativeMusicBridge()) {
    await syncNativeLibrary(false);
    return;
  }
  if (currentDirHandle) {
    try {
      if (await currentDirHandle.queryPermission({ mode: 'read' }) !== 'granted') {
        const p = await currentDirHandle.requestPermission({ mode: 'read' });
        if (p !== 'granted') {
          setLibraryPermissionWarning(true);
          return;
        }
      }
      setLibraryPermissionWarning(false);
      await scanAndBuildLibrary(currentDirHandle, true);
      return;
    } catch (e) {}
  }
  triggerAddMoreMusic();
}

async function runConcurrentPool(items, concurrency, workerFn, signal) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      if (signal && signal.aborted) break;
      const idx = cursor++;
      await workerFn(items[idx], idx);
      if (idx > 0 && idx % 15 === 0) {
        await new Promise(r => setTimeout(r, 0));
      }
    }
  });
  await Promise.all(workers);
}

function getFolderCoverPriority(fileName) {
  const m = String(fileName || '').trim().match(/^(cover|folder|album|front|artwork)\.(jpg|jpeg|png|webp)$/i);
  if (!m) return -1;
  const stemRanks = { cover: 0, folder: 1, album: 2, front: 3, artwork: 4 };
  const extRanks = { jpg: 0, jpeg: 1, png: 2, webp: 3 };
  return (stemRanks[m[1].toLowerCase()] * 10) + (extRanks[m[2].toLowerCase()] ?? 9);
}
window.getFolderCoverPriority = getFolderCoverPriority;

function setBestFolderCover(folderKey, fileName, entryOrFile) {
  const prio = getFolderCoverPriority(fileName);
  if (prio < 0) return;
  const k = String(folderKey || '').toLowerCase();
  const prev = folderCoverMap.get(k);
  if (!prev || (typeof prev.priority === 'number' ? prio < prev.priority : true)) {
    folderCoverMap.set(k, { entry: entryOrFile, priority: prio, name: fileName });
  }
}

async function scanAndBuildLibrary(dirHandle, isIncremental = false) {
  if (isImporting) return;
  window.isImporting = true;
  window.scanAbortController = new AbortController();
  const signal = scanAbortController.signal;
  const t0 = performance.now();

  updateScanProgressUI(true, isIncremental ? 'Đang đồng bộ thư viện...' : 'Đang lập chỉ mục thư mục...', 3, 'Đang quét cấu trúc thư mục con...');

  try {
    const playingSongKey = (curIndex >= 0 && allSongs[curIndex]) ? allSongs[curIndex].key : null;
    const playingSongSig = (curIndex >= 0 && allSongs[curIndex]) ? buildPhysicalTrackSignature(allSongs[curIndex]) : null;
    const existingByKey = new Map(allSongs.map(s => [s.key, s]));
    const seenSignatures = new Set(allSongs.filter(s => s && s.uri && !s.missing).map(s => buildPhysicalTrackSignature(s)));
    const activeDiskKeys = new Set();

    auxFilesMap.clear();
    folderCoverMap.clear();
    const collected = [];

    async function walk(handle, path = '', depth = 0) {
      if (signal.aborted || depth > 14) return;
      for await (const entry of handle.values()) {
        if (signal.aborted) return;
        if (entry.kind === 'file') {
          const lower = entry.name.toLowerCase();
          if (SUPPORTED_AUDIO_REGEX.test(lower)) {
            collected.push({ entry, path, name: entry.name });
          } else if (lower.endsWith('.lrc')) {
            auxFilesMap.set((path + entry.name).toLowerCase(), entry);
          } else if (getFolderCoverPriority(entry.name) >= 0) {
            setBestFolderCover(path, entry.name, entry);
          }
        } else if (entry.kind === 'directory') {
          if (!isIgnoredDirectory(entry.name)) {
            await walk(entry, path + entry.name + '/', depth + 1);
          }
        }
      }
    }

    await walk(dirHandle);

    const total = collected.length;
    const scanKnownArtists = getKnownLibraryArtistsSet(allSongs);
    const scanBatchHints = buildFilenameBatchHints(
      collected.map(item => ({
        fileName: item.name,
        folderPath: (item.path || '').replace(/\/$/, ''),
        folder: item.path.replace(/\/$/, '').split('/').pop() || dirHandle.name || 'Thư mục nhạc'
      })),
      scanKnownArtists
    );
    const scanContext = { batchHints: scanBatchHints, knownArtists: scanKnownArtists };

    let processed = 0, added = 0, updated = 0, skippedDup = 0, skippedInvalid = 0, unchanged = 0;
    let lastUiFlush = 0, lastRenderFlush = 0;
    const batchToSave = [];

    await runConcurrentPool(collected, 6, async (item) => {
      if (signal.aborted) return;
      const key = item.path + item.name;
      activeDiskKeys.add(key);

      let fileObj = null;
      try { fileObj = await item.entry.getFile(); } catch (e) {
        skippedInvalid++;
        processed++;
        return;
      }

      if (!isValidAudioCandidate(fileObj.name, fileObj.size)) {
        skippedInvalid++;
        processed++;
        return;
      }

      const sig = `${fileObj.name.toLowerCase()}::${fileObj.size}`;
      const existing = existingByKey.get(key);
      const fCovKey = String(item.path || '').toLowerCase();
      const folderCoverMissingRefresh = existing && !existing.coverFp && folderCoverMap.has(fCovKey);
      const folderCoverRescanRefresh = existing && isIncremental && existing.coverSource === 'folder' && folderCoverMap.has(fCovKey);
      const needsMetaUpgrade = existing && ((existing.metaVer || 0) < YMS_META_SCANNER_VERSION);
      if (existing && existing.size === fileObj.size && (!existing.lastModified || existing.lastModified === fileObj.lastModified) && !folderCoverMissingRefresh && !folderCoverRescanRefresh && !needsMetaUpgrade) {
        existing.handle = item.entry;
        seenSignatures.add(sig);
        if (existing.missing) {
          existing.missing = false;
          batchToSave.push({ ...existing, missing: false, order: existing.id, _newThumbBlob: null, _preserveExistingLrc: !!existing.hasLrc && !existing.lrcText });
        }
        unchanged++;
        processed++;
        return;
      }

      if (!existing && seenSignatures.has(sig)) {
        skippedDup++;
        processed++;
        return;
      }
      const folderName = item.path.replace(/\/$/, '').split('/').pop() || dirHandle.name || 'Thư mục nhạc';
      const rec = await buildLightweightSongRecord(fileObj, key, item.path, folderName, item.entry, existing, scanContext);
      processed++;

      if (!rec) {
        skippedInvalid++;
        return;
      }

      seenSignatures.add(sig);
      batchToSave.push(rec);
      if (existing) updated++;
      else added++;

      if (batchToSave.length >= 25) {
        persistSongMetaBatch(batchToSave.splice(0, batchToSave.length));
      }

      const now = performance.now();
      if (now - lastUiFlush > 90 || processed === total) {
        lastUiFlush = now;
        const elapsedSec = Math.max(0.1, (now - t0) / 1000);
        const speed = Math.round(processed / elapsedSec);
        const pct = total > 0 ? Math.round((processed / total) * 100) : 100;
        updateScanProgressUI(
          true,
          `Đang quét (${processed}/${total}) • ${speed} bài/s`,
          pct,
          `${item.name} • +${added} mới • ${unchanged} không đổi`
        );
      }

      if (added > 0 && (added === 24 || now - lastRenderFlush > 550)) {
        lastRenderFlush = now;
        updateLibraryStatsBar();
        renderLibraryView();
      }
    }, signal);

    if (!signal.aborted) {
      reconcileLibraryFilenameMetadata(allSongs, batchToSave);
    }
    if (batchToSave.length) persistSongMetaBatch(batchToSave);

    let removed = 0;
    if (!signal.aborted && isIncremental && total > 0) {
      const removedKeys = [];
      window.allSongs = allSongs.filter(s => {
        if (!s.uri && !activeDiskKeys.has(s.key)) {
          removedKeys.push(s.key);
          if (s.coverUrl && s.coverUrl.startsWith('blob:') && activeCoverUrls.has(s.coverUrl) && !isActivePlayerCoverUrl(s.coverUrl)) {
            URL.revokeObjectURL(s.coverUrl);
            activeCoverUrls.delete(s.coverUrl);
          }
          removed++;
          return false;
        }
        return true;
      });
      if (removedKeys.length) deleteSongMetaKeys(removedKeys);
    } else if (!signal.aborted && isIncremental && total === 0) {
      const markedMissing = [];
      allSongs.forEach(s => {
        if (s && !s.uri && !s.missing) {
          s.missing = true;
          markedMissing.push({ ...s, missing: true, order: s.id, _newThumbBlob: null, _preserveExistingLrc: !!s.hasLrc && !s.lrcText });
        }
      });
      if (markedMissing.length) persistSongMetaBatch(markedMissing);
    }

    allSongs.forEach((s, idx) => { s.id = idx; });
    if (playingSongKey) {
      let nextCur = allSongs.findIndex(s => s.key === playingSongKey);
      if (nextCur === -1 && playingSongSig) {
        nextCur = allSongs.findIndex(s => buildPhysicalTrackSignature(s) === playingSongSig);
      }
      window.curIndex = nextCur;
    }
    markLibraryStatsDirty();
    updateMissingFilesBanner();
    updateLibraryStatsBar(true);
    renderLibraryView();

    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    const prefix = signal.aborted ? 'Đã dừng quét' : `Hoàn tất (${elapsed}s)`;
    const summary = `${prefix}: +${added} mới${updated ? `, ~${updated} cập nhật` : ''}${removed ? `, -${removed} đã xóa` : ''}${skippedDup ? `, bỏ qua ${skippedDup} trùng` : ''}`;
    showToast(summary);
  } finally {
    window.isImporting = false;
    window.scanAbortController = null;
    try {
      const fpEl = document.getElementById('folder-picker');
      const fiEl = document.getElementById('files-picker');
      if (fpEl) fpEl.value = '';
      if (fiEl) fiEl.value = '';
    } catch (e) {}
    setTimeout(() => updateScanProgressUI(false), 550);
  }
}

function triggerAddMoreMusic() {
  if (hasNativeMusicBridge()) {
    if (!requestNativeSafFolder()) scanNativeMediaStore(false);
    return;
  }
  if (window.showDirectoryPicker) {
    requestDirectoryAccess();
  } else {
    const picker = document.getElementById('files-picker');
    if (picker) picker.click();
  }
}

async function handleFallbackLocalFiles(files) {
  if (!files || !files.length || isImporting) return;
  window.isImporting = true;
  window.scanAbortController = new AbortController();
  const signal = scanAbortController.signal;
  const t0 = performance.now();

  updateScanProgressUI(true, 'Đang lọc danh sách tệp...', 4, 'Đang loại bỏ tệp rác và thư mục hệ thống...');

  try {
    const list = Array.from(files);
    const audioFiles = [];

    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      const lower = f.name.toLowerCase();
      const rel = f.webkitRelativePath || f.name;
      const parts = rel.split('/');
      if (parts.some(p => isIgnoredDirectory(p))) continue;

      if (SUPPORTED_AUDIO_REGEX.test(lower)) {
        audioFiles.push(f);
      } else if (lower.endsWith('.lrc')) {
        auxFilesMap.set(rel.toLowerCase(), f);
      } else if (getFolderCoverPriority(f.name) >= 0) {
        const folderPath = parts.slice(0, -1).join('/').toLowerCase() + (parts.length > 1 ? '/' : '');
        setBestFolderCover(folderPath, f.name, f);
      }
    }

    const existingByKey = new Map(allSongs.map(s => [s.key, s]));
    const seenSignatures = new Set(allSongs.filter(s => s && !s.missing).map(s => buildPhysicalTrackSignature(s)));
    const total = audioFiles.length;
    const scanKnownArtists = getKnownLibraryArtistsSet(allSongs);
    const scanBatchHints = buildFilenameBatchHints(
      audioFiles.map(f => {
        const rel = f.webkitRelativePath || f.name;
        const parts = rel.split('/');
        return {
          fileName: f.name,
          folderPath: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
          folder: parts.length > 1 ? parts[parts.length - 2] : 'Nhạc trên máy'
        };
      }),
      scanKnownArtists
    );
    const scanContext = { batchHints: scanBatchHints, knownArtists: scanKnownArtists };
    const batchToSave = [];
    let processed = 0, added = 0, skippedDup = 0, skippedInvalid = 0;
    let lastUiFlush = 0, lastRenderFlush = 0;

    await runConcurrentPool(audioFiles, 6, async (file) => {
      if (signal.aborted) return;
      const rel = file.webkitRelativePath || file.name;

      if (!isValidAudioCandidate(file.name, file.size)) {
        skippedInvalid++;
        processed++;
        return;
      }

      const sig = `${file.name.toLowerCase()}::${file.size}`;
      const existing = existingByKey.get(rel);
      const needsMetaUpgrade = existing && ((existing.metaVer || 0) < YMS_META_SCANNER_VERSION);
      if ((existing && existing.size === file.size && !needsMetaUpgrade) || (!existing && seenSignatures.has(sig))) {
        sessionFileMap.set(rel, file);
        if (existing && existing.missing) {
          existing.missing = false;
          batchToSave.push({ ...existing, missing: false, order: existing.id, _newThumbBlob: null, _preserveExistingLrc: !!existing.hasLrc && !existing.lrcText });
        }
        skippedDup++;
        processed++;
        return;
      }

      sessionFileMap.set(rel, file);
      const parts = rel.split('/');
      const folderPath = parts.length > 1 ? parts.slice(0, -1).join('/') + '/' : '';
      const folderName = parts.length > 1 ? parts[parts.length - 2] : 'Nhạc trên máy';

      const rec = await buildLightweightSongRecord(file, rel, folderPath, folderName, null, existing, scanContext);
      processed++;

      if (!rec) {
        skippedInvalid++;
        return;
      }

      seenSignatures.add(sig);
      batchToSave.push(rec);
      added++;
      if (batchToSave.length >= 25) {
        persistSongMetaBatch(batchToSave.splice(0, batchToSave.length));
      }

      const now = performance.now();
      if (now - lastUiFlush > 90 || processed === total) {
        lastUiFlush = now;
        const elapsedSec = Math.max(0.1, (now - t0) / 1000);
        const speed = Math.round(processed / elapsedSec);
        const pct = total > 0 ? Math.round((processed / total) * 100) : 100;
        updateScanProgressUI(true, `Đang lập chỉ mục (${processed}/${total}) • ${speed} bài/s`, pct, file.name);
      }

      if (added > 0 && (added === 24 || now - lastRenderFlush > 550)) {
        lastRenderFlush = now;
        updateLibraryStatsBar();
        renderLibraryView();
      }
    }, signal);

    if (!signal.aborted) {
      reconcileLibraryFilenameMetadata(allSongs, batchToSave);
    }
    if (batchToSave.length) persistSongMetaBatch(batchToSave);
    allSongs.forEach((s, idx) => { s.id = idx; });
    markLibraryStatsDirty();
    updateMissingFilesBanner();
    updateLibraryStatsBar(true);
    renderLibraryView();

    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    showToast(`${signal.aborted ? 'Đã dừng' : `Xong (${elapsed}s)`}: +${added} bài${skippedDup ? ` (${skippedDup} trùng)` : ''}`);
  } finally {
    window.isImporting = false;
    window.scanAbortController = null;
    try {
      const fpEl = document.getElementById('folder-picker');
      const fiEl = document.getElementById('files-picker');
      if (fpEl) fpEl.value = '';
      if (fiEl) fiEl.value = '';
    } catch (e) {}
    setTimeout(() => updateScanProgressUI(false), 550);
  }
}

const LIB_CHUNK_SIZE = 60;
function getLibChunkSize() {
  if (window.YMSPerf && typeof window.YMSPerf.getProfile === 'function') {
    const sz = Number(window.YMSPerf.getProfile().libraryChunkSize);
    if (sz > 0) return sz;
  }
  return LIB_CHUNK_SIZE;
}
let libRenderLimit = getLibChunkSize();
let libGroupRenderLimit = getLibChunkSize();
let activeLibRenderedQueueSongs = null;
let activeLibRenderedQueueTitle = '';
let _cachedLibSongListEl = null;
let _cachedLibSearchInputEl = null;
let _cachedLibSearchWrapEl = null;
function getLibDomRef(id) {
  if (id === 'song-list') {
    if (!_cachedLibSongListEl || !_cachedLibSongListEl.isConnected) _cachedLibSongListEl = document.getElementById('song-list');
    return _cachedLibSongListEl;
  }
  if (id === 'search-input') {
    if (!_cachedLibSearchInputEl || !_cachedLibSearchInputEl.isConnected) _cachedLibSearchInputEl = document.getElementById('search-input');
    return _cachedLibSearchInputEl;
  }
  if (id === 'lib-search-wrap') {
    if (!_cachedLibSearchWrapEl || !_cachedLibSearchWrapEl.isConnected) _cachedLibSearchWrapEl = document.getElementById('lib-search-wrap');
    return _cachedLibSearchWrapEl;
  }
  return document.getElementById(id);
}
const viCollator = (typeof Intl !== 'undefined' && Intl.Collator)
  ? new Intl.Collator('vi', { sensitivity: 'base', numeric: true })
  : null;
const formatCollator = (typeof Intl !== 'undefined' && Intl.Collator)
  ? new Intl.Collator('en', { sensitivity: 'base' })
  : null;

function compareVi(a, b) {
  return viCollator ? viCollator.compare(a, b) : a.localeCompare(b, 'vi', { sensitivity: 'base' });
}

function getSongSearchBlob(song) {
  const sig = `${song.title || ''}\0${song.artist || ''}\0${song.album || ''}\0${song.genre || ''}\0${song.folder || ''}`;
  if (song._searchSig !== sig) {
    song._searchSig = sig;
    song._searchBlob = sig.toLowerCase();
  }
  return song._searchBlob;
}

function songMatchesKeyword(song, kw) {
  if (!kw) return true;
  return getSongSearchBlob(song).includes(kw);
}

let activeLibGroupDetail = null;
let libNavDirection = 'none';
let libTrackSortMode = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_lib_track_sort', 'alpha') : 'alpha';
let libGroupSortMode = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_lib_group_sort', 'alpha') : 'alpha';
let libFormatFilter = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_lib_format_filter', 'all') : 'all';
let libGenreFilter = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_lib_genre_filter', 'all') : 'all';
let libAlbumViewMode = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_lib_album_view', 'grid') : 'grid';
let isLocalMultiSelectMode = false;
let selectedLocalSongKeys = new Set();

function getFirstAlphaChar(str) {
  if (!str) return '#';
  const cleaned = String(str).trim()
    .replace(/^[đĐ]/, 'D')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const ch = cleaned.charAt(0);
  return (ch >= 'A' && ch <= 'Z') ? ch : '#';
}

function isHiResSong(song) {
  if (!song) return false;
  const fmt = (song.format || '').toUpperCase();
  return fmt === 'FLAC' || fmt === 'WAV' || fmt === 'ALAC' || (song.bitDepth || 0) >= 24 || (song.sampleRate || 0) >= 88200;
}

function formatAudioSpecShort(song) {
  if (!song) return 'AUDIO';
  const fmt = (song.format || 'AUDIO').toUpperCase();
  if (song.bitDepth && song.bitDepth >= 16) return `${fmt} ${song.bitDepth}b`;
  if (song.bitrate && song.bitrate > 0) return `${fmt} ${song.bitrate}k`;
  return fmt;
}

function matchesLibFormatFilter(song, filterMode = libFormatFilter) {
  if (!song) return false;
  if (filterMode === 'available') return !song.missing;
  if (filterMode === 'all') return true;
  const fmt = (song.format || '').toUpperCase();
  if (filterMode === 'flac') return fmt === 'FLAC';
  if (filterMode === 'lossless') return fmt === 'FLAC' || fmt === 'WAV' || fmt === 'ALAC';
  if (filterMode === 'mp3') return fmt === 'MP3';
  if (filterMode === 'm4a') return fmt === 'M4A' || fmt === 'MP4';
  if (filterMode === 'wav') return fmt === 'WAV';
  if (filterMode === 'aac') return fmt === 'AAC' || fmt === 'M4A' || fmt === 'MP4';
  if (filterMode === 'ogg') return fmt === 'OGG' || fmt === 'OPUS' || fmt === 'WEBM';
  if (filterMode === 'wma') return fmt === 'WMA';
  return fmt.toLowerCase() === String(filterMode).toLowerCase();
}

function matchesLibGenreFilter(song, genreMode = libGenreFilter) {
  if (!song) return false;
  if (!genreMode || genreMode === 'all') return true;
  const normalized = String(song.genre || 'Chưa phân loại').trim().toLowerCase();
  return normalized === String(genreMode).trim().toLowerCase();
}

function hasActiveLibFilters() {
  return libFormatFilter !== 'all' || libGenreFilter !== 'all';
}

function sortSongsByMode(songs, mode = libTrackSortMode) {
  const list = [...songs];
  list.sort((a, b) => {
    if (mode === 'artist') {
      const cmp = compareVi(a.artist || '', b.artist || '');
      return cmp !== 0 ? cmp : compareVi(a.title || '', b.title || '');
    }
    if (mode === 'album') {
      const cmp = compareVi(a.album || '', b.album || '');
      if (cmp !== 0) return cmp;
      if ((a.trackNo || 0) !== (b.trackNo || 0)) return (a.trackNo || 9999) - (b.trackNo || 9999);
      return compareVi(a.title || '', b.title || '');
    }
    if (mode === 'duration') return (b.duration || 0) - (a.duration || 0);
    if (mode === 'format') {
      const cmp = formatCollator
        ? formatCollator.compare(a.format || '', b.format || '')
        : (a.format || '').localeCompare(b.format || '');
      return cmp !== 0 ? cmp : compareVi(a.title || '', b.title || '');
    }
    if (mode === 'recent') return (b.addedAt || b.lastModified || 0) - (a.addedAt || a.lastModified || 0);
    return compareVi(a.title || '', b.title || '');
  });
  return list;
}

function sortGroupsByMode(groups, mode = libGroupSortMode) {
  const list = [...groups];
  list.sort((a, b) => {
    if (mode === 'count') return b.songs.length - a.songs.length;
    if (mode === 'duration') return b.totalSec - a.totalSec;
    return compareVi(a.title || '', b.title || '');
  });
  return list;
}

const libScrollMap = Object.create(null);
let _libNavResizeBound = false;
let _libNavResizeTimer = null;

function getLibScrollKey() {
  if (currentLibCategory === 'playlists' && typeof activePlaylistDetailId !== 'undefined' && activePlaylistDetailId) {
    return 'pl:' + activePlaylistDetailId;
  }
  if (activeLibGroupDetail && activeLibGroupDetail.category) {
    return 'detail:' + activeLibGroupDetail.category + ':' + activeLibGroupDetail.key;
  }
  return String(currentLibCategory || 'songs');
}

function saveLibScrollPos(keyOverride = null) {
  const libTab = document.getElementById('tab-folders');
  if (!libTab) return;
  const key = keyOverride || getLibScrollKey();
  libScrollMap[key] = libTab.scrollTop || 0;
}
window.saveLibScrollPos = saveLibScrollPos;

function restoreLibScrollPos(keyOverride = null) {
  const libTab = document.getElementById('tab-folders');
  if (!libTab) return;
  const key = keyOverride || getLibScrollKey();
  const targetTop = typeof libScrollMap[key] === 'number' ? libScrollMap[key] : 0;
  libTab.scrollTop = targetTop;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      const el = document.getElementById('tab-folders');
      if (el && (el.scrollTop !== targetTop)) el.scrollTop = targetTop;
    });
  }
}
window.restoreLibScrollPos = restoreLibScrollPos;

function syncLibNavIndicator(instant = false) {
  const nav = document.getElementById('lib-nav-pills');
  const thumb = document.getElementById('lib-nav-indicator');
  if (!nav || !thumb) return;
  const activePill = nav.querySelector('.lib-pill.active');
  if (!activePill || !activePill.offsetWidth) return;

  const x = activePill.offsetLeft;
  const w = activePill.offsetWidth;
  const wasReady = thumb.classList.contains('is-ready');
  if (wasReady && thumb._lastX === x && thumb._lastW === w) {
    return;
  }
  const snapNow = instant || !wasReady;
  if (snapNow) {
    thumb.style.transition = 'none';
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
    if (wasReady) void thumb.offsetWidth;
    thumb.style.transition = '';
  } else {
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
  }
  thumb._lastX = x;
  thumb._lastW = w;
  thumb.classList.add('is-ready');
  nav.classList.add('has-sliding-thumb');

  if (!_libNavResizeBound) {
    _libNavResizeBound = true;
    window.addEventListener('resize', () => {
      if (_libNavResizeTimer) clearTimeout(_libNavResizeTimer);
      _libNavResizeTimer = setTimeout(() => {
        if (document.getElementById('tab-folders')?.classList.contains('active')) {
          syncLibNavIndicator(true);
        }
      }, 90);
    }, { passive: true });
  }
}
window.syncLibNavIndicator = syncLibNavIndicator;

function bindLibViewAnimCleanup(el) {
  if (!el || !el.classList || (!el.classList.contains('pa-view-enter-right') && !el.classList.contains('pa-view-enter-left'))) return;
  el.addEventListener('animationend', () => {
    el.classList.remove('pa-view-enter-right', 'pa-view-enter-left');
  }, { once: true });
}
window.bindLibViewAnimCleanup = bindLibViewAnimCleanup;

function syncLibSearchClearState() {
  const wrap = document.getElementById('lib-search-wrap');
  const inp = document.getElementById('search-input');
  if (!wrap) return;
  const hasQuery = !!(inp && inp.value && inp.value.trim().length > 0);
  wrap.classList.toggle('has-query', hasQuery);
}

function toggleLibrarySearchBar(forceOpen = null) {
  const wrap = document.getElementById('lib-search-wrap');
  const inp = document.getElementById('search-input');
  if (!wrap) return;
  wrap.classList.add('open');
  if (forceOpen !== false && inp) {
    setTimeout(() => { inp.focus(); }, 40);
  }
  syncLibSearchClearState();
  vibrate();
}

function clearLibrarySearch(close = false) {
  const inp = document.getElementById('search-input');
  const wrap = document.getElementById('lib-search-wrap');
  if (inp) inp.value = '';
  if (wrap) wrap.classList.add('open');
  syncLibSearchClearState();
  if (inp && !close) {
    try { inp.focus({ preventScroll: true }); } catch (_) {}
  }
  renderLibraryView();
  vibrate();
}

function updateAlphaIndexVisibility(tabNameOverride = null) {
  const alphaEl = document.getElementById('alpha-index');
  const songListEl = document.getElementById('song-list');
  if (!alphaEl) return;
  const onLibTab = tabNameOverride
    ? (tabNameOverride === 'folders')
    : document.getElementById('tab-folders')?.classList.contains('active');
  if (!onLibTab) {
    alphaEl.classList.remove('visible');
    if (songListEl) songListEl.classList.remove('no-alpha');
    return;
  }
  let showAlpha = false;
  if (currentLibCategory === 'playlists') {
    if (typeof activePlaylistDetailId !== 'undefined' && activePlaylistDetailId) {
      if (activePlaylistDetailId === '__yms_favorites__') {
        showAlpha = (favorites && favorites.size > 0);
      } else {
        const pl = (typeof ymsPlaylists !== 'undefined') ? ymsPlaylists.find(p => p.id === activePlaylistDetailId) : null;
        showAlpha = !!(pl && Array.isArray(pl.items) && pl.items.length > 12);
      }
    } else {
      showAlpha = (typeof ymsPlaylists !== 'undefined' && ymsPlaylists.length > 8 && typeof playlistListSortMode !== 'undefined' && playlistListSortMode === 'alpha');
    }
  } else {
    showAlpha = allSongs.length > 0;
  }
  alphaEl.classList.toggle('visible', showAlpha);
  if (songListEl) songListEl.classList.toggle('no-alpha', !showAlpha);
}

function setLibCategoryBase(cat, btn) {
  if (cat === 'favs') {
    saveLibScrollPos();
    window.currentLibCategory = 'playlists';
    if (typeof window !== 'undefined') window.activePlaylistDetailId = '__yms_favorites__';
    btn = document.querySelector('#lib-nav-pills .lib-pill[data-cat="playlists"]');
    document.querySelectorAll('.lib-pill').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    syncLibNavIndicator(false);
    exitLocalMultiSelectMode(true);
    renderLibraryView();
    if (typeof window.triggerStaggeredEnter === 'function') {
      const listEl = document.getElementById('song-list');
      if (listEl) window.triggerStaggeredEnter(listEl, 'folders-sub', 'right');
    }
    const libTab = document.getElementById('tab-folders');
    if (libTab) libTab.scrollTop = 0;
    vibrate();
    return;
  }
  if (cat === 'genres') {
    cat = 'songs';
    btn = document.querySelector('#lib-nav-pills .lib-pill[data-cat="songs"]');
    setLibCategoryBase(cat, btn);
    if (typeof openLibOptionsSheet === 'function') openLibOptionsSheet('tracks');
    return;
  }
  const LIB_CAT_ORDER = ['songs', 'folders', 'albums', 'artists', 'playlists'];
  const prevCat = currentLibCategory;
  const switchingCat = (cat !== prevCat);
  const prevCatIdx = LIB_CAT_ORDER.indexOf(prevCat);
  const nextCatIdx = LIB_CAT_ORDER.indexOf(cat);
  const catDir = (prevCatIdx !== -1 && nextCatIdx !== -1 && prevCatIdx !== nextCatIdx)
    ? (nextCatIdx > prevCatIdx ? 'right' : 'left')
    : 'up';
  if (switchingCat) {
    saveLibScrollPos();
    activeLibGroupDetail = null;
    libNavDirection = 'none';
  }
  if (!btn) {
    btn = document.querySelector(`#lib-nav-pills .lib-pill[data-cat="${cat}"]`);
  }
  window.currentLibCategory = cat;
  if (LIB_CAT_ORDER.indexOf(cat) !== -1 && typeof safeSetStorage === 'function') {
    safeSetStorage('yms_lib_cat', cat);
  }
  const chunkSz = getLibChunkSize();
  libRenderLimit = chunkSz;
  libGroupRenderLimit = chunkSz;
  document.querySelectorAll('.lib-pill').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  syncLibNavIndicator(false);
  exitLocalMultiSelectMode(true);
  renderLibraryView();
  if (switchingCat) {
    restoreLibScrollPos(cat);
    if (typeof window.triggerStaggeredEnter === 'function') {
      const listEl = document.getElementById('song-list');
      if (listEl) window.triggerStaggeredEnter(listEl, 'folders-sub', catDir);
    }
  }
  vibrate();
}
var setLibCategory = setLibCategoryBase;

function openLocalCategoryDetail(category, key, title, sub = '') {
  saveLibScrollPos(currentLibCategory);
  activeLibGroupDetail = { category, key, title, sub };
  libNavDirection = 'open';
  libRenderLimit = getLibChunkSize();
  exitLocalMultiSelectMode(true);
  renderLibraryView();
  if (typeof window.triggerStaggeredEnter === 'function') {
    const listEl = document.getElementById('song-list');
    if (listEl) window.triggerStaggeredEnter(listEl, 'folders-sub', 'right');
  }
  const libTab = document.getElementById('tab-folders');
  if (libTab) libTab.scrollTop = 0;
  vibrate();
}

function closeLocalCategoryDetail() {
  exitLocalMultiSelectMode(true);
  activeLibGroupDetail = null;
  libNavDirection = 'back';
  libRenderLimit = getLibChunkSize();
  renderLibraryView();
  restoreLibScrollPos(currentLibCategory);
  if (typeof window.triggerStaggeredEnter === 'function') {
    const listEl = document.getElementById('song-list');
    if (listEl) window.triggerStaggeredEnter(listEl, 'folders-sub', 'left');
  }
  vibrate();
}

function buildGroupBuckets(songs, category) {
  const map = new Map();
  for (const s of songs) {
    let key = s.folderPath || s.folder || 'Thư mục nhạc';
    let title = s.folder || 'Thư mục nhạc';
    let sub = (s.folderPath && s.folderPath !== s.folder) ? s.folderPath : (s.sourceType === 'mediastore' ? 'MediaStore' : 'Thư mục nội bộ');
    if (category === 'albums') {
      title = s.album || s.folder || 'Album chưa biết';
      key = title.toLowerCase();
      sub = s.artist || 'Nghệ sĩ chưa biết';
    } else if (category === 'artists') {
      title = s.artist || 'Nghệ sĩ chưa biết';
      key = title.toLowerCase();
      sub = '';
    } else if (category === 'genres') {
      title = s.genre || 'Chưa phân loại';
      key = title.toLowerCase();
      sub = '';
    } else {
      key = String(key);
    }
    if (!map.has(key)) {
      map.set(key, { key, title, sub, songs: [], totalSec: 0, covers: [], coverFps: [], coverSet: new Set(), albums: new Set(), _repCandidates: [], repSong: null });
    }
    const g = map.get(key);
    g.songs.push(s);
    g.totalSec += (s.duration || 0);
    if (s.album) g.albums.add(s.album);
    const hasCoverRef = !isDefaultCover(s.coverUrl) || !!s.coverFp;
    if (hasCoverRef && !g.repSong) {
      g.repSong = s;
    }
    if (g._repCandidates.length < 4 && (s.uri || hasCoverRef)) {
      g._repCandidates.push(s);
    }
    const dedupKey = s.coverFp || s.coverUrl;
    if (hasCoverRef && dedupKey && !g.coverSet.has(dedupKey)) {
      g.coverSet.add(dedupKey);
      if (g.covers.length < 4) {
        g.covers.push(s.coverUrl || defaultSvgCover);
        g.coverFps.push(s.coverFp || null);
      }
    }
  }
  const list = Array.from(map.values());
  list.forEach(g => {
    if (!g.repSong && g.songs.length) {
      g.repSong = g.songs.find(s => s && (s.coverUri || s.albumId > 0 || s.uri)) || g.songs[0];
    }
    if (g._repCandidates.length < 4) {
      for (let i = 0; i < g.songs.length && g._repCandidates.length < 4; i++) {
        if (!g._repCandidates.includes(g.songs[i])) g._repCandidates.push(g.songs[i]);
      }
    }
    if (category === 'artists') {
      g.sub = `${g.albums.size} album • ${g.songs.length} bài`;
    } else if (category === 'genres') {
      const mins = Math.floor(g.totalSec / 60);
      g.sub = `${g.songs.length} bài hát${mins > 0 ? ' • ' + mins + ' phút' : ''}`;
    }
  });
  return sortGroupsByMode(list);
}

function filterSongsForCurrentScope(ignoreCategoryDetail = false) {
  const kw = (getLibDomRef('search-input')?.value || '').toLowerCase().trim();
  return allSongs.filter(song => {
    if (!song) return false;
    if (!matchesLibFormatFilter(song)) return false;
    if (!matchesLibGenreFilter(song)) return false;
    if (!ignoreCategoryDetail && activeLibGroupDetail) {
      const d = activeLibGroupDetail;
      if (d.category === 'folders' && (song.folderPath || song.folder || 'Thư mục nhạc') !== d.key) return false;
      if (d.category === 'albums' && (song.album || song.folder || 'Album chưa biết').toLowerCase() !== d.key) return false;
      if (d.category === 'artists' && (song.artist || 'Nghệ sĩ chưa biết').toLowerCase() !== d.key) return false;
    }
    return songMatchesKeyword(song, kw);
  });
}

async function playLocalSongList(songs, startIdx = 0, forceShuffle = false, contextTitle = '') {
  const playable = (Array.isArray(songs) ? songs : []).filter(s => s && !s.missing);
  const list = playable.length ? playable : (Array.isArray(songs) ? songs : []);
  if (!list.length) {
    showToast('Không có bài để phát');
    return;
  }
  const descriptors = list.map(buildUnifiedTrackDescriptorFromLocal);
  let pickIdx = Math.max(0, Math.min(descriptors.length - 1, startIdx));
  if (forceShuffle) {
    if (!isShuffle) {
      window.isShuffle = true;
      safeSetStorage('yms_shuffle', 'true');
      if (btnShuffle) btnShuffle.classList.add('active');
      if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
    }
    pickIdx = Math.floor(Math.random() * descriptors.length);
  }
  await UnifiedPlaybackController.playUnifiedItem(descriptors[pickIdx], descriptors, pickIdx, null, contextTitle);
  if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
  vibrate();
}

function toggleLocalSongSelection(songKey) {
  if (selectedLocalSongKeys.has(songKey)) selectedLocalSongKeys.delete(songKey);
  else selectedLocalSongKeys.add(songKey);
  document.querySelectorAll('.song-card[data-song-key]').forEach(card => {
    if (card.dataset.songKey === songKey) {
      const checked = selectedLocalSongKeys.has(songKey);
      card.classList.toggle('is-selected', checked);
      const cb = card.querySelector('.pa-pl-checkbox');
      if (cb) {
        cb.classList.toggle('checked', checked);
        if (cb.textContent) cb.textContent = '';
      }
    }
  });
  if (typeof updateUnifiedMultiSelectBarUI === 'function') updateUnifiedMultiSelectBarUI();
  vibrate();
}

function enterLocalMultiSelectMode(initialKey = null) {
  isLocalMultiSelectMode = true;
  selectedLocalSongKeys.clear();
  if (initialKey) selectedLocalSongKeys.add(initialKey);
  renderLibraryView();
  if (typeof updateUnifiedMultiSelectBarUI === 'function') updateUnifiedMultiSelectBarUI();
  vibrate();
}

function exitLocalMultiSelectMode(silent = false) {
  if (!isLocalMultiSelectMode && selectedLocalSongKeys.size === 0) return;
  isLocalMultiSelectMode = false;
  selectedLocalSongKeys.clear();
  if (typeof updateUnifiedMultiSelectBarUI === 'function') updateUnifiedMultiSelectBarUI();
  if (!silent && currentLibCategory !== 'playlists') renderLibraryView();
}

function toggleLocalMultiSelectMode() {
  if (isLocalMultiSelectMode) exitLocalMultiSelectMode(false);
  else enterLocalMultiSelectMode(null);
}

function getLocalTrackListInCurrentContext() {
  if (activeLibGroupDetail) {
    return sortSongsByMode(filterSongsForCurrentScope(false));
  }
  return sortSongsByMode(filterSongsForCurrentScope(true));
}

function playCurrentLibContext(forceShuffle = false) {
  const songs = getLocalTrackListInCurrentContext();
  if (!songs.length) {
    showToast('Không có bài để phát');
    return;
  }
  const ctxLabel = activeLibGroupDetail ? activeLibGroupDetail.title : (currentLibCategory === 'favs' ? 'Bài hát yêu thích' : 'Thư viện nhạc');
  playLocalSongList(songs, 0, forceShuffle, ctxLabel);
}

function renderLibToolbarFromState() {
  const slot = document.getElementById('pa-lib-toolbar-slot');
  if (!slot) return;
  if (currentLibCategory === 'playlists' || !allSongs.length) {
    if (slot._lastToolbarHtml !== '') {
      slot._lastToolbarHtml = '';
      slot.innerHTML = '';
    }
    return;
  }
  const inDetail = !!activeLibGroupDetail;
  const isGroupGridCat = !inDetail && (currentLibCategory === 'folders' || currentLibCategory === 'albums' || currentLibCategory === 'artists');
  const filterActive = hasActiveLibFilters();

  const sortBtnHtml = `
    <button type="button" class="pa-tool-btn ${filterActive ? 'active' : ''}" onclick="openLibOptionsSheet('${isGroupGridCat ? 'groups' : 'tracks'}')" title="Sắp xếp & Bộ lọc" aria-label="Sắp xếp & Bộ lọc">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 15l5 5 5-5"/><path d="M7 9l5-5 5 5"/></svg>
      <span>Sắp xếp${filterActive ? ' •' : ''}</span>
    </button>
  `;
  const selectBtnHtml = !isGroupGridCat ? `
    <button type="button" class="pa-tool-btn icon-only ${isLocalMultiSelectMode ? 'active' : ''}" onclick="toggleLocalMultiSelectMode()" title="Chọn nhiều bài" aria-label="Chọn nhiều bài">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
    </button>
  ` : '';
  const albumViewBtnHtml = (!inDetail && currentLibCategory === 'albums') ? `
    <button type="button" class="pa-tool-btn icon-only" onclick="toggleLibAlbumViewMode()" title="Chuyển Lưới / Danh sách" aria-label="Chuyển Lưới / Danh sách">
      ${libAlbumViewMode === 'grid'
        ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z"/></svg>'
        : '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M3 3h8v8H3V3zm10 0h8v8h-8V3zM3 13h8v8H3v-8zm10 0h8v8h-8v-8z"/></svg>'}
    </button>
  ` : '';

  const nextHtml = inDetail
    ? `
      <div class="pa-lib-toolbar is-compact">
        <div class="pa-toolbar-group">
          ${selectBtnHtml}
          ${sortBtnHtml}
        </div>
      </div>
    `
    : `
      <div class="pa-lib-toolbar">
        <div class="pa-toolbar-cta-pair">
          <button type="button" class="pa-tool-btn primary" onclick="playCurrentLibContext(false)" title="Phát tất cả">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
            <span>Phát tất cả</span>
          </button>
          <button type="button" class="pa-tool-btn" onclick="playCurrentLibContext(true)" title="Trộn bài">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.45 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
            <span>Trộn bài</span>
          </button>
        </div>
        <div class="pa-toolbar-group">
          ${albumViewBtnHtml}
          ${selectBtnHtml}
          <button type="button" class="pa-tool-btn icon-only ${filterActive ? 'active' : ''}" onclick="openLibOptionsSheet('${isGroupGridCat ? 'groups' : 'tracks'}')" title="Sắp xếp & Bộ lọc" aria-label="Sắp xếp & Bộ lọc">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 15l5 5 5-5"/><path d="M7 9l5-5 5 5"/></svg>
          </button>
        </div>
      </div>
    `;
  if (slot._lastToolbarHtml === nextHtml) return;
  slot._lastToolbarHtml = nextHtml;
  slot.innerHTML = nextHtml;
}

function toggleLibAlbumViewMode() {
  libAlbumViewMode = (libAlbumViewMode === 'grid') ? 'list' : 'grid';
  safeSetStorage('yms_lib_album_view', libAlbumViewMode);
  renderLibraryView();
  vibrate();
}

function initLibraryDelegatedEvents() {
  const box = getLibDomRef('song-list');
  if (!box || box.dataset.libDelegated === '1') return;
  box.dataset.libDelegated = '1';

  let lpTimer = null;
  let lpTriggered = false;

  const cancelLp = () => {
    if (lpTimer) {
      clearTimeout(lpTimer);
      lpTimer = null;
    }
  };

  box.addEventListener('pointerdown', (ev) => {
    if (ev.target && ev.target.closest('button')) return;
    const card = ev.target && ev.target.closest ? ev.target.closest('.song-card[data-song-key]') : null;
    if (!card) return;
    cancelLp();
    lpTriggered = false;
    const songKey = card.dataset.songKey;
    lpTimer = setTimeout(() => {
      lpTriggered = true;
      if (!isLocalMultiSelectMode) enterLocalMultiSelectMode(songKey);
      else toggleLocalSongSelection(songKey);
    }, 430);
  }, { passive: true });

  box.addEventListener('pointerup', cancelLp, { passive: true });
  box.addEventListener('pointercancel', cancelLp, { passive: true });
  box.addEventListener('pointermove', cancelLp, { passive: true });

  box.addEventListener('click', (ev) => {
    const menuBtn = ev.target && ev.target.closest ? ev.target.closest('.pa-song-menu-btn[data-song-id]') : null;
    if (menuBtn) {
      openBottomSheet(Number(menuBtn.dataset.songId), ev);
      return;
    }
    if (ev.target && ev.target.closest('button')) return;
    const card = ev.target && ev.target.closest ? ev.target.closest('.song-card[data-song-key]') : null;
    if (!card) return;
    if (lpTriggered) {
      lpTriggered = false;
      return;
    }
    const songKey = card.dataset.songKey;
    if (isLocalMultiSelectMode) {
      toggleLocalSongSelection(songKey);
      return;
    }
    vibrate();
    if (Array.isArray(activeLibRenderedQueueSongs) && activeLibRenderedQueueSongs.length > 0 && (activeLibGroupDetail || libTrackSortMode !== 'alpha' || hasActiveLibFilters())) {
      const qIdx = activeLibRenderedQueueSongs.findIndex(x => x && x.key === songKey);
      playLocalSongList(activeLibRenderedQueueSongs, qIdx >= 0 ? qIdx : 0, false, activeLibRenderedQueueTitle);
    } else {
      const songId = Number(card.dataset.songId);
      playByIndex(songId);
      if (typeof setTab === 'function') setTab('player', document.querySelector('.nav-item'));
    }
  });
}

function buildLocalSongCardEl(song, queueSongs = null, queueTitle = '') {
  const isCurrent = (song.id === curIndex);
  const isSelected = selectedLocalSongKeys.has(song.key);
  const normChar = getFirstAlphaChar(song.title);

  const card = document.createElement('div');
  card.className = `song-card${isCurrent ? ' is-playing' : ''}${isSelected ? ' is-selected' : ''}${song.missing ? ' is-missing' : ''}`;
  card.setAttribute('data-firstchar', normChar);
  card.dataset.songKey = song.key;
  card.dataset.songId = String(song.id);

  const checkbox = document.createElement('span');
  checkbox.className = `pa-pl-checkbox${isSelected ? ' checked' : ''}`;
  if (checkbox.textContent) checkbox.textContent = '';

  const left = document.createElement('div');
  left.className = 'song-card-left';

  const thumb = document.createElement('img');
  thumb.className = 'lib-thumb';
  thumb.loading = 'lazy';
  thumb.decoding = 'async';
  thumb.alt = '';
  thumb.onerror = function () { this.onerror = null; this.src = defaultSvgCover; };
  bindSongCoverImg(thumb, song);

  const durLabel = song.duration > 0 ? ` • ${fmtTime(song.duration)}` : '';
  const fmtClass = song.missing ? 'song-fmt-pill missing-pill' : (isHiResSong(song) ? 'song-fmt-pill hires' : 'song-fmt-pill');
  const fmtText = song.missing ? 'MẤT TỆP' : formatAudioSpecShort(song);
  const fmtBadge = `<span class="${fmtClass}">${escapeHtml(fmtText)}</span>`;

  const info = document.createElement('div');
  info.className = 'song-info';
  info.innerHTML = `
    <span class="song-card-title">${escapeHtml(song.title)}</span>
    <span class="song-card-sub">${fmtBadge}<span>${escapeHtml(song.artist)}${durLabel}</span></span>
  `;

  left.appendChild(checkbox);
  left.appendChild(thumb);
  left.appendChild(info);

  const isLocalPlaying = !!(audio && !audio.paused);
  const right = document.createElement('div');
  right.style.cssText = 'display:flex; align-items:center; gap:4px; flex-shrink:0;';
  right.innerHTML = `
    <div class="eq-wave ${isCurrent && isLocalPlaying ? 'playing' : ''}" data-song-id="${song.id}"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>
    <button type="button" class="pa-song-menu-btn" data-song-id="${song.id}" style="background:none; border:none; color:var(--outline); padding:6px 8px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center;" title="Tùy chọn" aria-label="Tùy chọn">${ymsIcon('moreVertical', 19)}</button>
  `;

  card.appendChild(left);
  card.appendChild(right);
  return card;
}

function renderGroupCategoryCard(group, category, idx) {
  const normChar = getFirstAlphaChar(group.title);
  const durMin = Math.floor(group.totalSec / 60);
  const durTxt = durMin >= 60 ? `${Math.floor(durMin / 60)}g ${durMin % 60}p` : (durMin > 0 ? `${durMin}p` : '');
  const coverSrc = group.covers[0] || defaultSvgCover;
  const isArtist = category === 'artists';

  const card = document.createElement('div');
  card.className = 'pa-cat-card';
  card.setAttribute('data-firstchar', normChar);
  card.style.setProperty('--stagger-i', idx);

  const folderChip = category === 'folders'
    ? `<span class="pa-folder-chip"><svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg></span>`
    : (category === 'genres'
      ? `<span class="pa-folder-chip" style="display:inline-flex; align-items:center; justify-content:center;">${ymsIcon('musicNote', 10)}</span>`
      : '');

  card.innerHTML = `
    <div class="pa-cat-thumb${isArtist ? ' is-circle' : ''}">
      <img src="${escapeHtml(coverSrc)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;">
      ${folderChip}
    </div>
    <div class="pa-pl-info">
      <div class="pa-pl-name">${escapeHtml(group.title)}</div>
      <div class="pa-pl-sub-primary">${group.songs.length} bài hát${durTxt ? ' • ' + durTxt : ''}</div>
      ${group.sub ? `<div class="pa-pl-sub-secondary">${escapeHtml(group.sub)}</div>` : ''}
    </div>
    <div class="pa-pl-card-actions" onclick="event.stopPropagation();">
      <button type="button" class="pa-pl-quick-play" title="Phát nhóm này">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;"><path d="M8 5v14l11-7z"/></svg>
      </button>
    </div>
  `;

  const catThumbImg = card.querySelector('.pa-cat-thumb img');
  if (catThumbImg) {
    const rep = group.repSong || (group.songs && group.songs[0]) || null;
    const fp = (group.coverFps && group.coverFps[0]) || (rep && rep.coverFp) || null;
    if (fp || !rep) {
      bindSongCoverImg(catThumbImg, { coverFp: fp, coverUrl: coverSrc });
    } else {
      bindSongCoverImg(catThumbImg, { _repCandidates: group._repCandidates || [rep], coverFp: null, coverUrl: coverSrc });
    }
  }

  const quickPlayBtn = card.querySelector('.pa-pl-quick-play');
  if (quickPlayBtn) {
    quickPlayBtn.onclick = (ev) => {
      ev.stopPropagation();
      playLocalSongList(sortSongsByMode(group.songs), 0, false, `${group.title}`);
    };
  }
  card.onclick = () => openLocalCategoryDetail(category, group.key, group.title, group.sub);
  return card;
}

function renderAlbumGridCard(group, idx) {
  const normChar = getFirstAlphaChar(group.title);
  const coverSrc = group.covers[0] || defaultSvgCover;
  const card = document.createElement('div');
  card.className = 'pa-pl-card';
  card.setAttribute('data-firstchar', normChar);
  card.style.setProperty('--stagger-i', idx);

  card.innerHTML = `
    <div class="pa-pl-mosaic">
      <img src="${escapeHtml(coverSrc)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;">
      <span class="pa-pl-grid-badge">${group.songs.length} bài</span>
      <button type="button" class="pa-pl-grid-play-fab" title="Phát album">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;"><path d="M8 5v14l11-7z"/></svg>
      </button>
    </div>
    <div class="pa-pl-info">
      <div class="pa-pl-name">${escapeHtml(group.title)}</div>
      <div class="pa-pl-sub-secondary">${escapeHtml(group.sub || 'Album')}</div>
    </div>
  `;

  const albumThumbImg = card.querySelector('.pa-pl-mosaic img');
  if (albumThumbImg) {
    const rep = group.repSong || (group.songs && group.songs[0]) || null;
    const fp = (group.coverFps && group.coverFps[0]) || (rep && rep.coverFp) || null;
    if (fp || !rep) {
      bindSongCoverImg(albumThumbImg, { coverFp: fp, coverUrl: coverSrc });
    } else {
      bindSongCoverImg(albumThumbImg, { _repCandidates: group._repCandidates || [rep], coverFp: null, coverUrl: coverSrc });
    }
  }

  const playFab = card.querySelector('.pa-pl-grid-play-fab');
  if (playFab) {
    playFab.onclick = (ev) => {
      ev.stopPropagation();
      playLocalSongList(sortSongsByMode(group.songs, 'album'), 0, false, group.title);
    };
  }
  card.onclick = () => openLocalCategoryDetail('albums', group.key, group.title, group.sub);
  return card;
}

function patchLibraryRenderedSelectionAndActive(box) {
  if (!box) return;
  const cards = box.querySelectorAll('.song-card[data-song-key]');
  if (cards.length && cards[0].parentElement) {
    cards[0].parentElement.classList.toggle('pa-local-multiselect-active', !!isLocalMultiSelectMode);
  }
  const activeId = (typeof curIndex === 'number') ? curIndex : -1;
  const isLocalPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused);
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const key = card.dataset.songKey || '';
    const songId = Number(card.dataset.songId);
    const isSel = selectedLocalSongKeys.has(key);
    const isCurrent = (songId === activeId);
    card.classList.toggle('is-selected', isSel);
    card.classList.toggle('is-playing', isCurrent);
    if (card.style.borderColor) card.style.borderColor = '';
    const cb = card.querySelector('.pa-pl-checkbox');
    if (cb) {
      cb.classList.toggle('checked', isSel);
      if (cb.textContent) cb.textContent = '';
    }
    const titleEl = card.querySelector('.song-card-title');
    if (titleEl && titleEl.style.color) titleEl.style.color = '';
    const eq = card.querySelector('.eq-wave');
    if (eq) eq.classList.toggle('playing', isCurrent && isLocalPlaying);
  }
  if (typeof updateUnifiedMultiSelectBarUI === 'function') updateUnifiedMultiSelectBarUI();
}

function renderLibraryViewBase(expandAll = false) {
  if (!expandAll) {
    const foldersTabEl = getLibDomRef('tab-folders');
    if (foldersTabEl && !foldersTabEl.classList.contains('active')) {
      window._libViewDirty = true;
      return;
    }
  }
  window._libViewDirty = false;
  initLibraryDelegatedEvents();
  syncLibSearchClearState();
  const navThumbEl = document.getElementById('lib-nav-indicator');
  if (navThumbEl && !navThumbEl.classList.contains('is-ready')) {
    requestAnimationFrame(() => syncLibNavIndicator(true));
  }
  const box = getLibDomRef('song-list');
  if (box) box._plRenderSig = '';
  updateAlphaIndexVisibility();
  renderLibToolbarFromState();

  if (!allSongs.length) {
    activeLibRenderedQueueSongs = null;
    activeLibRenderedQueueTitle = '';
    if (box) {
      if (box._libRenderSig === 'empty' && box.firstElementChild) return;
      box._libRenderSig = 'empty';
      box.innerHTML = `<div style="text-align:center;color:var(--outline);padding:42px 20px;font-size:13px;">Chưa có nhạc. Chạm <b>+</b> để thêm.</div>`;
    }
    return;
  }
  const chunkSz = getLibChunkSize();
  if (expandAll === true) {
    libRenderLimit = allSongs.length;
    libGroupRenderLimit = allSongs.length;
  }

  const kw = (getLibDomRef('search-input')?.value || '').toLowerCase().trim();
  const frag = document.createDocumentFragment();
  const sortLabelMap = { alpha: 'A-Z', artist: 'Ca sĩ', album: 'Album', duration: 'Thời lượng', format: 'Định dạng', recent: 'Mới thêm' };

  if (activeLibGroupDetail && (currentLibCategory === 'folders' || currentLibCategory === 'albums' || currentLibCategory === 'artists')) {
    const d = activeLibGroupDetail;
    const animCls = libNavDirection === 'open' ? 'pa-view-enter-right' : '';
    libNavDirection = 'none';

    const groupSongs = sortSongsByMode(filterSongsForCurrentScope(false), d.category === 'albums' && libTrackSortMode === 'alpha' ? 'album' : libTrackSortMode);
    activeLibRenderedQueueSongs = groupSongs;
    activeLibRenderedQueueTitle = d.title;
    const slice = kw ? groupSongs.slice(0, Math.max(libRenderLimit, chunkSz * 2)) : groupSongs.slice(0, libRenderLimit);

    const detailSig = [
      'detail', currentLibCategory, d.key, d.title, libTrackSortMode, libFormatFilter, libGenreFilter, kw,
      isLocalMultiSelectMode ? 1 : 0, slice.length, groupSongs.length,
      slice.map(s => `${s.key}:${s.missing ? 1 : 0}:${s.title || ''}:${s.artist || ''}:${s.duration || 0}`).join('\u0001')
    ].join('|');
    if (box && box._libRenderSig === detailSig && box.firstElementChild) {
      patchLibraryRenderedSelectionAndActive(box);
      return;
    }
    if (box) box._libRenderSig = detailSig;

    const wrap = document.createElement('div');
    if (animCls) {
      wrap.className = animCls;
      bindLibViewAnimCleanup(wrap);
    }

    const catBackNames = { folders: 'Tất cả Thư mục', albums: 'Tất cả Album', artists: 'Tất cả Ca sĩ', genres: 'Tất cả Thể loại' };
    const backBar = document.createElement('div');
    backBar.className = 'pa-pl-back-bar';
    backBar.innerHTML = `
      <button type="button" class="pa-pl-back-btn" onclick="closeLocalCategoryDetail()">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
        <span>${catBackNames[d.category] || 'Danh mục'}</span>
      </button>
      <span style="font-size:11px; font-weight:800; color:var(--outline); display:inline-flex; align-items:center; gap:3px;">${ymsIcon('sortArrows', 12)} ${sortLabelMap[libTrackSortMode] || 'A-Z'}</span>
    `;
    wrap.appendChild(backBar);

    const totalSec = groupSongs.reduce((acc, s) => acc + (s.duration || 0), 0);
    const mins = Math.floor(totalSec / 60);
    const hrs = Math.floor(mins / 60);
    const durStr = hrs > 0 ? `${hrs}g ${mins % 60}p` : `${mins} phút`;
    const heroSong = groupSongs.find(s => !isDefaultCover(s.coverUrl) || s.coverFp)
      || groupSongs.find(s => s && s.uri && !s._nativeCoverChecked)
      || groupSongs[0]
      || null;
    const heroCover = (heroSong && heroSong.coverUrl) || defaultSvgCover;

    const hero = document.createElement('div');
    hero.className = 'pa-pl-hero';
    hero.innerHTML = `
      <div class="pa-pl-hero-top">
        <div class="pa-pl-mosaic pa-pl-hero-art">
          <img src="${escapeHtml(heroCover)}" loading="lazy" decoding="async" alt="" onerror="this.onerror=null;this.src=defaultSvgCover;">
        </div>
        <div class="pa-pl-hero-meta">
          <div class="pa-pl-hero-title">${escapeHtml(d.title)}</div>
          ${d.sub ? `<div class="pa-pl-hero-desc">${escapeHtml(d.sub)}</div>` : ''}
          <div class="pa-pl-hero-chips">
            <span class="pa-pl-stat-chip accent">${groupSongs.length} bài hát</span>
            ${totalSec > 0 ? `<span class="pa-pl-stat-chip">${durStr}</span>` : ''}
          </div>
        </div>
      </div>
      <div class="pa-pl-actions-bar">
        <div class="pa-pl-primary-cta-group">
          <button type="button" class="pa-pl-cta-play" onclick="playCurrentLibContext(false)">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
            <span>Phát tất cả</span>
          </button>
          <button type="button" class="pa-pl-cta-shuffle" onclick="playCurrentLibContext(true)">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.45 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
            <span>Trộn bài</span>
          </button>
        </div>
      </div>
    `;
    const heroImg = hero.querySelector('.pa-pl-hero-art img');
    if (heroImg && heroSong) {
      if (heroSong.coverFp) {
        bindSongCoverImg(heroImg, heroSong);
      } else {
        bindSongCoverImg(heroImg, { _repCandidates: groupSongs.slice(0, 4), coverFp: null, coverUrl: heroCover });
      }
    }
    wrap.appendChild(hero);

    if (!groupSongs.length) {
      const emptyEl = document.createElement('p');
      emptyEl.style.cssText = 'text-align:center; padding:24px; color:var(--outline);';
      emptyEl.innerText = 'Không tìm thấy bài phù hợp';
      wrap.appendChild(emptyEl);
      if (box) { box.innerHTML = ''; box.appendChild(wrap); }
      return;
    }

    const listEl = document.createElement('div');
    listEl.className = `lib-flat-list${isLocalMultiSelectMode ? ' pa-local-multiselect-active' : ''}`;
    slice.forEach(song => listEl.appendChild(buildLocalSongCardEl(song, groupSongs, d.title)));
    wrap.appendChild(listEl);

    if (groupSongs.length > slice.length) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'btn-tool';
      moreBtn.style.cssText = 'width:100%; padding:12px; margin-top:6px;';
      moreBtn.innerText = `Hiển thị thêm (${groupSongs.length - slice.length} bài còn lại)`;
      moreBtn.onclick = () => { libRenderLimit += chunkSz; renderLibraryView(); };
      wrap.appendChild(moreBtn);
    }

    if (box) {
      box.innerHTML = '';
      box.appendChild(wrap);
    }
    if (typeof updateUnifiedMultiSelectBarUI === 'function') updateUnifiedMultiSelectBarUI();
    return;
  }

  if (currentLibCategory === 'folders' || currentLibCategory === 'albums' || currentLibCategory === 'artists') {
    activeLibRenderedQueueSongs = null;
    activeLibRenderedQueueTitle = '';
    const baseSongs = allSongs.filter(s => s && matchesLibFormatFilter(s) && matchesLibGenreFilter(s));
    let groups = buildGroupBuckets(baseSongs, currentLibCategory);
    if (kw) {
      groups = groups.filter(g =>
        g.title.toLowerCase().includes(kw) ||
        (g.sub && g.sub.toLowerCase().includes(kw)) ||
        g.songs.some(s => (s.title && s.title.toLowerCase().includes(kw)) || (s.artist && s.artist.toLowerCase().includes(kw)))
      );
    }

    const backAnimCls = libNavDirection === 'back' ? 'pa-view-enter-left' : '';
    libNavDirection = 'none';
    const groupSlice = kw ? groups.slice(0, Math.max(libGroupRenderLimit, chunkSz * 2)) : groups.slice(0, libGroupRenderLimit);

    const groupsSig = [
      'groups', currentLibCategory, libAlbumViewMode, libGroupSortMode, libFormatFilter, libGenreFilter, kw,
      groupSlice.length, groups.length, baseSongs.length,
      groupSlice.map(g => `${g.key}:${g.songs.length}:${g.totalSec}:${g.covers[0] || ''}`).join('\u0001')
    ].join('|');
    if (box && box._libRenderSig === groupsSig && box.firstElementChild) {
      return;
    }
    if (box) box._libRenderSig = groupsSig;

    const wrap = document.createElement('div');
    if (backAnimCls) {
      wrap.className = backAnimCls;
      bindLibViewAnimCleanup(wrap);
    }

    const catNames = { folders: 'Thư mục nhạc', albums: 'Album', artists: 'Nghệ sĩ' };
    const hdr = document.createElement('div');
    hdr.className = 'pa-pl-summary';
    hdr.innerHTML = `<span>${catNames[currentLibCategory]} (${groups.length})</span><span>${baseSongs.length} bài hát</span>`;
    wrap.appendChild(hdr);

    if (!groups.length) {
      const emptyEl = document.createElement('p');
      emptyEl.style.cssText = 'text-align:center; padding:24px; color:var(--outline);';
      emptyEl.innerText = 'Không có dữ liệu phù hợp';
      wrap.appendChild(emptyEl);
      if (box) { box.innerHTML = ''; box.appendChild(wrap); }
      return;
    }

    const listBox = document.createElement('div');
    if (currentLibCategory === 'albums' && libAlbumViewMode === 'grid') {
      listBox.className = 'pa-pl-grid';
      groupSlice.forEach((g, idx) => listBox.appendChild(renderAlbumGridCard(g, idx)));
    } else {
      listBox.className = 'pa-cat-list';
      groupSlice.forEach((g, idx) => listBox.appendChild(renderGroupCategoryCard(g, currentLibCategory, idx)));
    }
    wrap.appendChild(listBox);

    if (groups.length > groupSlice.length) {
      const moreGroupBtn = document.createElement('button');
      moreGroupBtn.type = 'button';
      moreGroupBtn.className = 'btn-tool';
      moreGroupBtn.style.cssText = 'width:100%; padding:12px; margin-top:6px;';
      moreGroupBtn.innerText = `Hiển thị thêm (${groups.length - groupSlice.length} mục còn lại)`;
      moreGroupBtn.onclick = () => {
        libGroupRenderLimit += chunkSz;
        renderLibraryView();
      };
      wrap.appendChild(moreGroupBtn);
    }

    if (box) {
      box.innerHTML = '';
      box.appendChild(wrap);
    }
    return;
  }

  const filtered = sortSongsByMode(filterSongsForCurrentScope(true));
  if (!filtered.length) {
    activeLibRenderedQueueSongs = null;
    activeLibRenderedQueueTitle = '';
    const emptyFilterSig = `empty_filter|${currentLibCategory}|${libFormatFilter}|${libGenreFilter}|${kw}`;
    if (box) {
      if (box._libRenderSig === emptyFilterSig && box.firstElementChild) return;
      box._libRenderSig = emptyFilterSig;
      box.innerHTML = '<p style="text-align:center; padding:24px; color:var(--outline);">Không tìm thấy bài phù hợp</p>';
    }
    return;
  }

  const slice = kw ? filtered.slice(0, Math.max(libRenderLimit, chunkSz * 2)) : filtered.slice(0, libRenderLimit);
  const listSig = [
    'list', currentLibCategory, libTrackSortMode, libFormatFilter, libGenreFilter, kw,
    isLocalMultiSelectMode ? 1 : 0, slice.length, filtered.length,
    slice.map(s => `${s.key}:${s.missing ? 1 : 0}:${s.title || ''}:${s.artist || ''}:${s.duration || 0}`).join('\u0001')
  ].join('|');
  const queueCtxTitle = currentLibCategory === 'favs' ? 'Bài hát yêu thích' : 'Tất cả bài hát';
  activeLibRenderedQueueSongs = filtered;
  activeLibRenderedQueueTitle = queueCtxTitle;

  if (box && box._libRenderSig === listSig && box.firstElementChild) {
    patchLibraryRenderedSelectionAndActive(box);
    return;
  }
  if (box) box._libRenderSig = listSig;

  const header = document.createElement('div');
  header.className = 'pa-pl-summary';
  header.innerHTML = `<span>${currentLibCategory === 'favs' ? 'Bài hát yêu thích' : 'Tất cả bài hát'} (${filtered.length})</span><span style="display:inline-flex; align-items:center; gap:3px;">${ymsIcon('sortArrows', 12)} ${sortLabelMap[libTrackSortMode] || 'A-Z'}</span>`;
  frag.appendChild(header);

  const listContainer = document.createElement('div');
  listContainer.className = `lib-flat-list${isLocalMultiSelectMode ? ' pa-local-multiselect-active' : ''}`;
  slice.forEach(song => listContainer.appendChild(buildLocalSongCardEl(song, filtered, queueCtxTitle)));
  frag.appendChild(listContainer);

  if (filtered.length > slice.length) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn-tool';
    moreBtn.style.cssText = 'width:100%; padding:12px; margin-top:6px;';
    moreBtn.innerText = `Hiển thị thêm (${filtered.length - slice.length} bài còn lại)`;
    moreBtn.onclick = () => {
      libRenderLimit += chunkSz;
      renderLibraryView();
    };
    frag.appendChild(moreBtn);
  }

  if (box) {
    box.innerHTML = '';
    box.appendChild(frag);
  }
  if (typeof updateUnifiedMultiSelectBarUI === 'function') updateUnifiedMultiSelectBarUI();
}
var renderLibraryView = renderLibraryViewBase;

function initAlphabetScrubber() {
  const alphaBox = document.getElementById('alpha-index');
  const bubble = document.getElementById('alpha-bubble');
  if (!alphaBox || alphaBox.dataset.alphaBound === '1') return;
  alphaBox.dataset.alphaBound = '1';

  const chars = '#ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const frag = document.createDocumentFragment();
  chars.forEach(ch => {
    const span = document.createElement('span');
    span.innerText = ch;
    span.dataset.char = ch;
    frag.appendChild(span);
  });
  alphaBox.innerHTML = '';
  alphaBox.appendChild(frag);

  let lastChar = '';
  let hideTimer = null;

  const jumpToChar = (clientY) => {
    const rect = alphaBox.getBoundingClientRect();
    if (!rect.height) return;
    const ratio = Math.max(0, Math.min(0.999, (clientY - rect.top) / rect.height));
    const idx = Math.floor(ratio * chars.length);
    const ch = chars[idx];
    if (!ch || ch === lastChar) return;
    lastChar = ch;

    alphaBox.querySelectorAll('span').forEach(s => s.classList.toggle('active-char', s.dataset.char === ch));
    if (bubble) {
      bubble.innerText = ch;
      bubble.classList.add('show');
    }
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (bubble) bubble.classList.remove('show');
      alphaBox.querySelectorAll('span').forEach(s => s.classList.remove('active-char'));
      lastChar = '';
    }, 700);

    const chunkSz = getLibChunkSize();
    const isGroupView = !activeLibGroupDetail && (currentLibCategory === 'folders' || currentLibCategory === 'albums' || currentLibCategory === 'artists');
    if (isGroupView) {
      const baseSongs = allSongs.filter(s => s && matchesLibFormatFilter(s) && matchesLibGenreFilter(s));
      const groups = buildGroupBuckets(baseSongs, currentLibCategory);
      if (groups.length > libGroupRenderLimit) {
        let matchIdx = groups.findIndex(g => getFirstAlphaChar(g.title) >= ch);
        if (matchIdx === -1) matchIdx = groups.length - 1;
        if (matchIdx + 12 > libGroupRenderLimit) {
          libGroupRenderLimit = Math.min(groups.length, matchIdx + chunkSz);
          renderLibraryView(false);
        }
      }
    } else if (currentLibCategory !== 'playlists') {
      const list = getLocalTrackListInCurrentContext();
      if (list.length > libRenderLimit) {
        let matchIdx = list.findIndex(s => getFirstAlphaChar(s.title) >= ch);
        if (matchIdx === -1) matchIdx = list.length - 1;
        if (matchIdx + 12 > libRenderLimit) {
          libRenderLimit = Math.min(list.length, matchIdx + chunkSz);
          renderLibraryView(false);
        }
      }
    }

    const selector = `.song-card[data-firstchar="${ch}"], .pa-cat-card[data-firstchar="${ch}"], .pa-pl-card[data-firstchar="${ch}"], .pa-pl-track-row[data-firstchar="${ch}"]`;
    let target = document.querySelector(selector);
    if (!target) {
      const allIndexed = Array.from(document.querySelectorAll('[data-firstchar]'));
      target = allIndexed.find(el => el.dataset.firstchar >= ch) || allIndexed[allIndexed.length - 1];
    }
    if (target) {
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
      vibrate();
    }
  };

  alphaBox.addEventListener('touchstart', e => { jumpToChar(e.touches[0].clientY); }, { passive: true });
  alphaBox.addEventListener('touchmove', e => { jumpToChar(e.touches[0].clientY); }, { passive: true });
  alphaBox.addEventListener('click', e => { jumpToChar(e.clientY); });
}

let searchDebounceTimer = null;
function debouncedFilterSongs() {
  syncLibSearchClearState();
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    const chunkSz = getLibChunkSize();
    libRenderLimit = chunkSz;
    libGroupRenderLimit = chunkSz;
    renderLibraryView();
  }, 110);
}

function openMetadataEditor() {
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (selectedSheetSongIdx !== -1 && allSongs[selectedSheetSongIdx]) {
    const song = allSongs[selectedSheetSongIdx];
    const tEl = document.getElementById('edit-meta-title');
    const aEl = document.getElementById('edit-meta-artist');
    const alEl = document.getElementById('edit-meta-album');
    const gEl = document.getElementById('edit-meta-genre');
    if (tEl) tEl.value = song.title;
    if (aEl) aEl.value = song.artist || '';
    if (alEl) alEl.value = song.album || '';
    if (gEl) gEl.value = song.genre || '';
    if (typeof pushOverlayState === 'function') pushOverlayState('modal');
    const bd = document.getElementById('sheet-backdrop');
    const md = document.getElementById('metadata-modal');
    if (bd) bd.classList.add('active');
    if (md) md.classList.add('active');
  }
}

function saveMetadataChanges() {
  if (selectedSheetSongIdx === -1 || !allSongs[selectedSheetSongIdx]) return;
  const song = allSongs[selectedSheetSongIdx];
  const tEl = document.getElementById('edit-meta-title');
  const aEl = document.getElementById('edit-meta-artist');
  const alEl = document.getElementById('edit-meta-album');
  const gEl = document.getElementById('edit-meta-genre');
  if (tEl) {
    song.title = tEl.value.trim() || song.title;
    song.titleSource = 'custom';
  }
  if (aEl) {
    song.artist = aEl.value.trim() || song.artist;
    song.artistSource = 'custom';
  }
  if (alEl) song.album = alEl.value.trim() || song.album;
  if (gEl) song.genre = gEl.value.trim() || 'Chưa phân loại';
  song.metaVer = YMS_META_SCANNER_VERSION;

  const metaEntry = { title: song.title, artist: song.artist, album: song.album, genre: song.genre };
  customMetaDb[song.key] = metaEntry;
  customMetaDb[song.fileName] = metaEntry;
  safeSetStorage('yms_custom_meta', JSON.stringify(customMetaDb));
  persistSongMetaBatch([{ ...song, order: song.id, _newThumbBlob: null, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);

  if (selectedSheetSongIdx === curIndex) {
    if (typeof checkTitleMarquee === 'function') checkTitleMarquee(song.title);
    const artistEl = document.getElementById('artist');
    const hvTitle = document.getElementById('hv-title');
    const hvArtist = document.getElementById('hv-artist');
    if (artistEl) artistEl.innerText = song.artist;
    if (hvTitle) hvTitle.innerText = song.title;
    if (hvArtist) hvArtist.innerText = song.artist;
    updateLyricsHeaderInfo(song.title, song.artist);
  }
  markLibraryStatsDirty();
  renderLibraryView();
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  showToast('Đã cập nhật');
  vibrate();
}

let _lastHighlightedLibSongId = -1;
function updateLibraryNowPlayingState() {
  const box = getLibDomRef('song-list');
  if (!box) return;
  const activeId = (typeof curIndex === 'number') ? curIndex : -1;
  const isLocalPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused);

  const toggleCardHighlight = (id, on) => {
    if (id < 0) return;
    const card = box.querySelector(`.song-card[data-song-id="${id}"]`);
    if (!card) return;
    card.classList.toggle('is-playing', !!on);
    if (card.style.borderColor) card.style.borderColor = '';
    const titleEl = card.querySelector('.song-card-title');
    if (titleEl && titleEl.style.color) titleEl.style.color = '';
    const eq = card.querySelector('.eq-wave');
    if (eq) eq.classList.toggle('playing', on && isLocalPlaying);
  };

  if (_lastHighlightedLibSongId !== activeId && _lastHighlightedLibSongId >= 0) {
    toggleCardHighlight(_lastHighlightedLibSongId, false);
  }
  toggleCardHighlight(activeId, true);
  _lastHighlightedLibSongId = activeId;
}

function initLibraryScanner() {
  configureLibraryPickerMode();
  initLibraryDelegatedEvents();
  initAlphabetScrubber();
  updateAlphaIndexVisibility();
}

window.initLibraryScanner = initLibraryScanner;
window.updateLibraryNowPlayingState = updateLibraryNowPlayingState;
