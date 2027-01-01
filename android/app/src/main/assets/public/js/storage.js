/* ==========================================================================
   YMS Storage Engine (IndexedDB-first + Playback State Persistence + Backup)
   - Stores large datasets (library metadata, lyrics cache, thumbnail cache) in IDB
   - Never copies full audio files or audio blobs into private app storage
   - Uses chunked pagination/yielding when reading large libraries into RAM
   - LocalStorage reserved strictly for small non-sensitive UI preferences
   ========================================================================== */
(function (root) {
  'use strict';

  var cfgStorage = (root.YMS_CONFIG && root.YMS_CONFIG.storage) || {};
  var DB_NAME = 'YMS_Hybrid_Lite_DB';
  var DB_VERSION = 5;
  var COVER_THUMB_CACHE_MAX = cfgStorage.maxRamCoverEntries || 160;
  var LYRICS_CACHE_MAX = 150;
  var LIBRARY_PAGE_SIZE = cfgStorage.libraryPageSize || 120;

  root.DB_NAME = DB_NAME;
  root.DB_VERSION = DB_VERSION;
  root.COVER_THUMB_CACHE_MAX = COVER_THUMB_CACHE_MAX;
  root.LYRICS_CACHE_MAX = LYRICS_CACHE_MAX;

  root.idb = null;
  root.currentDirHandle = null;
  root.scanAbortController = null;
  root.coverThumbCache = new Map();
  root.activeCoverUrls = new Set();
  root.pendingCoverQueue = new Map();
  root.coverHydrationTimer = null;
  root.coverObserver = null;

  var PLAYBACK_STATE_STORAGE_KEY = 'yms_playback_state_v1';
  var savePlaybackStateTimer = null;
  var playbackStateRestored = false;

  root.isActivePlayerCoverUrl = function (url) {
    if (!url || !url.startsWith('blob:')) return false;
    var imgs = [root.artImg, root.bgBlur, root.miniArt, root.lrcHeaderArt].filter(Boolean);
    return imgs.some(function (el) { return el.src === url; });
  };

  root.rememberCoverThumb = function (fp, url, blob) {
    if (!fp || !url) return;
    var maxCoverEntries = Number(root.COVER_THUMB_CACHE_MAX) || COVER_THUMB_CACHE_MAX;
    if (root.coverThumbCache.has(fp)) {
      var prev = root.coverThumbCache.get(fp);
      root.coverThumbCache.delete(fp);
      root.coverThumbCache.set(fp, { url: url, blob: blob || prev.blob });
      return;
    }
    if (root.coverThumbCache.size >= maxCoverEntries) {
      var oldestKey = root.coverThumbCache.keys().next().value;
      var oldestVal = root.coverThumbCache.get(oldestKey);
      root.coverThumbCache.delete(oldestKey);
      if (oldestVal && oldestVal.url && oldestVal.url.startsWith('blob:')) {
        if (root.isActivePlayerCoverUrl(oldestVal.url)) {
          root.coverThumbCache.set(oldestKey, oldestVal);
          var secondKey = root.coverThumbCache.keys().next().value;
          if (secondKey && secondKey !== oldestKey) {
            var secondVal = root.coverThumbCache.get(secondKey);
            root.coverThumbCache.delete(secondKey);
            if (secondVal && secondVal.url && secondVal.url.startsWith('blob:') && !root.isActivePlayerCoverUrl(secondVal.url)) {
              root.activeCoverUrls.delete(secondVal.url);
              URL.revokeObjectURL(secondVal.url);
            }
          }
        } else {
          root.activeCoverUrls.delete(oldestVal.url);
          URL.revokeObjectURL(oldestVal.url);
        }
      }
    }
    root.coverThumbCache.set(fp, { url: url, blob: blob });
  };

  root.clearUnusedRamCaches = function () {
    root.coverThumbCache.forEach(function (val, key) {
      if (val && val.url && val.url.startsWith('blob:') && !root.isActivePlayerCoverUrl(val.url)) {
        root.activeCoverUrls.delete(val.url);
        URL.revokeObjectURL(val.url);
        root.coverThumbCache.delete(key);
      }
    });
  };

  root.registerCoverBlobUrl = function (blob) {
    if (!(blob instanceof Blob)) return root.defaultSvgCover;
    var url = URL.createObjectURL(blob);
    root.activeCoverUrls.add(url);
    return url;
  };

  root.initIndexedDB = function () {
    return new Promise(function (resolve) {
      if (typeof window === 'undefined' || !window.indexedDB) {
        if (root.YMSLogger) root.YMSLogger.warn('Storage', 'IndexedDB unavailable in this runtime');
        return resolve(null);
      }

      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains('sys_handles')) db.createObjectStore('sys_handles');
        if (!db.objectStoreNames.contains('songs_meta')) db.createObjectStore('songs_meta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('cover_thumbs')) db.createObjectStore('cover_thumbs', { keyPath: 'fp' });
        if (!db.objectStoreNames.contains('lyrics_cache')) db.createObjectStore('lyrics_cache', { keyPath: 'key' });
      };
      req.onsuccess = async function (e) {
        root.idb = e.target.result;
        await root.loadPersistedLibraryFromDB();
        var nativeReconcileSnap = null;
        if (typeof root.shouldUseNativeLocalAudioEngine === 'function' &&
            root.shouldUseNativeLocalAudioEngine() &&
            typeof root.reconcileWithNativePlaybackState === 'function') {
          try {
            nativeReconcileSnap = await root.reconcileWithNativePlaybackState('startup_idb_hydrated');
          } catch (err) {}
        }
        var nativeActiveLocal = !!(
          nativeReconcileSnap &&
          nativeReconcileSnap.available &&
          nativeReconcileSnap.nativeEngineActive &&
          nativeReconcileSnap.source === 'local' &&
          nativeReconcileSnap.hasTrack
        );
        if (!nativeActiveLocal && typeof root.tryRestorePersistedPlaybackState === 'function') {
          root.tryRestorePersistedPlaybackState();
        }
        if (typeof root.ensureDefaultIdlePlayerVisuals === 'function') {
          root.ensureDefaultIdlePlayerVisuals();
        }
        if (typeof root.hasCapacitorLocalMusicBridge === 'function' && root.hasCapacitorLocalMusicBridge()) {
          try {
            var pRes = await root.YMSNativeBridge.hasPersistedMusicAccess();
            var hasPerm = !!(pRes && pRes.granted);
            if (!hasPerm && root.allSongs.some(function (s) { return s && s.uri; })) {
              if (typeof root.setLibraryPermissionWarning === 'function') root.setLibraryPermissionWarning(true);
            } else if (hasPerm && typeof root.syncNativeLibrary === 'function') {
              setTimeout(function () {
                if (typeof root.syncNativeLibrary === 'function') root.syncNativeLibrary(true);
              }, 1200);
            }
          } catch (err) {}
        } else if (typeof root.hasNativeMusicBridge === 'function' && root.hasNativeMusicBridge()) {
          var b = typeof root.getAndroidBridge === 'function' ? root.getAndroidBridge() : null;
          var legacyPerm = true;
          if (b && typeof b.hasPersistedAccess === 'function') {
            try { legacyPerm = !!b.hasPersistedAccess(); } catch (err) {}
          }
          if (!legacyPerm && root.allSongs.length > 0) {
            if (typeof root.setLibraryPermissionWarning === 'function') root.setLibraryPermissionWarning(true);
          } else if (typeof root.syncNativeLibrary === 'function') {
            setTimeout(function () {
              if (typeof root.syncNativeLibrary === 'function') root.syncNativeLibrary(true);
            }, 1200);
          }
        }
        resolve(root.idb);
      };
      req.onerror = function () { resolve(null); };
    });
  };

  /* Paginated / batched hydration so RAM & UI stay responsive for large collections */
  function mapPersistedSongRecord(rec, idx) {
    var c = root.customMetaDb[rec.key] || root.customMetaDb[rec.fileName] || root.customMetaDb[rec.uri] || {};
    var sanitize = typeof root.sanitizeMetadataField === 'function' ? root.sanitizeMetadataField : null;
    var targetMetaVer = root.YMS_META_SCANNER_VERSION || 2;
    var recMetaVer = Number(rec.metaVer || 0);
    var coverUrl = rec.coverUrl || root.defaultSvgCover;
    if (rec.coverFp && root.coverThumbCache.has(rec.coverFp)) {
      coverUrl = root.coverThumbCache.get(rec.coverFp).url;
    } else if (rec.thumbBlob instanceof Blob) {
      coverUrl = root.registerCoverBlobUrl(rec.thumbBlob);
    } else if (rec.uri && typeof root.hasNativeMusicBridge === 'function' && root.hasNativeMusicBridge() && !rec.coverFp) {
      coverUrl = typeof root.resolveNativeCoverUrl === 'function'
        ? root.resolveNativeCoverUrl(rec, rec.id || rec.uri)
        : root.defaultSvgCover;
    }
    var fallbackTitle = (typeof root.stripFilenameToBase === 'function' && rec.fileName)
      ? root.stripFilenameToBase(rec.fileName).base
      : (rec.fileName || 'Unknown');
    var rawTitle = c.title || (sanitize ? sanitize(rec.title, 'title') : rec.title) || fallbackTitle || 'Unknown';
    var rawArtist = c.artist || (sanitize ? sanitize(rec.artist, 'artist') : rec.artist) || 'Nghệ sĩ chưa biết';
    var rawAlbum = c.album || (sanitize ? sanitize(rec.album, 'album') : rec.album) || rec.folder || 'Album chưa biết';
    var rawGenre = c.genre || (sanitize ? sanitize(rec.genre, 'genre') : rec.genre) || 'Chưa phân loại';
    var nativeHydrated = !!rec.nativeMetaHydrated;
    if (rec.uri && recMetaVer < targetMetaVer && !c.title && !c.artist) {
      nativeHydrated = false;
    }
    return {
      id: idx,
      key: rec.key,
      uri: rec.uri || null,
      sourceType: rec.sourceType || (rec.uri ? 'saf' : 'fsa'),
      path: rec.path,
      folderPath: rec.folderPath || rec.folder || '',
      size: rec.size || 0,
      lastModified: rec.lastModified || 0,
      addedAt: rec.addedAt || rec.lastModified || 0,
      format: rec.format || ((rec.fileName || '').split('.').pop() || 'AUDIO').toUpperCase(),
      sampleRate: rec.sampleRate || 44100,
      bitrate: rec.bitrate || 0,
      bitDepth: rec.bitDepth || 0,
      duration: rec.duration || 0,
      title: rawTitle,
      artist: rawArtist,
      album: rawAlbum,
      genre: rawGenre,
      titleSource: c.title ? 'custom' : (rec.titleSource || null),
      artistSource: c.artist ? 'custom' : (rec.artistSource || null),
      metaVer: recMetaVer,
      year: rec.year || null,
      trackNo: rec.trackNo || 0,
      folder: rec.folder,
      fileName: rec.fileName,
      missing: !!rec.missing,
      albumId: (typeof rec.albumId === 'number' && rec.albumId > 0) ? rec.albumId : -1,
      coverUri: rec.coverUri || null,
      coverSource: rec.coverSource || null,
      coverFp: rec.coverFp || null,
      coverUrl: coverUrl,
      lrcUri: rec.lrcUri || null,
      hasLrc: !!(rec.lrcText || rec.hasLrc || rec.lrcUri),
      lrcText: null,
      _nativeMetaHydrated: nativeHydrated
    };
  }

  root.loadPersistedLibraryPageFromDB = function (offset, limit) {
    var off = Math.max(0, Number(offset) || 0);
    var lim = Math.max(1, Number(limit) || LIBRARY_PAGE_SIZE);
    return new Promise(function (resolve) {
      if (!root.idb) return resolve({ items: [], hasMore: false });
      try {
        var tx = root.idb.transaction(['songs_meta'], 'readonly');
        var store = tx.objectStore('songs_meta');
        var items = [];
        var skipped = 0;
        var hasMore = false;
        var req = store.openCursor();
        req.onsuccess = function (ev) {
          var cursor = ev.target.result;
          if (!cursor) return;
          if (skipped < off) {
            skipped++;
            cursor.continue();
            return;
          }
          if (items.length < lim) {
            items.push(cursor.value);
            cursor.continue();
          } else {
            hasMore = true;
          }
        };
        tx.oncomplete = function () { resolve({ items: items, hasMore: hasMore }); };
        tx.onerror = function () { resolve({ items: [], hasMore: false }); };
      } catch (e) {
        resolve({ items: [], hasMore: false });
      }
    });
  };

  root.loadPersistedLibraryFromDB = function () {
    return new Promise(function (resolve) {
      if (!root.idb) return resolve();
      var tx = root.idb.transaction(['songs_meta', 'sys_handles'], 'readonly');
      var metaStore = tx.objectStore('songs_meta');
      var handleReq = tx.objectStore('sys_handles').get('root_dir');
      var records = [];

      var cursorReq = metaStore.openCursor();
      cursorReq.onsuccess = function (ev) {
        var cursor = ev.target.result;
        if (cursor) {
          var v = cursor.value;
          // Exclude heavy lrcText from bulk RAM array; keep lightweight presence flag
          records.push({
            key: v.key,
            uri: v.uri,
            sourceType: v.sourceType,
            order: v.order,
            path: v.path,
            folderPath: v.folderPath,
            size: v.size,
            lastModified: v.lastModified,
            addedAt: v.addedAt,
            format: v.format,
            sampleRate: v.sampleRate,
            bitrate: v.bitrate,
            bitDepth: v.bitDepth,
            duration: v.duration,
            title: v.title,
            artist: v.artist,
            album: v.album,
            genre: v.genre,
            titleSource: v.titleSource || null,
            artistSource: v.artistSource || null,
            metaVer: Number(v.metaVer || 0),
            year: v.year,
            trackNo: v.trackNo,
            folder: v.folder,
            fileName: v.fileName,
            missing: v.missing,
            albumId: (typeof v.albumId === 'number' && v.albumId > 0) ? v.albumId : -1,
            coverUri: v.coverUri || null,
            coverSource: v.coverSource || null,
            coverFp: v.coverFp,
            coverUrl: v.coverUrl,
            lrcUri: v.lrcUri || null,
            hasLrc: !!(v.lrcText || v.lrcUri),
            lrcText: !!v.lrcText,
            nativeMetaHydrated: !!v.nativeMetaHydrated
          });
          cursor.continue();
        }
      };

      handleReq.onsuccess = async function () {
        if (handleReq.result) {
          root.currentDirHandle = handleReq.result;
          try {
            var perm = await root.currentDirHandle.queryPermission({ mode: 'read' });
            if (perm !== 'granted') {
              if (typeof root.setLibraryPermissionWarning === 'function') root.setLibraryPermissionWarning(true);
            }
          } catch (e) {}
        }
      };

      tx.oncomplete = function () {
        if (records.length > 0) {
          records.sort(function (a, b) { return (a.order != null ? a.order : 0) - (b.order != null ? b.order : 0); });
          root.allSongs = records.map(mapPersistedSongRecord);
          if (typeof root.reconcileAndRepairLegacyLibraryMetadata === 'function') {
            root.reconcileAndRepairLegacyLibraryMetadata();
          }
          if (typeof root.scheduleNativeMetadataBatchHydration === 'function') {
            setTimeout(function () {
              if (!root.isImporting && typeof root.scheduleNativeMetadataBatchHydration === 'function') {
                root.scheduleNativeMetadataBatchHydration();
              }
            }, 1800);
          }
        } else {
          root.allSongs = [];
          if (typeof root.setLibraryPermissionWarning === 'function') root.setLibraryPermissionWarning(false);
        }
        if (typeof root.markLibraryStatsDirty === 'function') root.markLibraryStatsDirty();
        if (typeof root.updateLibraryStatsBar === 'function') root.updateLibraryStatsBar(true);
        if (typeof root.updateMissingFilesBanner === 'function') root.updateMissingFilesBanner();
        if (typeof root.renderLibraryView === 'function') root.renderLibraryView();
        if (typeof root.updateMiniPlayerVisibility === 'function') root.updateMiniPlayerVisibility();
        resolve();
      };
      tx.onerror = function () { resolve(); };
    });
  };

  root.reconnectDirectoryPermission = async function () {
    if (typeof root.hasNativeMusicBridge === 'function' && root.hasNativeMusicBridge()) {
      if (typeof root.setLibraryPermissionWarning === 'function') root.setLibraryPermissionWarning(false);
      if (typeof root.requestNativeSafFolder === 'function' && !root.requestNativeSafFolder()) {
        if (typeof root.syncNativeLibrary === 'function') await root.syncNativeLibrary(false);
      }
      return;
    }
    if (!root.currentDirHandle) {
      if (typeof root.triggerAddMoreMusic === 'function') root.triggerAddMoreMusic();
      return;
    }
    try {
      var perm = await root.currentDirHandle.requestPermission({ mode: 'read' });
      if (perm === 'granted') {
        if (typeof root.setLibraryPermissionWarning === 'function') root.setLibraryPermissionWarning(false);
        root.showToast('Đã khôi phục quyền truy cập thư mục');
        if (typeof root.rescanLibraryIncremental === 'function') root.rescanLibraryIncremental();
      }
    } catch (e) {
      root.showToast('Hãy chọn lại thư mục nhạc');
    }
  };

  root.persistSongMetaBatch = async function (records) {
    if (!root.idb || !records || !records.length) return;
    var CHUNK_SIZE = 200;
    var hasThumbsStore = root.idb.objectStoreNames.contains('cover_thumbs');
    for (var start = 0; start < records.length; start += CHUNK_SIZE) {
      var slice = records.slice(start, start + CHUNK_SIZE);
      await new Promise(function (resolve) {
        try {
          var tx = root.idb.transaction(hasThumbsStore ? ['songs_meta', 'cover_thumbs'] : ['songs_meta'], 'readwrite');
          var metaStore = tx.objectStore('songs_meta');
          var thumbStore = hasThumbsStore ? tx.objectStore('cover_thumbs') : null;

          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
          tx.onabort = function () { resolve(); };

          slice.forEach(function (r) {
            if (!r || !r.key) return;
            if (thumbStore && r.coverFp && r._newThumbBlob instanceof Blob) {
              thumbStore.put({ fp: r.coverFp, blob: r._newThumbBlob });
            }
            var writeRecord = function (preservedLrc) {
              var finalLrc = r.lrcText ? String(r.lrcText).slice(0, 65536) : (preservedLrc || null);
              var cleanRecord = {
                key: r.key,
                uri: r.uri || null,
                sourceType: r.sourceType || null,
                order: r.order,
                path: r.path,
                folderPath: r.folderPath || r.folder || '',
                size: r.size,
                lastModified: r.lastModified,
                addedAt: r.addedAt || r.lastModified || Date.now(),
                format: r.format,
                sampleRate: r.sampleRate,
                bitrate: r.bitrate,
                bitDepth: r.bitDepth,
                duration: r.duration,
                title: r.title,
                artist: r.artist,
                album: r.album,
                genre: r.genre || 'Chưa phân loại',
                titleSource: r.titleSource || null,
                artistSource: r.artistSource || null,
                metaVer: Number(r.metaVer || 0),
                year: r.year || null,
                trackNo: r.trackNo || 0,
                folder: r.folder,
                fileName: r.fileName,
                missing: !!r.missing,
                albumId: (typeof r.albumId === 'number' && r.albumId > 0) ? r.albumId : -1,
                coverUri: r.coverUri || null,
                coverSource: r.coverSource || null,
                coverFp: r.coverFp || null,
                coverUrl: (r.coverUrl && !String(r.coverUrl).startsWith('blob:')) ? r.coverUrl : null,
                lrcUri: r.lrcUri || null,
                lrcText: finalLrc,
                nativeMetaHydrated: !!r._nativeMetaHydrated
              };
              metaStore.put(cleanRecord);
            };

            if (!r._clearLrc && !r.lrcText) {
              var getReq = metaStore.get(r.key);
              getReq.onsuccess = function () { writeRecord(getReq.result ? getReq.result.lrcText : null); };
              getReq.onerror = function () { writeRecord(null); };
            } else {
              writeRecord(null);
            }
          });
        } catch (e) {
          resolve();
        }
      });
    }
  };

  root.deleteSongMetaKeys = function (keys) {
    if (!root.idb || !keys || !keys.length) return;
    try {
      var tx = root.idb.transaction('songs_meta', 'readwrite');
      var store = tx.objectStore('songs_meta');
      for (var i = 0; i < keys.length; i++) store.delete(keys[i]);
    } catch (e) {}
  };

  root.updateMissingFilesBanner = function () {
    var banner = document.getElementById('missing-files-banner');
    var txt = document.getElementById('missing-files-banner-text');
    var missingCount = root.allSongs.filter(function (s) { return s && s.missing; }).length;
    if (txt && missingCount > 0) {
      txt.innerText = 'Phát hiện ' + missingCount + ' bài hát bị mất đường dẫn hoặc đã bị xóa khỏi thiết bị';
    }
    if (typeof root.updateLibraryStatusBanner === 'function') {
      root.updateLibraryStatusBanner();
    } else if (banner) {
      banner.classList.toggle('active', missingCount > 0);
    }
  };

  root.deleteLibrarySongsByKeys = function (keys) {
    var keySet = new Set(Array.isArray(keys) ? keys : [keys]);
    if (!keySet.size) return 0;
    var playingSongKey = (root.curIndex >= 0 && root.allSongs[root.curIndex]) ? root.allSongs[root.curIndex].key : null;
    var removedCount = 0;

    root.allSongs = root.allSongs.filter(function (s) {
      if (!s || keySet.has(s.key)) { removedCount++; return false; }
      return true;
    });
    root.allSongs.forEach(function (s, idx) { s.id = idx; });

    if (playingSongKey) {
      if (keySet.has(playingSongKey)) {
        if (root.audio && !root.audio.paused) root.audio.pause();
        root.curIndex = -1;
      } else {
        root.curIndex = root.allSongs.findIndex(function (s) { return s.key === playingSongKey; });
      }
    }

    root.deleteSongMetaKeys(Array.from(keySet));
    if (typeof root.markLibraryStatsDirty === 'function') root.markLibraryStatsDirty();
    root.updateMissingFilesBanner();
    if (typeof root.updateLibraryStatsBar === 'function') root.updateLibraryStatsBar(true);
    if (typeof root.updateMiniPlayerVisibility === 'function') root.updateMiniPlayerVisibility();
    if (typeof root.renderLibraryView === 'function') root.renderLibraryView();
    return removedCount;
  };

  root.pruneMissingLibraryTracks = function () {
    var missingKeys = root.allSongs.filter(function (s) { return s && s.missing; }).map(function (s) { return s.key; });
    if (!missingKeys.length) {
      root.updateMissingFilesBanner();
      root.showToast('Không có bài hát lỗi nào cần dọn dẹp');
      return;
    }
    var n = root.deleteLibrarySongsByKeys(missingKeys);
    root.showToast('Đã dọn ' + n + ' bài hát bị mất đường dẫn khỏi thư viện');
    root.vibrate();
  };

  root.getSongLrcFromDB = function (songKey) {
    return new Promise(function (resolve) {
      if (!root.idb || !songKey) return resolve(null);
      try {
        var tx = root.idb.transaction('songs_meta', 'readonly');
        var req = tx.objectStore('songs_meta').get(songKey);
        req.onsuccess = function () { resolve(req.result && req.result.lrcText ? req.result.lrcText : null); };
        req.onerror = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  };

  root.getLyricsCacheKey = function (song) {
    if (!song) return '';
    return song.key || song.fileName || '';
  };

  root.getCachedLyricsFromDB = function (cacheKey) {
    return new Promise(function (resolve) {
      if (!root.idb || !cacheKey) return resolve(null);
      try {
        var tx = root.idb.transaction('lyrics_cache', 'readonly');
        var req = tx.objectStore('lyrics_cache').get(cacheKey);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  };

  root.saveCachedLyricsToDB = function (cacheKey, lrcArray, songMeta) {
    if (!root.idb || !cacheKey || !lrcArray || !lrcArray.length) return;
    try {
      var tx = root.idb.transaction('lyrics_cache', 'readwrite');
      var store = tx.objectStore('lyrics_cache');
      var entry = { key: cacheKey, ts: Date.now(), data: lrcArray };
      if (songMeta) entry.meta = songMeta;
      store.put(entry);

      var maxLyricsEntries = Number(root.LYRICS_CACHE_MAX) || LYRICS_CACHE_MAX;
      var countReq = store.count();
      countReq.onsuccess = function () {
        var total = countReq.result || 0;
        if (total <= maxLyricsEntries) return;
        var entries = [];
        var cursorReq = store.openCursor();
        cursorReq.onsuccess = function (ev) {
          var cursor = ev.target.result;
          if (cursor) {
            entries.push({ key: cursor.key, ts: cursor.value ? (cursor.value.ts || 0) : 0 });
            cursor.continue();
          } else if (entries.length > maxLyricsEntries) {
            entries.sort(function (a, b) { return a.ts - b.ts; });
            var excess = entries.length - maxLyricsEntries;
            for (var i = 0; i < excess; i++) store.delete(entries[i].key);
          }
        };
      };
    } catch (e) {}
  };

  root.getSongFileObject = async function (song) {
    if (!song) return null;
    song._accessError = null;
    if (root.sessionFileMap.has(song.key)) {
      song.missing = false;
      return root.sessionFileMap.get(song.key);
    }
    if (song.handle && song.handle.getFile) {
      try {
        if (await song.handle.queryPermission({ mode: 'read' }) !== 'granted') {
          var p = await song.handle.requestPermission({ mode: 'read' });
          if (p !== 'granted') { song._accessError = 'permission_denied'; return null; }
        }
        var f = await song.handle.getFile();
        song.missing = false;
        root.sessionFileMap.set(song.key, f);
        return f;
      } catch (err) {
        if (err && err.name === 'NotFoundError') {
          song.missing = true;
          song._accessError = 'not_found';
          root.updateMissingFilesBanner();
        } else {
          song._accessError = 'permission_denied';
        }
        return null;
      }
    }
    if (root.currentDirHandle) {
      try {
        if (await root.currentDirHandle.queryPermission({ mode: 'read' }) !== 'granted') {
          var dirPerm = await root.currentDirHandle.requestPermission({ mode: 'read' });
          if (dirPerm !== 'granted') { song._accessError = 'permission_denied'; return null; }
        }
        var parts = song.key.split('/').filter(Boolean);
        var dir = root.currentDirHandle;
        for (var i = 0; i < parts.length - 1; i++) {
          dir = await dir.getDirectoryHandle(parts[i]);
        }
        var fh = await dir.getFileHandle(parts[parts.length - 1]);
        song.handle = fh;
        var fileObj = await fh.getFile();
        song.missing = false;
        root.sessionFileMap.set(song.key, fileObj);
        return fileObj;
      } catch (err) {
        if (err && err.name === 'NotFoundError') {
          song.missing = true;
          song._accessError = 'not_found';
          root.updateMissingFilesBanner();
        } else {
          song._accessError = 'permission_denied';
        }
        return null;
      }
    }
    song._accessError = 'expired';
    return null;
  };

  /* Playback State Persistence across app restarts */
  function serializeQueueItemForStorage(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.source === 'youtube' || item.videoId) {
      return {
        source: 'youtube',
        videoId: item.videoId,
        title: item.title || '',
        artist: item.artist || item.channelTitle || '',
        channelTitle: item.channelTitle || item.artist || '',
        thumbnail: item.thumbnail || '',
        duration: Number(item.duration || 0)
      };
    }
    return {
      source: 'local',
      key: item.key || '',
      fileName: item.fileName || '',
      title: item.title || '',
      artist: item.artist || '',
      album: item.album || '',
      duration: Number(item.duration || 0)
    };
  }

  root.savePlaybackStateNow = function () {
    if (savePlaybackStateTimer) {
      clearTimeout(savePlaybackStateTimer);
      savePlaybackStateTimer = null;
    }
    if (typeof root.UnifiedPlaybackController === 'undefined') return;
    var src = root.UnifiedPlaybackController.getActiveSource();
    var q = root.UnifiedPlaybackController.getQueueState();
    var curSongKey = null;
    var curVideoId = null;
    var position = Math.max(0, Number(typeof root.getActivePlaybackCurrentTime === 'function' ? root.getActivePlaybackCurrentTime() : 0));

    if (src === 'youtube') {
      var yt = root.YouTubeEngine ? root.YouTubeEngine.getCurrentTrack() : null;
      if (!yt || !yt.videoId) return;
      curVideoId = yt.videoId;
    } else if (root.curIndex >= 0 && root.allSongs[root.curIndex]) {
      curSongKey = root.allSongs[root.curIndex].key || root.allSongs[root.curIndex].fileName;
    } else {
      return;
    }

    var rawQueue = Array.isArray(q.items) ? q.items : [];
    var cappedQueue = rawQueue;
    var mappedQueueIdx = q.index;
    if (rawQueue.length > 200) {
      var start = Math.max(0, Math.min(rawQueue.length - 200, Math.max(0, q.index) - 50));
      cappedQueue = rawQueue.slice(start, start + 200);
      mappedQueueIdx = Math.max(0, q.index - start);
    }

    var payload = {
      source: src === 'youtube' ? 'youtube' : 'local',
      curSongKey: curSongKey,
      curVideoId: curVideoId,
      position: isFinite(position) ? Math.round(position * 10) / 10 : 0,
      playlistId: q.playlistId || null,
      queueTitle: q.playlistTitle || '',
      queueIndex: mappedQueueIdx,
      queue: cappedQueue.map(serializeQueueItemForStorage).filter(Boolean),
      shuffleEnabled: !!root.isShuffle,
      repeatMode: Number(root.repeatMode || 0),
      ts: Date.now()
    };
    root.safeSetStorage(PLAYBACK_STATE_STORAGE_KEY, JSON.stringify(payload));
  };

  root.scheduleSavePlaybackState = function (delayMs) {
    var d = delayMs === undefined ? 800 : delayMs;
    if (savePlaybackStateTimer) clearTimeout(savePlaybackStateTimer);
    savePlaybackStateTimer = setTimeout(function () {
      savePlaybackStateTimer = null;
      root.savePlaybackStateNow();
    }, d);
  };

  root.tryRestorePersistedPlaybackState = function () {
    if (playbackStateRestored) return false;
    if (root.NativeAudioBridgeState && (root.NativeAudioBridgeState.usingNative || root.NativeAudioBridgeState.nativeQueueActive || root.NativeAudioBridgeState.trackKey)) {
      if (root.YMSDiag) {
        root.YMSDiag.bumpMetric('localRestoreBlockedCount');
        root.YMSDiag.log('', 'local_restore_blocked_native_active', {
          trackKey: root.NativeAudioBridgeState.trackKey || '',
          trackGeneration: Number(root.NativeAudioBridgeState.trackGeneration || 0)
        });
      }
      return false;
    }
    if (root.playbackToken > 0 || root.curIndex !== -1) return false;
    if (typeof root.UnifiedPlaybackController !== 'undefined' && root.UnifiedPlaybackController.hasActiveTrack()) return false;

    var saved = root.safeParseJson(root.safeGetStorage(PLAYBACK_STATE_STORAGE_KEY, 'null'), null);
    if (!saved || !saved.source) return false;

    if (typeof saved.shuffleEnabled === 'boolean') {
      root.isShuffle = !!saved.shuffleEnabled;
      root.safeSetStorage('yms_shuffle', String(root.isShuffle));
      var shufBtn = document.getElementById('btn-shuffle');
      if (shufBtn) shufBtn.classList.toggle('active', root.isShuffle);
    }
    if (typeof saved.repeatMode === 'number' && isFinite(saved.repeatMode)) {
      root.repeatMode = Math.max(0, Math.min(2, Math.floor(saved.repeatMode)));
      root.safeSetStorage('yms_repeat', String(root.repeatMode));
      var repBtn = document.getElementById('btn-repeat');
      if (repBtn) repBtn.classList.toggle('active', root.repeatMode > 0);
    }
    if (typeof root.syncPlayerMoreMenuState === 'function') root.syncPlayerMoreMenuState();

    if (saved.source === 'local') {
      if (!Array.isArray(root.allSongs) || !root.allSongs.length || !saved.curSongKey) return false;
      var songIdx = (typeof root.findLocalSongIndexByIdentity === 'function')
        ? root.findLocalSongIndexByIdentity(root.allSongs, { key: saved.curSongKey, fileName: saved.curSongKey })
        : root.allSongs.findIndex(function (s) {
            return s && !s.missing && (s.key === saved.curSongKey || s.fileName === saved.curSongKey);
          });
      if (songIdx === -1) return false;

      playbackStateRestored = true;
      var song = root.allSongs[songIdx];
      var restoredSongKey = (typeof root.getSongPrimaryKey === 'function') ? root.getSongPrimaryKey(song) : (song.key || song.fileName || song.uri);
      root.curIndex = songIdx;
      var restoredQueue = Array.isArray(saved.queue) ? saved.queue : [];
      var restoredIdx = (restoredQueue.length > 0 && saved.queueIndex >= 0 && saved.queueIndex < restoredQueue.length)
        ? saved.queueIndex
        : (restoredQueue.length > 0 ? restoredQueue.findIndex(function (it) { return it && (it.key === song.key || it.fileName === song.fileName); }) : -1);

      root.UnifiedPlaybackController.restoreStateSnapshot({
        source: 'local',
        queue: restoredIdx >= 0 ? restoredQueue : [],
        queueIndex: restoredIdx,
        playlistId: saved.playlistId || null,
        queueTitle: saved.queueTitle || ''
      });

      var pos = Math.max(0, Number(saved.position || 0));
      root.pendingRestoreSeek = pos > 0.2 ? { source: 'local', trackKey: restoredSongKey, position: pos } : null;

      if (typeof root.checkTitleMarquee === 'function') root.checkTitleMarquee(song.title);
      var artistAlbumStr = song.album && song.album !== song.folder ? song.artist + ' - ' + song.album : song.artist;
      var artistEl = document.getElementById('artist');
      var miniArtistEl = document.getElementById('mini-artist');
      var hvTitleEl = document.getElementById('hv-title');
      var hvArtistEl = document.getElementById('hv-artist');
      if (artistEl) artistEl.innerText = artistAlbumStr;
      if (miniArtistEl) miniArtistEl.innerText = song.artist;
      if (hvTitleEl) hvTitleEl.innerText = song.title;
      if (hvArtistEl) hvArtistEl.innerText = song.artist;
      root.updateLyricsHeaderInfo(song.title, artistAlbumStr, song.coverUrl || root.defaultSvgCover);

      var curvedLabel = document.getElementById('vinyl-curved-label');
      if (curvedLabel) {
        var phrase = song.artist.toUpperCase() + ' • ' + song.title.toUpperCase() + ' • ';
        curvedLabel.textContent = (phrase.repeat(5)).slice(0, 88);
      }
      var ext = song.format || ((song.fileName || '').split('.').pop() || 'AUDIO').toUpperCase();
      var khz = ((song.sampleRate || 44100) / 1000).toFixed(1).replace(/\.0$/, '');
      var detailSpec = song.bitDepth ? song.bitDepth + '-BIT' : (song.bitrate ? song.bitrate + ' KBPS' : ext);
      var specBadge = document.getElementById('audio-spec-badge');
      if (specBadge) specBadge.innerText = khz + ' KHZ • ' + detailSpec + ' • ' + ext;

      if (typeof root.resetActivePlayerCoverState === 'function') root.resetActivePlayerCoverState();
      var thumbCover = (song.coverUrl && (!song.coverUrl.startsWith('blob:') || root.activeCoverUrls.has(song.coverUrl))) ? song.coverUrl : root.defaultSvgCover;
      if (typeof root.applyActivePlayerCover === 'function') {
        root.applyActivePlayerCover(thumbCover, restoredSongKey, { quality: root.isDefaultCover(thumbCover) ? 0 : 1, token: root.playbackToken, applyTheme: true });
      } else {
        if (root.artImg) root.artImg.src = thumbCover;
        if (typeof root.setBackdropCover === 'function') root.setBackdropCover(thumbCover);
        else if (root.bgBlur) root.bgBlur.src = thumbCover;
        if (root.miniArt) root.miniArt.src = thumbCover;
      }

      var canHydrateNativeCover = !!(song.uri && (String(song.uri).startsWith('content://') || String(song.uri).startsWith('file://')) && typeof root.hasCapacitorLocalMusicBridge === 'function' && root.hasCapacitorLocalMusicBridge());
      var restoreToken = root.playbackToken;
      var isSameRestoredSong = function () {
        var cur = root.allSongs && root.allSongs[root.curIndex];
        var curKey = cur ? (typeof root.getSongPrimaryKey === 'function' ? root.getSongPrimaryKey(cur) : (cur.key || cur.fileName || cur.uri)) : '';
        return root.playbackToken === restoreToken && curKey === restoredSongKey;
      };
      if ((song.coverFp || canHydrateNativeCover) && root.isDefaultCover(thumbCover) && typeof root.ensureSongCoverLoaded === 'function') {
        root.ensureSongCoverLoaded(song, { maxDim: 512 }).then(function (cachedCover) {
          if (!isSameRestoredSong() || !cachedCover || root.isDefaultCover(cachedCover) || root.activeHqCoverBlobUrl) return;
          if (typeof root.applyActivePlayerCover === 'function') {
            root.applyActivePlayerCover(cachedCover, restoredSongKey, { quality: 1, token: restoreToken, applyTheme: true });
          } else {
            if (root.artImg) root.artImg.src = cachedCover;
            if (typeof root.setBackdropCover === 'function') root.setBackdropCover(cachedCover);
            else if (root.bgBlur) root.bgBlur.src = cachedCover;
            if (root.miniArt) root.miniArt.src = cachedCover;
            if (root.lrcHeaderArt) root.lrcHeaderArt.src = cachedCover;
            if (typeof root.applyDynamicTheme === 'function') root.applyDynamicTheme(root.artImg, restoreToken);
          }
          if (typeof root.syncWebViewMediaSession === 'function') root.syncWebViewMediaSession(false, true);
        });
      }
      if (canHydrateNativeCover && typeof root.ensureNativeHqCoverDataUrlForSong === 'function') {
        var restoreHqMaxDim = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function')
          ? (root.YMSPerf.getProfile().hqCoverMaxDim || 1024)
          : 1024;
        root.ensureNativeHqCoverDataUrlForSong(song, { maxDim: restoreHqMaxDim }).then(function (hqDataUrl) {
          if (!isSameRestoredSong() || !hqDataUrl || !hqDataUrl.startsWith('data:image/')) return;
          if (root.activeHqCoverBlobUrl && root.activeHqCoverBlobUrl.startsWith('blob:')) {
            try { URL.revokeObjectURL(root.activeHqCoverBlobUrl); } catch (e) {}
          }
          root.activeHqCoverBlobUrl = hqDataUrl;
          if (typeof root.applyActivePlayerCover === 'function') {
            root.applyActivePlayerCover(hqDataUrl, restoredSongKey, { quality: 2, token: restoreToken, applyTheme: true });
          } else {
            if (root.artImg) root.artImg.src = hqDataUrl;
            if (typeof root.setBackdropCover === 'function') root.setBackdropCover(hqDataUrl);
            else if (root.bgBlur) root.bgBlur.src = hqDataUrl;
            if (root.miniArt) root.miniArt.src = hqDataUrl;
            if (root.lrcHeaderArt) root.lrcHeaderArt.src = hqDataUrl;
            if (typeof root.applyDynamicTheme === 'function') root.applyDynamicTheme(root.artImg, restoreToken);
          }
          if (typeof root.syncWebViewMediaSession === 'function') root.syncWebViewMediaSession(false, true);
        });
      } else if (root.sessionFileMap && root.sessionFileMap.has(song.key) && typeof root.extractFullResCoverUrl === 'function') {
        root.extractFullResCoverUrl(root.sessionFileMap.get(song.key), song).then(function (hqUrl) {
          if (!isSameRestoredSong()) {
            if (hqUrl && hqUrl.startsWith('blob:')) {
              try { URL.revokeObjectURL(hqUrl); } catch (e) {}
            }
            return;
          }
          if (!hqUrl) return;
          if (root.activeHqCoverBlobUrl && root.activeHqCoverBlobUrl.startsWith('blob:')) {
            try { URL.revokeObjectURL(root.activeHqCoverBlobUrl); } catch (e) {}
          }
          root.activeHqCoverBlobUrl = hqUrl;
          if (typeof root.applyActivePlayerCover === 'function') {
            root.applyActivePlayerCover(hqUrl, restoredSongKey, { quality: 2, token: restoreToken, applyTheme: true });
          } else {
            if (root.artImg) root.artImg.src = hqUrl;
            if (typeof root.setBackdropCover === 'function') root.setBackdropCover(hqUrl);
            else if (root.bgBlur) root.bgBlur.src = hqUrl;
            if (root.miniArt) root.miniArt.src = hqUrl;
            if (root.lrcHeaderArt) root.lrcHeaderArt.src = hqUrl;
            if (typeof root.applyDynamicTheme === 'function') root.applyDynamicTheme(root.artImg, restoreToken);
          }
          if (typeof root.syncWebViewMediaSession === 'function') root.syncWebViewMediaSession(false, true);
        });
      }

      if (typeof root.renderWaveformBars === 'function' && typeof root.generateWaveHeights === 'function') {
        root.renderWaveformBars(root.generateWaveHeights(song.uri || song.fileName), restoredSongKey);
      }
      var dur = Number(song.duration || 0);
      var clampedPos = dur > 0 ? Math.min(dur, pos) : pos;
      root.lastSecCurr = Math.floor(clampedPos);
      root.lastSecDur = dur > 0 ? Math.floor(dur) : -1;
      var tc = document.getElementById('time-curr');
      var td = document.getElementById('time-dur');
      if (tc) tc.innerText = root.fmtTime(clampedPos);
      if (td) td.innerText = dur > 0 ? root.fmtTime(dur) : '0:00';
      if (dur > 0 && typeof root.updateWaveformProgress === 'function') root.updateWaveformProgress(clampedPos / dur);

      if (typeof root.updateFavUI === 'function') root.updateFavUI(song.fileName);
      if (typeof root.updateMiniPlayerVisibility === 'function') root.updateMiniPlayerVisibility();
      if (typeof root.renderLibraryView === 'function') root.renderLibraryView();
      if (typeof root.syncPlaybackUI === 'function') root.syncPlaybackUI(false);
      return true;
    }

    if (saved.source === 'youtube' && saved.curVideoId && typeof root.extractYouTubeVideoId === 'function') {
      var vid = root.extractYouTubeVideoId(saved.curVideoId);
      if (!vid) return false;
      playbackStateRestored = true;

      var ytRestoredQueue = Array.isArray(saved.queue) ? saved.queue : [];
      var track = (ytRestoredQueue[saved.queueIndex] && root.extractYouTubeVideoId(ytRestoredQueue[saved.queueIndex].videoId) === vid)
        ? ytRestoredQueue[saved.queueIndex]
        : ytRestoredQueue.find(function (it) { return it && root.extractYouTubeVideoId(it.videoId) === vid; });
      if (!track) {
        track = {
          source: 'youtube',
          videoId: vid,
          title: 'YouTube (' + vid + ')',
          artist: 'YouTube',
          channelTitle: 'YouTube',
          thumbnail: 'https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg',
          duration: 0
        };
      }
      var qList = ytRestoredQueue.length ? ytRestoredQueue : [track];
      var qIdx = ytRestoredQueue.length ? Math.max(0, qList.findIndex(function (it) { return it && root.extractYouTubeVideoId(it.videoId) === vid; })) : 0;

      root.UnifiedPlaybackController.restoreStateSnapshot({
        source: 'youtube',
        queue: qList,
        queueIndex: qIdx,
        playlistId: saved.playlistId || null,
        queueTitle: saved.queueTitle || ''
      });
      if (root.YouTubeEngine && typeof root.YouTubeEngine.restorePausedTrack === 'function') {
        root.YouTubeEngine.restorePausedTrack(track);
      }

      var ytPos = Math.max(0, Number(saved.position || 0));
      root.pendingRestoreSeek = { source: 'youtube', trackKey: vid, videoId: vid, track: track, position: ytPos };
      if (root.UnifiedPlaybackController && typeof root.UnifiedPlaybackController.syncYouTubeNowPlayingUI === 'function') {
        root.UnifiedPlaybackController.syncYouTubeNowPlayingUI(track, root.playbackToken, {
          isRestore: true,
          skipAutoLyrics: true,
          restoredPosition: ytPos
        });
      }
      if (typeof root.updateMiniPlayerVisibility === 'function') root.updateMiniPlayerVisibility();
      if (typeof root.syncPlaybackUI === 'function') root.syncPlaybackUI(false);
      return true;
    }

    return false;
  };

  root.exportYmsBackupJson = async function () {
    try {
      var backupPayload = {
        app: (root.YMS_CONFIG && root.YMS_CONFIG.appName) || 'YMS Music Player',
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          playlists: root.safeParseJson(root.safeGetStorage('yms_playlists_v1', '[]'), []),
          favorites: root.safeParseJson(root.safeGetStorage('yms_favs', '[]'), []),
          ytFavMeta: root.safeParseJson(root.safeGetStorage('yms_yt_fav_meta_v1', '{}'), {}),
          customMeta: root.safeParseJson(root.safeGetStorage('yms_custom_meta', '{}'), {}),
          eqGains: root.safeParseJson(root.safeGetStorage('yms_eq_gains_10', '[0,0,0,0,0,0,0,0,0,0]'), [0,0,0,0,0,0,0,0,0,0]),
          eqPreset: root.savedEqPreset || (typeof root.detectMatchingEqPreset === 'function' ? root.detectMatchingEqPreset(root.savedEqGains) : 'custom'),
          eqEnabled: root.eqEnabled,
          settings: {
            lang: root.currentLang,
            themeMode: root.safeGetStorage('yms_theme_mode', 'dark'),
            playerLayout: root.playerLayout,
            vinylCoverRotate: root.isVinylCoverRotateEnabled,
            navShowLabels: root.navShowLabels !== false,
            coverSize: root.playerCoverSize,
            waveformHeight: root.waveformHeight,
            visualizerStyle: root.visualizerStyle,
            bgMode: root.bgMode,
            dynBgSpeed: root.dynBgSpeed,
            dynBgBeatSync: !!root.dynBgBeatSync,
            dynBgVisibility: root.dynBgVisibility,
            blurIntensity: root.blurIntensity,
            bgGradIntensity: root.bgGradIntensity,
            bgGradColorMode: root.bgGradColorMode,
            bgGradColor: root.bgGradColor,
            bgGradForLists: root.bgGradForLists,
            amoledGradientEnabled: !!root.amoledGradientEnabled,
            bgIntensity: root.bgIntensity,
            bgSaturation: root.bgSaturation,
            bgScope: root.bgScope,
            fontSize: root.currentFontSize,
            dynamicArt: root.isDynamicArtEnabled,
            lyricAnim: root.isLyricAnimEnabled,
            lyricAnimSpeed: root.lyricAnimSpeed,
            ytLyricsAlign: root.ytLyricsAlign,
            ytLyricsOffsetX: root.ytLyricsOffsetX,
            ytLyricsOffsetY: root.ytLyricsOffsetY,
            ytLyricsFontSize: root.ytLyricsFontSize,
            autoTrans: root.isTranslationEnabled,
            wvMediaSession: root.wvMediaSessionEnabled,
            wvHeadsetPause: root.wvHeadsetPauseEnabled,
            wvWakeLock: root.wvWakeLockEnabled
          }
        }
      };
      var jsonStr = JSON.stringify(backupPayload, null, 2);
      var blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
      var dateTag = new Date().toISOString().slice(0, 10);
      if (typeof root.writeBlobToChosenLocation === 'function') {
        await root.writeBlobToChosenLocation(blob, 'yms-music-backup-' + dateTag + '.json', 'application/json');
      }
      root.showToast('Đã xuất tệp sao lưu dữ liệu YMS (.json)');
      root.vibrate();
    } catch (e) {
      root.showToast('Không thể xuất sao lưu dữ liệu');
    }
  };

  root.importYmsBackupJson = async function (file) {
    if (!file) return;
    try {
      var text = await file.text();
      var parsed = JSON.parse(text);
      var d = parsed && parsed.data ? parsed.data : parsed;
      if (!d || typeof d !== 'object') throw new Error('Invalid backup format');

      if (Array.isArray(d.playlists)) {
        root.safeSetStorage('yms_playlists_v1', JSON.stringify(d.playlists));
        if (typeof root.loadYmsPlaylists === 'function') root.ymsPlaylists = root.loadYmsPlaylists();
      }
      if (Array.isArray(d.favorites)) {
        root.favorites = new Set(d.favorites);
        root.safeSetStorage('yms_favs', JSON.stringify(d.favorites));
      }
      if (d.ytFavMeta && typeof d.ytFavMeta === 'object') {
        root.safeSetStorage('yms_yt_fav_meta_v1', JSON.stringify(d.ytFavMeta));
      }
      if (d.customMeta && typeof d.customMeta === 'object') {
        root.customMetaDb = Object.assign({}, root.customMetaDb, d.customMeta);
        root.safeSetStorage('yms_custom_meta', JSON.stringify(root.customMetaDb));
      }
      if (Array.isArray(d.eqGains) && d.eqGains.length === 10 && typeof root.updateEqBand === 'function') {
        d.eqGains.forEach(function (v, i) { root.updateEqBand(i, Number(v) || 0, { skipPresetSync: true, deferSave: true }); });
        var nextPreset = (d.eqPreset && root.EQ_PRESETS[d.eqPreset] && root.detectMatchingEqPreset(root.savedEqGains) === d.eqPreset)
          ? d.eqPreset
          : root.detectMatchingEqPreset(root.savedEqGains);
        root.savedEqPreset = nextPreset;
        root.setSegmentedActive('seg-eq-preset', nextPreset === 'custom' ? '__none__' : nextPreset);
        if (typeof root.scheduleEqStorageFlush === 'function') root.scheduleEqStorageFlush(true);
      } else if (d.eqPreset && root.EQ_PRESETS[d.eqPreset] && typeof root.applyEqPreset === 'function') {
        root.applyEqPreset(d.eqPreset, true);
      }
      if (typeof d.eqEnabled === 'boolean' && typeof root.setEqEnabled === 'function') {
        root.setEqEnabled(d.eqEnabled, true);
      }
      if (d.settings && typeof d.settings === 'object') {
        var s = d.settings;
        if (s.lang) root.setLanguage(s.lang);
        if (s.themeMode && typeof root.setThemeMode === 'function') root.setThemeMode(s.themeMode);
        if (s.playerLayout) root.setPlayerLayout(s.playerLayout, true);
        if (typeof s.vinylCoverRotate === 'boolean' && typeof root.setVinylCoverRotateEnabled === 'function') {
          root.setVinylCoverRotateEnabled(s.vinylCoverRotate, false);
        }
        if (typeof s.coverSize === 'number' && typeof root.setPlayerCoverSize === 'function') root.setPlayerCoverSize(s.coverSize);
        if (typeof s.waveformHeight === 'number' && isFinite(s.waveformHeight) && typeof root.setWaveformHeight === 'function') {
          root.setWaveformHeight(s.waveformHeight, false);
        }
        if (s.visualizerStyle && typeof root.setVisualizerStyle === 'function') root.setVisualizerStyle(s.visualizerStyle);
        if (typeof s.bgMode === 'string' && typeof root.setBgMode === 'function') root.setBgMode(s.bgMode);
        if (typeof s.dynBgSpeed === 'number' && isFinite(s.dynBgSpeed) && typeof root.setDynBgSpeed === 'function') root.setDynBgSpeed(s.dynBgSpeed);
        if (typeof s.dynBgBeatSync === 'boolean' && typeof root.setDynBgBeatSync === 'function') root.setDynBgBeatSync(s.dynBgBeatSync);
        if (typeof s.navShowLabels === 'boolean' && typeof root.setNavShowLabels === 'function') root.setNavShowLabels(s.navShowLabels);
        if (typeof s.dynBgVisibility === 'number' && isFinite(s.dynBgVisibility) && typeof root.setDynBgVisibility === 'function') root.setDynBgVisibility(s.dynBgVisibility);
        if (typeof s.blurIntensity === 'number') root.setBlurIntensity(s.blurIntensity);
        if (typeof s.bgGradIntensity === 'number' && typeof root.setBgGradientIntensity === 'function') root.setBgGradientIntensity(s.bgGradIntensity);
        if (typeof s.bgGradColor === 'string' && typeof root.setBgGradientCustomColor === 'function' && s.bgGradColorMode === 'custom') {
          root.setBgGradientCustomColor(s.bgGradColor);
        } else if (typeof s.bgGradColorMode === 'string' && typeof root.setBgGradientColorMode === 'function') {
          if (typeof s.bgGradColor === 'string') {
            root.bgGradColor = s.bgGradColor;
            root.safeSetStorage('yms_bg_grad_color', s.bgGradColor);
          }
          root.setBgGradientColorMode(s.bgGradColorMode);
        }
        if (typeof s.bgGradForLists === 'boolean' && typeof root.toggleBgGradForLists === 'function') root.toggleBgGradForLists(s.bgGradForLists);
        if (typeof s.amoledGradientEnabled === 'boolean' && typeof root.toggleAmoledGradient === 'function') root.toggleAmoledGradient(s.amoledGradientEnabled, false);
        if (typeof s.bgIntensity === 'number' && typeof root.setBgIntensity === 'function') root.setBgIntensity(s.bgIntensity);
        if (typeof s.bgSaturation === 'number' && typeof root.setBgSaturation === 'function') root.setBgSaturation(s.bgSaturation);
        if (typeof s.bgScope === 'string' && typeof root.setBgScope === 'function') root.setBgScope(s.bgScope);
        if (typeof s.fontSize === 'number' && !isNaN(s.fontSize)) {
          root.currentFontSize = Math.min(32, Math.max(14, Math.round(s.fontSize)));
          root.safeSetStorage('yms_lrc_fontsize', root.currentFontSize);
          if (typeof root.updateFontSizeDisplay === 'function') root.updateFontSizeDisplay();
        }
        if (typeof s.dynamicArt === 'boolean' && typeof root.toggleDynamicArt === 'function') {
          var cb1 = document.getElementById('toggle-dynamic-art');
          if (cb1) cb1.checked = s.dynamicArt;
          root.toggleDynamicArt(s.dynamicArt);
        }
        if (typeof s.lyricAnim === 'boolean' && typeof root.toggleLyricAnim === 'function') {
          var cb2 = document.getElementById('toggle-lyric-anim');
          if (cb2) cb2.checked = s.lyricAnim;
          root.toggleLyricAnim(s.lyricAnim);
        }
        if (typeof s.lyricAnimSpeed === 'number' && isFinite(s.lyricAnimSpeed) && typeof root.setLyricAnimSpeed === 'function') {
          root.setLyricAnimSpeed(s.lyricAnimSpeed, false);
        }
        if (typeof s.ytLyricsAlign === 'string' && typeof root.setYouTubeLyricsAlign === 'function') {
          root.setYouTubeLyricsAlign(s.ytLyricsAlign, false);
        }
        if (typeof s.ytLyricsOffsetX === 'number' && isFinite(s.ytLyricsOffsetX) && typeof root.setYouTubeLyricsOffsetX === 'function') {
          root.setYouTubeLyricsOffsetX(s.ytLyricsOffsetX, false);
        }
        if (typeof s.ytLyricsOffsetY === 'number' && isFinite(s.ytLyricsOffsetY) && typeof root.setYouTubeLyricsOffsetY === 'function') {
          root.setYouTubeLyricsOffsetY(s.ytLyricsOffsetY, false);
        }
        if (typeof s.ytLyricsFontSize === 'number' && isFinite(s.ytLyricsFontSize) && typeof root.setYouTubeLyricsFontSize === 'function') {
          root.setYouTubeLyricsFontSize(s.ytLyricsFontSize, false);
        }
        if (typeof s.autoTrans === 'boolean' && typeof root.setAutoTranslate === 'function') {
          var cb3 = document.getElementById('toggle-auto-trans');
          if (cb3) cb3.checked = s.autoTrans;
          root.setAutoTranslate(s.autoTrans);
        }
        if (typeof s.wvMediaSession === 'boolean' && typeof root.setWebViewMediaSessionEnabled === 'function') root.setWebViewMediaSessionEnabled(s.wvMediaSession);
        if (typeof s.wvHeadsetPause === 'boolean' && typeof root.setWebViewHeadsetPauseEnabled === 'function') root.setWebViewHeadsetPauseEnabled(s.wvHeadsetPause);
        if (typeof s.wvWakeLock === 'boolean' && typeof root.setWebViewWakeLockEnabled === 'function') root.setWebViewWakeLockEnabled(s.wvWakeLock);
      }

      if (typeof root.markLibraryStatsDirty === 'function') root.markLibraryStatsDirty();
      if (typeof root.updateLibraryStatsBar === 'function') root.updateLibraryStatsBar(true);
      if (typeof root.renderLibraryView === 'function') root.renderLibraryView();
      if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshAll === 'function') root.YMSSettings.refreshAll();
      if (typeof root.YouTubeLibraryModule !== 'undefined' && typeof root.YouTubeLibraryModule.refreshActiveHighlights === 'function') {
        root.YouTubeLibraryModule.refreshActiveHighlights();
      }
      root.showToast('Đã khôi phục dữ liệu thành công!');
      root.vibrate();
    } catch (e) {
      root.showToast('Tệp sao lưu JSON không hợp lệ');
    } finally {
      var inp = document.getElementById('wv-backup-import-input');
      if (inp) inp.value = '';
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
