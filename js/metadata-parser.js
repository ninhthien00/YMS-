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

let activeHqCoverBlobUrl = null;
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

function applyHydratedCoverUrl(fp, url) {
  if (!fp || !url) return;
  if (Array.isArray(allSongs)) {
    for (let i = 0; i < allSongs.length; i++) {
      const s = allSongs[i];
      if (s && s.coverFp === fp && (!s.coverUrl || isDefaultCover(s.coverUrl) || (s.coverUrl.startsWith('blob:') && !activeCoverUrls.has(s.coverUrl)))) {
        s.coverUrl = url;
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

function getCoverIntersectionObserver() {
  if (window.coverObserver || typeof IntersectionObserver === 'undefined') return window.coverObserver;
  window.coverObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const img = entry.target;
      window.coverObserver.unobserve(img);
      const fp = img.dataset ? img.dataset.coverFp : '';
      if (fp) scheduleCoverHydration(fp, img);
    });
  }, { rootMargin: '240px 0px' });
  return window.coverObserver;
}

function bindSongCoverImg(imgEl, songOrMeta) {
  if (!imgEl) return;
  const fp = songOrMeta && songOrMeta.coverFp ? songOrMeta.coverFp : null;
  const rawUrl = songOrMeta && songOrMeta.coverUrl ? songOrMeta.coverUrl : defaultSvgCover;
  const isDeadBlob = String(rawUrl).startsWith('blob:') && !activeCoverUrls.has(rawUrl);
  const initialUrl = isDeadBlob ? defaultSvgCover : rawUrl;
  imgEl.src = initialUrl;

  if (!fp) return;
  if (coverThumbCache.has(fp)) {
    const cached = coverThumbCache.get(fp);
    touchCoverCacheEntry(fp, cached);
    if (cached && cached.url) {
      imgEl.src = cached.url;
      if (songOrMeta && typeof songOrMeta === 'object' && 'coverUrl' in songOrMeta) {
        songOrMeta.coverUrl = cached.url;
      }
      return;
    }
  }
  if (isDefaultCover(initialUrl)) {
    imgEl.dataset.coverFp = fp;
    const obs = getCoverIntersectionObserver();
    if (obs) obs.observe(imgEl);
    else scheduleCoverHydration(fp, imgEl);
  }
}

function ensureSongCoverLoaded(song) {
  return new Promise((resolve) => {
    if (!song) return resolve(defaultSvgCover);
    const cur = song.coverUrl;
    if (cur && !isDefaultCover(cur) && (!String(cur).startsWith('blob:') || activeCoverUrls.has(cur))) {
      return resolve(cur);
    }
    const fp = song.coverFp;
    if (!fp) {
      if (song.uri && String(song.uri).startsWith('content://') && typeof hasCapacitorLocalMusicBridge === 'function' && hasCapacitorLocalMusicBridge() && !song._nativeCoverChecked) {
        song._nativeCoverChecked = true;
        window.YMSNative.getTrackCover({ uri: song.uri }).then(res => {
          const dataUrl = res && res.success && res.dataUrl ? String(res.dataUrl) : '';
          if (!dataUrl || !dataUrl.startsWith('data:image/')) return resolve(defaultSvgCover);
          const cacheKey = getNativeCoverCacheKey(song);
          storeNativeCoverDataUrl(cacheKey, dataUrl);
          try {
            const comma = dataUrl.indexOf(',');
            const bstr = atob(dataUrl.slice(comma + 1));
            const u8 = new Uint8Array(bstr.length);
            for (let i = 0; i < bstr.length; i++) u8[i] = bstr.charCodeAt(i);
            const blob = new Blob([u8], { type: 'image/jpeg' });
            const blobUrl = registerCoverBlobUrl(blob);
            const genFp = `native_${hashStringFNV1a(song.uri)}`;
            song.coverFp = genFp;
            song.coverUrl = blobUrl;
            touchCoverCacheEntry(genFp, { blob, url: blobUrl, saved: true });
            persistSongMetaBatch([{ ...song, order: song.id, _newThumbBlob: blob, _preserveExistingLrc: !!song.hasLrc && !song.lrcText }]);
            resolve(blobUrl);
          } catch (e) {
            song.coverUrl = dataUrl;
            resolve(dataUrl);
          }
        }).catch(() => resolve(defaultSvgCover));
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
          resolve(defaultSvgCover);
        }
      };
      req.onerror = () => resolve(defaultSvgCover);
    } catch (e) {
      resolve(defaultSvgCover);
    }
  });
}

const activeNativeCoverDataUrlCache = new Map();
const pendingNativeCoverDataUrlReads = new Map();

function getNativeCoverCacheKey(song) {
  if (!song) return '';
  return String(song.coverFp || song.key || song.fileName || '');
}

function storeNativeCoverDataUrl(cacheKey, dataUrl) {
  if (!cacheKey || !dataUrl || !String(dataUrl).startsWith('data:image/') || String(dataUrl).startsWith('data:image/svg')) return;
  if (activeNativeCoverDataUrlCache.has(cacheKey)) activeNativeCoverDataUrlCache.delete(cacheKey);
  activeNativeCoverDataUrlCache.set(cacheKey, dataUrl);
  while (activeNativeCoverDataUrlCache.size > 2) {
    const oldestKey = activeNativeCoverDataUrlCache.keys().next().value;
    activeNativeCoverDataUrlCache.delete(oldestKey);
  }
}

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
        storeNativeCoverDataUrl(cacheKey, dataUrl);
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

function getCachedNativeArtworkForSong(song) {
  if (!song) return '';
  if (song.coverUrl && !String(song.coverUrl).startsWith('blob:') && !isDefaultCover(song.coverUrl)) {
    return String(song.coverUrl);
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

function decodeTextBytes(bytes, encodingByte) {
  if (!bytes || !bytes.length) return '';
  try {
    if (encodingByte === 1 || encodingByte === 2) {
      let littleEndian = (encodingByte === 1);
      let start = 0;
      if (bytes.length >= 2) {
        if (bytes[0] === 0xFF && bytes[1] === 0xFE) { littleEndian = true; start = 2; }
        else if (bytes[0] === 0xFE && bytes[1] === 0xFF) { littleEndian = false; start = 2; }
      }
      const dec = new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be');
      return dec.decode(bytes.subarray(start)).replace(/\0+$/, '').trim();
    }
    if (encodingByte === 3) {
      return new TextDecoder('utf-8').decode(bytes).replace(/\0+$/, '').trim();
    }
    const utf8Try = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\0+$/, '').trim();
    if (!utf8Try.includes('\uFFFD')) return utf8Try;
    return new TextDecoder('iso-8859-1').decode(bytes).replace(/\0+$/, '').trim();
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

async function parseId3Metadata(file) {
  const out = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 44100, bitrate: 0, duration: 0 };
  const headSize = Math.min(file.size, 393216);
  let buf = await file.slice(0, headSize).arrayBuffer();
  let view = new DataView(buf);
  let audioOffset = 0;

  if (buf.byteLength >= 10 && view.getUint8(0) === 0x49 && view.getUint8(1) === 0x44 && view.getUint8(2) === 0x33) {
    const verMajor = view.getUint8(3);
    const flags = view.getUint8(5);
    const tagSize = readSynchsafeInt(view, 6);
    audioOffset = 10 + tagSize;

    if (audioOffset > headSize && audioOffset <= 2621440 && file.size >= audioOffset) {
      buf = await file.slice(0, audioOffset).arrayBuffer();
      view = new DataView(buf);
    }

    const bytes = new Uint8Array(buf);
    let pos = 10;
    if ((flags & 0x40) && pos + 4 <= bytes.length) {
      const extSize = verMajor === 4 ? readSynchsafeInt(view, pos) : view.getUint32(pos);
      pos += extSize;
    }

    const tagEnd = Math.min(bytes.length, 10 + tagSize);
    const isV22 = (verMajor === 2);
    const hdrLen = isV22 ? 6 : 10;

    while (pos + hdrLen <= tagEnd) {
      if (bytes[pos] === 0) break;
      let frameId = '', frameSize = 0;
      if (isV22) {
        frameId = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2]);
        frameSize = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      } else {
        frameId = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
        frameSize = (verMajor === 4) ? readSynchsafeInt(view, pos + 4) : view.getUint32(pos + 4);
      }
      pos += hdrLen;
      if (frameSize <= 0 || pos + frameSize > tagEnd) break;

      const fData = bytes.subarray(pos, pos + frameSize);
      if (frameId === 'TIT2' || frameId === 'TT2') {
        out.title = decodeTextBytes(fData.subarray(1), fData[0]) || out.title;
      } else if (frameId === 'TPE1' || frameId === 'TP1') {
        out.artist = decodeTextBytes(fData.subarray(1), fData[0]) || out.artist;
      } else if (frameId === 'TALB' || frameId === 'TAL') {
        out.album = decodeTextBytes(fData.subarray(1), fData[0]) || out.album;
      } else if (frameId === 'TCON' || frameId === 'TCO') {
        const g = decodeId3Genre(decodeTextBytes(fData.subarray(1), fData[0]));
        if (g) out.genre = g;
      } else if (frameId === 'TYER' || frameId === 'TDRC' || frameId === 'TYE') {
        const yr = decodeTextBytes(fData.subarray(1), fData[0]);
        if (yr) out.year = yr.slice(0, 4);
      } else if (frameId === 'TRCK' || frameId === 'TRK') {
        const trk = decodeTextBytes(fData.subarray(1), fData[0]);
        if (trk) out.trackNo = parseInt(trk.split('/')[0], 10) || out.trackNo;
      } else if (frameId === 'USLT' && fData.length > 4) {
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
      } else if ((frameId === 'APIC' || frameId === 'PIC') && !out.pictureBlob && fData.length > 6) {
        const enc = fData[0];
        let p = 1, mime = 'image/jpeg';
        if (isV22) {
          const fmt = String.fromCharCode(fData[1], fData[2], fData[3]).toUpperCase();
          mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg';
          p = 4;
        } else {
          let endMime = p;
          while (endMime < fData.length && fData[endMime] !== 0) endMime++;
          mime = new TextDecoder('ascii').decode(fData.subarray(p, endMime)) || 'image/jpeg';
          p = endMime + 1;
        }
        p += 1;
        if (enc === 1 || enc === 2) {
          while (p + 1 < fData.length && !(fData[p] === 0 && fData[p + 1] === 0)) p += 2;
          p += 2;
        } else {
          while (p < fData.length && fData[p] !== 0) p++;
          p += 1;
        }
        if (p < fData.length) {
          out.pictureBlob = new Blob([fData.subarray(p)], { type: mime.includes('/') ? mime : 'image/jpeg' });
        }
      }
      pos += frameSize;
    }
  }

  if ((!out.title || !out.artist || !out.genre) && file.size > 128) {
    try {
      const tailBuf = await file.slice(file.size - 128, file.size).arrayBuffer();
      const tail = new Uint8Array(tailBuf);
      if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) {
        if (!out.title) out.title = decodeTextBytes(tail.subarray(3, 33), 0) || null;
        if (!out.artist) out.artist = decodeTextBytes(tail.subarray(33, 63), 0) || null;
        if (!out.album) out.album = decodeTextBytes(tail.subarray(63, 93), 0) || null;
        if (!out.year) out.year = decodeTextBytes(tail.subarray(93, 97), 0) || null;
        if (!out.genre && tail[127] < ID3V1_GENRES.length) out.genre = ID3V1_GENRES[tail[127]];
      }
    } catch (e) {}
  }

  if (file.name.toLowerCase().endsWith('.mp3')) {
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
    const magicBuf = await file.slice(0, 4).arrayBuffer();
    if (new DataView(magicBuf).getUint32(0) !== 0x664C6143) return result;
    let offset = 4;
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
      } else if (blockType === 4 && offset + length <= file.size) {
        const vcBuf = await file.slice(offset, offset + length).arrayBuffer();
        const view = new DataView(vcBuf);
        const dec = new TextDecoder('utf-8');
        let p = 0;
        const vendorLen = view.getUint32(p, true); p += 4 + vendorLen;
        const commentCount = view.getUint32(p, true); p += 4;
        for (let c = 0; c < commentCount && p + 4 <= length; c++) {
          const cLen = view.getUint32(p, true); p += 4;
          if (p + cLen > length) break;
          const entry = dec.decode(new Uint8Array(vcBuf, p, cLen));
          p += cLen;
          const eqIdx = entry.indexOf('=');
          if (eqIdx > 0) {
            const k = entry.slice(0, eqIdx).toUpperCase();
            const v = entry.slice(eqIdx + 1).trim();
            if (k === 'TITLE' && v) result.title = v;
            else if (k === 'ARTIST' && v) result.artist = v;
            else if (k === 'ALBUM' && v) result.album = v;
            else if (k === 'GENRE' && v) result.genre = v;
            else if ((k === 'DATE' || k === 'YEAR') && v) result.year = v.slice(0, 4);
            else if (k === 'TRACKNUMBER' && v) result.trackNo = parseInt(v.split('/')[0], 10) || 0;
            else if ((k === 'LYRICS' || k === 'UNSYNCEDLYRICS') && v) result.lyrics = v;
          }
        }
      } else if (blockType === 6 && !result.pictureBlob && offset + length <= file.size && length <= 4194304) {
        const picBuf = await file.slice(offset, offset + length).arrayBuffer();
        const view = new DataView(picBuf);
        let p = 4;
        const mimeLen = view.getUint32(p); p += 4;
        const mime = new TextDecoder().decode(new Uint8Array(picBuf, p, mimeLen)); p += mimeLen;
        const descLen = view.getUint32(p); p += 4 + descLen + 16;
        const dataLen = view.getUint32(p); p += 4;
        if (p + dataLen <= length) {
          result.pictureBlob = new Blob([new Uint8Array(picBuf, p, dataLen)], { type: mime || 'image/jpeg' });
        }
      }

      offset += length;
      if (isLast) break;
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
    if (moovOffset < 0 || moovSize > 4194304) return out;

    const buf = await file.slice(moovOffset, moovOffset + moovSize).arrayBuffer();
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    const dec = new TextDecoder('utf-8');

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
          walkAtoms(p + 12, p + sz);
        } else if (atom === '\xA9nam' || atom === '\xA9ART' || atom === 'aART' || atom === '\xA9alb' || atom === '\xA9gen' || atom === 'gnre' || atom === '\xA9day' || atom === 'trkn' || atom === '\xA9lyr' || atom === 'covr') {
          let dp = p + 8;
          while (dp + 16 <= p + sz) {
            const dsz = view.getUint32(dp);
            if (dsz < 16 || dp + dsz > p + sz) break;
            const dType = String.fromCharCode(bytes[dp + 4], bytes[dp + 5], bytes[dp + 6], bytes[dp + 7]);
            if (dType === 'data') {
              const flag = view.getUint32(dp + 8) & 0xFFFFFF;
              const payload = bytes.subarray(dp + 16, dp + dsz);
              if (atom === 'covr' && !out.pictureBlob) {
                const mime = flag === 14 ? 'image/png' : 'image/jpeg';
                out.pictureBlob = new Blob([payload], { type: mime });
              } else if (atom === 'gnre' && payload.length >= 2 && !out.genre) {
                const gCode = ((payload[0] << 8) | payload[1]) - 1;
                if (gCode >= 0 && gCode < ID3V1_GENRES.length) out.genre = ID3V1_GENRES[gCode];
              } else if (atom === 'trkn' && payload.length >= 4 && !out.trackNo) {
                out.trackNo = (payload[2] << 8) | payload[3];
              } else if (flag === 1) {
                const txt = dec.decode(payload).trim();
                if (atom === '\xA9nam' && txt) out.title = txt;
                else if ((atom === '\xA9ART' || atom === 'aART') && txt && !out.artist) out.artist = txt;
                else if (atom === '\xA9alb' && txt) out.album = txt;
                else if (atom === '\xA9gen' && txt) out.genre = txt;
                else if (atom === '\xA9day' && txt) out.year = txt.slice(0, 4);
                else if (atom === '\xA9lyr' && txt) out.lyrics = txt;
              }
            }
            dp += dsz;
          }
        }
        p += sz;
      }
    }
    walkAtoms(8, buf.byteLength);
    if (out.duration > 0) out.bitrate = Math.round((file.size * 8) / (out.duration * 1000));
  } catch (e) {}
  return out;
}

async function parseWavMetadata(file) {
  const out = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 44100, bitDepth: 16, bitrate: 0, duration: 0 };
  try {
    const headBuf = await file.slice(0, Math.min(file.size, 65536)).arrayBuffer();
    const view = new DataView(headBuf);
    const bytes = new Uint8Array(headBuf);
    if (headBuf.byteLength < 12) return out;
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (riff !== 'RIFF' || wave !== 'WAVE') return out;

    let p = 12, byteRate = 0, dataSize = 0;
    const dec = new TextDecoder('utf-8');
    while (p + 8 <= headBuf.byteLength) {
      const chunkId = String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]);
      const chunkSize = view.getUint32(p + 4, true);
      p += 8;
      if (chunkId === 'fmt ' && p + 16 <= headBuf.byteLength) {
        out.sampleRate = view.getUint32(p + 4, true) || 44100;
        byteRate = view.getUint32(p + 8, true);
        out.bitDepth = view.getUint16(p + 14, true) || 16;
        out.bitrate = Math.round((byteRate * 8) / 1000);
      } else if (chunkId === 'data') {
        dataSize = chunkSize;
        break;
      } else if (chunkId === 'LIST' && p + 4 <= headBuf.byteLength) {
        const listType = String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]);
        if (listType === 'INFO') {
          let ip = p + 4;
          const listEnd = Math.min(headBuf.byteLength, p + chunkSize);
          while (ip + 8 <= listEnd) {
            const subId = String.fromCharCode(bytes[ip], bytes[ip + 1], bytes[ip + 2], bytes[ip + 3]);
            const subSz = view.getUint32(ip + 4, true);
            ip += 8;
            if (ip + subSz <= listEnd) {
              const val = dec.decode(bytes.subarray(ip, ip + subSz)).replace(/\0+$/, '').trim();
              if (subId === 'INAM' && val) out.title = val;
              else if (subId === 'IART' && val) out.artist = val;
              else if (subId === 'IPRD' && val) out.album = val;
              else if (subId === 'IGNR' && val) out.genre = val;
              else if (subId === 'ICRD' && val) out.year = val.slice(0, 4);
            }
            ip += subSz + (subSz % 2);
          }
        }
      }
      p += chunkSize + (chunkSize % 2);
    }
    if (byteRate > 0) {
      const effectiveData = dataSize > 0 ? dataSize : Math.max(0, file.size - 44);
      out.duration = effectiveData / byteRate;
    }
  } catch (e) {}
  return out;
}

async function parseOggMetadata(file) {
  const out = { title: null, artist: null, album: null, genre: null, year: null, trackNo: 0, lyrics: null, pictureBlob: null, sampleRate: 48000, bitrate: 0, duration: 0 };
  try {
    const headBuf = await file.slice(0, Math.min(file.size, 65536)).arrayBuffer();
    const bytes = new Uint8Array(headBuf);
    const view = new DataView(headBuf);
    const dec = new TextDecoder('utf-8');

    for (let i = 0; i < bytes.length - 16; i++) {
      if (bytes[i] === 0x01 && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x6F && bytes[i + 3] === 0x72 && bytes[i + 4] === 0x62 && bytes[i + 5] === 0x69 && bytes[i + 6] === 0x73) {
        out.sampleRate = view.getUint32(i + 12, true) || 44100;
      }
      if (bytes[i] === 0x4F && bytes[i + 1] === 0x70 && bytes[i + 2] === 0x75 && bytes[i + 3] === 0x73 && bytes[i + 4] === 0x48 && bytes[i + 5] === 0x65 && bytes[i + 6] === 0x61 && bytes[i + 7] === 0x64) {
        out.sampleRate = 48000;
      }
      let commentStart = -1;
      if (bytes[i] === 0x03 && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x6F && bytes[i + 3] === 0x72 && bytes[i + 4] === 0x62 && bytes[i + 5] === 0x69 && bytes[i + 6] === 0x73) {
        commentStart = i + 7;
      } else if (bytes[i] === 0x4F && bytes[i + 1] === 0x70 && bytes[i + 2] === 0x75 && bytes[i + 3] === 0x73 && bytes[i + 4] === 0x54 && bytes[i + 5] === 0x61 && bytes[i + 6] === 0x67 && bytes[i + 7] === 0x73) {
        commentStart = i + 8;
      }
      if (commentStart > 0 && commentStart + 8 < bytes.length) {
        let p = commentStart;
        const vLen = view.getUint32(p, true); p += 4 + vLen;
        if (p + 4 <= bytes.length) {
          const count = view.getUint32(p, true); p += 4;
          for (let c = 0; c < count && p + 4 <= bytes.length; c++) {
            const cLen = view.getUint32(p, true); p += 4;
            if (p + cLen > bytes.length) break;
            const entry = dec.decode(bytes.subarray(p, p + cLen));
            p += cLen;
            const eqIdx = entry.indexOf('=');
            if (eqIdx > 0) {
              const k = entry.slice(0, eqIdx).toUpperCase();
              const v = entry.slice(eqIdx + 1).trim();
              if (k === 'TITLE' && v) out.title = v;
              else if (k === 'ARTIST' && v) out.artist = v;
              else if (k === 'ALBUM' && v) out.album = v;
              else if (k === 'GENRE' && v) out.genre = v;
              else if ((k === 'DATE' || k === 'YEAR') && v) out.year = v.slice(0, 4);
              else if (k === 'TRACKNUMBER' && v) out.trackNo = parseInt(v.split('/')[0], 10) || 0;
              else if ((k === 'LYRICS' || k === 'UNSYNCEDLYRICS') && v) out.lyrics = v;
            }
          }
        }
        break;
      }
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
  const lower = fileObj.name.toLowerCase();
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
  const head = new Uint8Array(await blob.slice(0, Math.min(32, blob.size)).arrayBuffer());
  let h = blob.size;
  for (let i = 0; i < head.length; i++) h = ((h << 5) - h + head[i]) | 0;
  return `${blob.size}_${h}`;
}

async function buildLightweightSongRecord(fileObj, key, folderPath, folderName, fileHandle, existingSong = null) {
  const parsed = await extractUnifiedAudioMetadata(fileObj);
  let duration = parsed.duration || 0;
  if (duration <= 0) {
    duration = await probeAudioDurationFallback(fileObj);
  }

  const smartName = parseSmartFilename(fileObj.name);
  const c = customMetaDb[key] || customMetaDb[fileObj.name] || {};
  const ext = (fileObj.name.split('.').pop() || 'AUDIO').toUpperCase();

  const resolvedTitle = c.title || parsed.title || smartName.title;
  const resolvedArtist = c.artist || parsed.artist || smartName.artist || 'Nghệ sĩ chưa biết';
  const resolvedAlbum = c.album || parsed.album || folderName;
  const resolvedGenre = c.genre || parsed.genre || 'Chưa phân loại';
  const cleanFolderPath = (folderPath || '').replace(/\/$/, '') || folderName;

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
  song.year = parsed.year || null;
  song.trackNo = parsed.trackNo || smartName.trackNo || 0;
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
  if (!rawCoverBlob && folderCoverMap.has(folderPath.toLowerCase())) {
    try {
      const covEntry = folderCoverMap.get(folderPath.toLowerCase());
      rawCoverBlob = covEntry.getFile ? await covEntry.getFile() : covEntry;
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
        newThumbBlob = compressed;
        touchCoverCacheEntry(coverFp, { blob: compressed, url, saved: true });
      }
    }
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
    year: song.year,
    trackNo: song.trackNo,
    folder: song.folder,
    fileName: song.fileName,
    missing: false,
    coverFp: coverFp,
    _newThumbBlob: newThumbBlob,
    lrcText: persistedLrc,
    _preserveExistingLrc: !!song.hasLrc && !persistedLrc
  };
}

async function createCompressedThumbnail(blob) {
  if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
    try {
      const bmp = await createImageBitmap(blob, { resizeWidth: 140, resizeHeight: 140, resizeQuality: 'medium' });
      const off = new OffscreenCanvas(140, 140);
      const ctx = off.getContext('2d');
      ctx.drawImage(bmp, 0, 0, 140, 140);
      bmp.close();
      return await off.convertToBlob({ type: 'image/jpeg', quality: 0.76 });
    } catch (e) {}
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const cvs = document.createElement('canvas');
        cvs.width = 140; cvs.height = 140;
        const ctx = cvs.getContext('2d');
        ctx.drawImage(img, 0, 0, 140, 140);
        cvs.toBlob(outBlob => {
          URL.revokeObjectURL(url);
          resolve(outBlob || null);
        }, 'image/jpeg', 0.76);
      } catch (e) { URL.revokeObjectURL(url); resolve(null); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

async function extractFullResCoverUrl(fileObj) {
  if (!fileObj) return null;
  const parsed = await extractUnifiedAudioMetadata(fileObj);
  return parsed.pictureBlob ? URL.createObjectURL(parsed.pictureBlob) : null;
}
