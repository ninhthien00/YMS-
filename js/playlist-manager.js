/* ==========================================================================
   YMS Playlist Manager & Unified Library Actions
   - Hybrid Local + YouTube Playlists (Hub List/Grid, Detail, 2x2 Mosaic, Custom Cover)
   - Unified Multi-Select (Playlist Hub, Playlist Detail, Local Tracks)
   - 60fps Touch & Pointer Drag-and-Drop Reordering
   - Batch Multi-Select Add Tracks Modal & Options Sheet
   ========================================================================== */

const PLAYLISTS_STORAGE_KEY = 'yms_playlists_v1';
const FAVORITES_PLAYLIST_ID = '__yms_favorites__';
var ymsPlaylists = [];
let pendingTrackForPlaylist = null;
let pendingBatchTracksForPlaylist = null;

var activePlaylistDetailId = null;
let lastPlaylistNavDirection = 'none';
var playlistViewMode = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_pl_view_mode_v2', 'list') : 'list';
var playlistListSortMode = (typeof safeGetStorage === 'function') ? safeGetStorage('yms_pl_list_sort', 'recent') : 'recent';
let playlistDetailSortMode = 'manual';
let playlistDetailRenderLimit = 80;

let isPlaylistMultiSelectMode = false;
let selectedPlaylistTrackIndices = new Set();
let isPlaylistHubMultiSelectMode = false;
let selectedPlaylistIds = new Set();

let activeContextPlaylistId = null;
let activeContextPlTrack = null;
let editingPlaylistId = null;
let selectedEditorCoverUrl = null;

let batchAddTargetPlaylistId = null;
let batchAddFilterMode = 'all';
let batchAddSelectedKeys = new Set();

function normalizePlaylistName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function findPlaylistByNameNormalized(name, excludeId = null) {
  const norm = normalizePlaylistName(name);
  if (!norm) return null;
  return ymsPlaylists.find(pl => pl.id !== excludeId && normalizePlaylistName(pl.name) === norm) || null;
}

function loadYmsPlaylists() {
  try {
    const parsed = JSON.parse(safeGetStorage(PLAYLISTS_STORAGE_KEY, '[]'));
    ymsPlaylists = Array.isArray(parsed) ? parsed.map(pl => ({
      id: pl.id || ('pl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
      name: String(pl.name || 'Playlist chưa đặt tên'),
      description: String(pl.description || ''),
      customCover: pl.customCover || null,
      createdAt: Number(pl.createdAt || Date.now()),
      updatedAt: Number(pl.updatedAt || pl.createdAt || Date.now()),
      lastPlayedAt: Number(pl.lastPlayedAt || 0),
      items: Array.isArray(pl.items) ? pl.items : []
    })) : [];
  } catch (e) {
    ymsPlaylists = [];
  }
  window.ymsPlaylists = ymsPlaylists;
  return ymsPlaylists;
}

function saveYmsPlaylists() {
  safeSetStorage(PLAYLISTS_STORAGE_KEY, JSON.stringify(ymsPlaylists));
}

function buildUnifiedTrackDescriptorFromLocal(song) {
  return {
    source: 'local',
    key: song.key,
    fileName: song.fileName,
    title: song.title,
    artist: song.artist || 'Nghệ sĩ chưa biết',
    thumbnail: song.coverUrl || defaultSvgCover,
    duration: song.duration || 0
  };
}

function buildUnifiedTrackDescriptorFromYouTube(ytTrack) {
  return {
    source: 'youtube',
    videoId: ytTrack.videoId,
    title: ytTrack.title,
    artist: ytTrack.channelTitle || ytTrack.artist || 'YouTube',
    channelTitle: ytTrack.channelTitle || ytTrack.artist || 'YouTube',
    thumbnail: ytTrack.thumbnail || `https://i.ytimg.com/vi/${ytTrack.videoId}/hqdefault.jpg`,
    duration: ytTrack.duration || 0
  };
}

function buildPlaylistSongLookup() {
  const byKey = new Map();
  const byFile = new Map();
  if (Array.isArray(allSongs)) {
    for (let i = 0; i < allSongs.length; i++) {
      const s = allSongs[i];
      if (!s) continue;
      if (s.key && !byKey.has(s.key)) byKey.set(s.key, s);
      if (s.fileName && !byFile.has(s.fileName)) byFile.set(s.fileName, s);
    }
  }
  return { byKey, byFile };
}

function resolvePlaylistLocalMatch(item, lookup = null) {
  if (!item || item.source === 'youtube') return null;
  if (lookup) {
    return (item.key && lookup.byKey.get(item.key)) || (item.fileName && lookup.byFile.get(item.fileName)) || null;
  }
  return allSongs.find(s => s.key === item.key || s.fileName === item.fileName) || null;
}

function resolvePlaylistTrackArtwork(item, lookup = null) {
  if (!item) return defaultSvgCover;
  if (item.source === 'youtube') {
    return item.thumbnail || (item.videoId ? `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg` : defaultSvgCover);
  }
  const localMatch = resolvePlaylistLocalMatch(item, lookup);
  if (localMatch && localMatch.coverUrl && (!localMatch.coverUrl.startsWith('blob:') || activeCoverUrls.has(localMatch.coverUrl))) {
    return localMatch.coverUrl;
  }
  if (item.thumbnail && !item.thumbnail.startsWith('blob:')) return item.thumbnail;
  return defaultSvgCover;
}

function resolvePlaylistTrackDuration(item, lookup = null) {
  if (!item) return 0;
  if (item.source === 'local') {
    const localMatch = resolvePlaylistLocalMatch(item, lookup);
    if (localMatch && localMatch.duration > 0) return Number(localMatch.duration);
  }
  if (item.duration > 0) return Number(item.duration);
  return 0;
}

function getPlaylistStats(pl, lookup = null) {
  const items = Array.isArray(pl.items) ? pl.items : [];
  let totalSec = 0;
  let ytCount = 0;
  for (const it of items) {
    totalSec += resolvePlaylistTrackDuration(it, lookup);
    if (it.source === 'youtube') ytCount++;
  }
  const localCount = items.length - ytCount;
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = Math.floor(totalSec % 60);
  let durLabel = '';
  if (totalSec > 0) {
    durLabel = hrs > 0 ? `${hrs}g ${mins}p` : (mins > 0 ? `${mins} phút` : `${secs} giây`);
  }
  let sourceLabel = '';
  if (items.length > 0) {
    if (localCount > 0 && ytCount > 0) sourceLabel = `${localCount} Local · ${ytCount} YT`;
    else if (ytCount > 0) sourceLabel = 'YouTube';
    else sourceLabel = 'Local';
  }
  return { count: items.length, totalSec, durLabel, localCount, ytCount, sourceLabel };
}

function formatRelativePlaylistDate(ts) {
  if (!ts) return '';
  const diffMs = Date.now() - ts;
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 2) return 'Vừa xong';
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} giờ trước`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'Hôm qua';
  if (diffDay < 7) return `${diffDay} ngày trước`;
  const d = new Date(ts);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

function getPlaylistMosaicImages(pl, lookup = null) {
  const uniqueCovers = [];
  const seen = new Set();
  for (const it of (pl.items || [])) {
    const art = resolvePlaylistTrackArtwork(it, lookup);
    if (art && !isDefaultCover(art) && !seen.has(art)) {
      seen.add(art);
      uniqueCovers.push(art);
      if (uniqueCovers.length >= 4) break;
    }
  }
  return uniqueCovers;
}

function refreshPlaylistMosaicElement(mosaicEl, pl, lookup = null) {
  if (!mosaicEl || !mosaicEl.isConnected || !pl || pl.customCover) return;
  const covers = getPlaylistMosaicImages(pl, lookup || buildPlaylistSongLookup());
  if (!covers.length) return;
  const overlayEl = mosaicEl.querySelector('.pa-pl-grid-check');
  const overlayClone = overlayEl ? overlayEl.cloneNode(true) : null;
  mosaicEl.innerHTML = '';
  if (covers.length >= 4) {
    mosaicEl.classList.add('is-collage');
    covers.slice(0, 4).forEach(src => {
      const img = document.createElement('img');
      img.src = src;
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = function() { this.onerror = null; this.src = defaultSvgCover; };
      mosaicEl.appendChild(img);
    });
  } else {
    mosaicEl.classList.remove('is-collage');
    const img = document.createElement('img');
    img.src = covers[0];
    img.alt = '';
    img.loading = 'lazy';
    img.onerror = function() { this.onerror = null; this.src = defaultSvgCover; };
    mosaicEl.appendChild(img);
  }
  if (overlayClone) mosaicEl.appendChild(overlayClone);
}

function observePlaylistMosaicHydration(hostEl, pl, lookup = null) {
  if (!hostEl || !pl || pl.customCover || !Array.isArray(pl.items) || !pl.items.length) return;
  const mosaicEl = hostEl.classList.contains('pa-pl-mosaic') ? hostEl : hostEl.querySelector('.pa-pl-mosaic');
  if (!mosaicEl) return;

  const existingCovers = getPlaylistMosaicImages(pl, lookup);
  if (existingCovers.length >= 4) return;

  const candidates = [];
  const seenSongs = new Set();
  const bridgeReady = typeof hasCapacitorLocalMusicBridge === 'function' && hasCapacitorLocalMusicBridge();
  for (const it of pl.items) {
    if (!it || it.source === 'youtube') continue;
    const localMatch = resolvePlaylistLocalMatch(it, lookup);
    if (!localMatch || seenSongs.has(localMatch)) continue;
    if (!isDefaultCover(localMatch.coverUrl) && (!String(localMatch.coverUrl).startsWith('blob:') || activeCoverUrls.has(localMatch.coverUrl))) continue;
    const hasIdbFp = !!localMatch.coverFp;
    const canNativeFetch = bridgeReady && typeof isNativePlayableTrackUri === 'function' && isNativePlayableTrackUri(localMatch.uri) && !localMatch._nativeCoverChecked;
    if (hasIdbFp || canNativeFetch) {
      seenSongs.add(localMatch);
      candidates.push(localMatch);
      if (existingCovers.length + candidates.length >= 4) break;
    }
  }
  if (!candidates.length) return;

  const triggerHydration = () => {
    candidates.forEach(song => {
      if (song.coverFp && typeof ensureSongCoverLoaded === 'function') {
        ensureSongCoverLoaded(song).then(url => {
          if (url && !isDefaultCover(url)) refreshPlaylistMosaicElement(mosaicEl, pl);
        });
      } else if (typeof scheduleNativeCoverHydration === 'function') {
        const hookTarget = {
          dataset: {},
          isConnected: false,
          _onHydratedCallback: (url) => {
            if (url && !isDefaultCover(url)) refreshPlaylistMosaicElement(mosaicEl, pl);
          }
        };
        scheduleNativeCoverHydration(song, hookTarget, false);
      }
    });
  };

  const obs = typeof getCoverIntersectionObserver === 'function' ? getCoverIntersectionObserver() : null;
  if (obs) {
    mosaicEl._onVisibleCoverCallback = triggerHydration;
    obs.observe(mosaicEl);
  } else {
    triggerHydration();
  }
}

function buildPlaylistMosaicHtml(pl, extraClass = '', overlayHtml = '', lookup = null) {
  if (pl.customCover) {
    return `
      <div class="pa-pl-mosaic ${extraClass}">
        <img src="${escapeHtml(pl.customCover)}" alt="" loading="lazy" onerror="this.onerror=null;this.src=defaultSvgCover;">
        ${overlayHtml}
      </div>
    `;
  }
  const uniqueCovers = getPlaylistMosaicImages(pl, lookup);

  if (uniqueCovers.length >= 4) {
    return `
      <div class="pa-pl-mosaic is-collage ${extraClass}">
        ${uniqueCovers.slice(0, 4).map(src => `<img src="${escapeHtml(src)}" alt="" loading="lazy" onerror="this.onerror=null;this.src=defaultSvgCover;">`).join('')}
        ${overlayHtml}
      </div>
    `;
  }
  if (uniqueCovers.length > 0) {
    return `
      <div class="pa-pl-mosaic ${extraClass}">
        <img src="${escapeHtml(uniqueCovers[0])}" alt="" loading="lazy" onerror="this.onerror=null;this.src=defaultSvgCover;">
        ${overlayHtml}
      </div>
    `;
  }
  return `
    <div class="pa-pl-mosaic ${extraClass}">
      <div class="pa-pl-mosaic-empty">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
      </div>
      ${overlayHtml}
    </div>
  `;
}

function updateLibrarySearchPlaceholderForCategory() {
  const inp = document.getElementById('search-input');
  if (!inp) return;
  if (currentLibCategory === 'playlists') {
    inp.placeholder = activePlaylistDetailId
      ? 'Tìm bài hát trong playlist...'
      : 'Tìm playlist theo tên hoặc mô tả...';
  } else if (activeLibGroupDetail) {
    inp.placeholder = `Tìm bài hát trong "${activeLibGroupDetail.title}"...`;
  } else {
    inp.placeholder = 'Tìm bài hát, nghệ sĩ, album, thể loại...';
  }
}

/* --------------------------------------------------------------------------
   SINGLE / BATCH ADD TRACKS TO PLAYLIST PICKER MODAL
   -------------------------------------------------------------------------- */
function openAddTrackToPlaylistModal(trackDescriptor) {
  if (!trackDescriptor) return;
  pendingTrackForPlaylist = trackDescriptor;
  pendingBatchTracksForPlaylist = null;
  const lbl = document.getElementById('playlist-target-track-label');
  const inp = document.getElementById('new-playlist-name-input');
  if (lbl) lbl.innerText = `${trackDescriptor.source === 'youtube' ? '[YT]' : '[LOCAL]'} ${trackDescriptor.title}`;
  if (inp) inp.value = '';
  renderPlaylistPickerList();
  if (typeof pushOverlayState === 'function') pushOverlayState('modal');
  const bd = document.getElementById('sheet-backdrop');
  const md = document.getElementById('playlist-picker-modal');
  if (bd) bd.classList.add('active');
  if (md) md.classList.add('active');
  vibrate();
}

function openAddMultipleTracksToPlaylistModal(trackDescriptors) {
  const list = Array.isArray(trackDescriptors) ? trackDescriptors.filter(Boolean) : [];
  if (!list.length) return;
  pendingTrackForPlaylist = null;
  pendingBatchTracksForPlaylist = list;
  const lbl = document.getElementById('playlist-target-track-label');
  const inp = document.getElementById('new-playlist-name-input');
  if (lbl) lbl.innerText = `Thêm ${list.length} bài hát đã chọn vào Playlist`;
  if (inp) inp.value = '';
  renderPlaylistPickerList();
  if (typeof pushOverlayState === 'function') pushOverlayState('modal');
  const bd = document.getElementById('sheet-backdrop');
  const md = document.getElementById('playlist-picker-modal');
  if (bd) bd.classList.add('active');
  if (md) md.classList.add('active');
  vibrate();
}

function openAddCurrentToPlaylist() {
  if (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube') {
    const yt = (typeof YouTubeEngine !== 'undefined') ? YouTubeEngine.getCurrentTrack() : null;
    if (!yt) {
      showToast('Chưa có bài hát nào đang phát');
      return;
    }
    openAddTrackToPlaylistModal(buildUnifiedTrackDescriptorFromYouTube(yt));
    return;
  }
  if (curIndex !== -1 && allSongs[curIndex]) {
    openAddTrackToPlaylistModal(buildUnifiedTrackDescriptorFromLocal(allSongs[curIndex]));
    return;
  }
  showToast('Chưa có bài hát nào đang phát');
}

function sheetAddToPlaylist() {
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (selectedSheetSongIdx !== -1 && allSongs[selectedSheetSongIdx]) {
    openAddTrackToPlaylistModal(buildUnifiedTrackDescriptorFromLocal(allSongs[selectedSheetSongIdx]));
  }
}

function addTrackToPlaylistById(playlistId, trackDescriptor) {
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl) return;

  if (Array.isArray(pendingBatchTracksForPlaylist) && pendingBatchTracksForPlaylist.length > 0) {
    let addedCount = 0;
    for (const item of pendingBatchTracksForPlaylist) {
      const exists = pl.items.some(it =>
        item.source === 'youtube'
          ? (it.source === 'youtube' && it.videoId === item.videoId)
          : (it.source === 'local' && it.key === item.key)
      );
      if (!exists) {
        pl.items.push({ ...item });
        addedCount++;
      }
    }
    pl.updatedAt = Date.now();
    saveYmsPlaylists();
    if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
    renderPlaylistPickerList();
    if (currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
    showToast(addedCount > 0 ? `Đã thêm ${addedCount} bài vào "${pl.name}"` : `Các bài đã có trong "${pl.name}"`);
    vibrate();
    return;
  }

  if (!trackDescriptor) return;
  const exists = pl.items.some(it =>
    trackDescriptor.source === 'youtube'
      ? (it.source === 'youtube' && it.videoId === trackDescriptor.videoId)
      : (it.source === 'local' && it.key === trackDescriptor.key)
  );
  if (exists) {
    showToast(`Bài hát đã có trong "${pl.name}"`);
    return;
  }
  pl.items.push({ ...trackDescriptor });
  pl.updatedAt = Date.now();
  saveYmsPlaylists();
  if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
  renderPlaylistPickerList();
  if (currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
  showToast(`Đã thêm vào "${pl.name}"`);
  vibrate();
}

function createPlaylistAndAddPending() {
  const input = document.getElementById('new-playlist-name-input');
  const name = String(input?.value || '').trim().replace(/\s+/g, ' ');
  if (!name) {
    showToast('Vui lòng nhập tên playlist');
    return;
  }
  const existing = findPlaylistByNameNormalized(name);
  if (existing) {
    if (input) input.value = '';
    if (pendingTrackForPlaylist || (Array.isArray(pendingBatchTracksForPlaylist) && pendingBatchTracksForPlaylist.length > 0)) {
      addTrackToPlaylistById(existing.id, pendingTrackForPlaylist);
    } else {
      showToast(`Playlist "${existing.name}" đã tồn tại`);
    }
    return;
  }
  const now = Date.now();
  const newPl = {
    id: 'pl_' + now + '_' + Math.random().toString(36).slice(2, 5),
    name: name,
    description: '',
    customCover: null,
    createdAt: now,
    updatedAt: now,
    lastPlayedAt: 0,
    items: []
  };
  ymsPlaylists.unshift(newPl);
  saveYmsPlaylists();
  if (input) input.value = '';
  if (pendingTrackForPlaylist || (Array.isArray(pendingBatchTracksForPlaylist) && pendingBatchTracksForPlaylist.length > 0)) {
    addTrackToPlaylistById(newPl.id, pendingTrackForPlaylist);
  } else {
    renderPlaylistPickerList();
    if (currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
    showToast(`Đã tạo playlist "${name}"`);
  }
}

function renderPlaylistPickerList() {
  const listEl = document.getElementById('playlist-picker-list');
  if (!listEl) return;
  if (!ymsPlaylists.length) {
    listEl.innerHTML = '<div style="text-align:center; padding:14px; font-size:12px; color:var(--outline);">Chưa có playlist nào. Tạo playlist mới ở trên!</div>';
    return;
  }
  listEl.innerHTML = ymsPlaylists.map(pl => `
    <div class="playlist-select-row" onclick="addTrackToPlaylistById('${escapeHtml(pl.id)}', pendingTrackForPlaylist)">
      <div style="min-width:0; flex:1; padding-right:8px;">
        <div style="font-size:13.5px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(pl.name)}</div>
        <div style="font-size:11px; color:var(--outline);">${pl.items.length} bài hát</div>
      </div>
      <span style="font-size:12px; font-weight:800; color:var(--primary);">+ Thêm</span>
    </div>
  `).join('');
}

/* --------------------------------------------------------------------------
   CREATE / EDIT / CUSTOM COVER UPLOAD / DUPLICATE / DELETE PLAYLIST
   -------------------------------------------------------------------------- */
function renderPlaylistEditorCoverStrip(pl = null) {
  const coverSection = document.getElementById('pl-edit-cover-section');
  const coverStrip = document.getElementById('pl-edit-cover-strip');
  if (!coverSection || !coverStrip) return;
  coverSection.style.display = 'block';

  const candidates = [];
  const seen = new Set();
  if (selectedEditorCoverUrl) {
    seen.add(selectedEditorCoverUrl);
    candidates.push(selectedEditorCoverUrl);
  }
  if (pl && Array.isArray(pl.items)) {
    for (const it of pl.items) {
      const art = resolvePlaylistTrackArtwork(it);
      if (art && !isDefaultCover(art) && !seen.has(art)) {
        seen.add(art);
        candidates.push(art);
        if (candidates.length >= 9) break;
      }
    }
  }
  if (candidates.length < 9 && Array.isArray(allSongs)) {
    for (const s of allSongs) {
      if (s.coverUrl && !isDefaultCover(s.coverUrl) && !seen.has(s.coverUrl)) {
        seen.add(s.coverUrl);
        candidates.push(s.coverUrl);
        if (candidates.length >= 9) break;
      }
    }
  }

  let stripHtml = `
    <div class="pa-cover-opt ${!selectedEditorCoverUrl ? 'active' : ''}" onclick="selectEditorCoverOption(null, this)" title="Tự động ghép ảnh từ bài hát">
      <span style="font-size:10px; font-weight:800; color:var(--primary); text-align:center; line-height:1.15;">AUTO<br>2x2</span>
    </div>
  `;
  candidates.forEach(src => {
    const isAct = selectedEditorCoverUrl === src;
    stripHtml += `
      <div class="pa-cover-opt ${isAct ? 'active' : ''}" data-src="${escapeHtml(src)}" onclick="selectEditorCoverOption(this.dataset.src, this)">
        <img src="${escapeHtml(src)}" alt="" onerror="this.onerror=null;this.src=defaultSvgCover;">
      </div>
    `;
  });
  coverStrip.innerHTML = stripHtml;
}

function openPlaylistEditorModal(playlistId = null) {
  editingPlaylistId = playlistId;
  const pl = playlistId ? ymsPlaylists.find(p => p.id === playlistId) : null;
  const heading = document.getElementById('pl-editor-heading');
  const nameInp = document.getElementById('pl-edit-name');
  const descInp = document.getElementById('pl-edit-desc');
  if (heading) heading.innerText = pl ? 'Chỉnh sửa Playlist' : 'Tạo Playlist mới';
  if (nameInp) nameInp.value = pl ? pl.name : '';
  if (descInp) descInp.value = pl ? (pl.description || '') : '';
  selectedEditorCoverUrl = pl ? (pl.customCover || null) : null;
  const fileInp = document.getElementById('pl-cover-file-input');
  if (fileInp) fileInp.value = '';

  renderPlaylistEditorCoverStrip(pl);

  if (typeof pushOverlayState === 'function') pushOverlayState('modal');
  const bd = document.getElementById('sheet-backdrop');
  const md = document.getElementById('playlist-editor-modal');
  if (bd) bd.classList.add('active');
  if (md) md.classList.add('active');
  setTimeout(() => {
    const inp = document.getElementById('pl-edit-name');
    if (inp) inp.focus();
  }, 60);
  vibrate();
}

function selectEditorCoverOption(src, el) {
  selectedEditorCoverUrl = src || null;
  document.querySelectorAll('#pl-edit-cover-strip .pa-cover-opt').forEach(opt => opt.classList.remove('active'));
  if (el) el.classList.add('active');
  vibrate();
}

function handleCustomPlaylistCoverUpload(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 240;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        selectedEditorCoverUrl = canvas.toDataURL('image/jpeg', 0.84);
        const pl = editingPlaylistId ? ymsPlaylists.find(p => p.id === editingPlaylistId) : null;
        renderPlaylistEditorCoverStrip(pl);
        showToast('Đã chọn ảnh bìa tùy chỉnh');
        vibrate();
      } catch (e) {
        showToast('Không thể xử lý ảnh đã chọn');
      }
    };
    img.onerror = () => showToast('Định dạng ảnh không hợp lệ');
    img.src = String(reader.result || '');
  };
  reader.readAsDataURL(file);
}

function savePlaylistEditorModal() {
  const name = String(document.getElementById('pl-edit-name')?.value || '').trim().replace(/\s+/g, ' ');
  const desc = String(document.getElementById('pl-edit-desc')?.value || '').trim();
  if (!name) {
    showToast('Vui lòng nhập tên playlist');
    return;
  }
  const duplicate = findPlaylistByNameNormalized(name, editingPlaylistId);
  if (duplicate) {
    showToast(`Tên playlist "${duplicate.name}" đã tồn tại`);
    return;
  }

  const now = Date.now();
  if (editingPlaylistId) {
    const pl = ymsPlaylists.find(p => p.id === editingPlaylistId);
    if (pl) {
      pl.name = name;
      pl.description = desc;
      pl.customCover = selectedEditorCoverUrl || null;
      pl.updatedAt = now;
      saveYmsPlaylists();
      if (typeof closeAllOverlays === 'function') closeAllOverlays();
      if (currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
      showToast(`Đã cập nhật "${name}"`);
      vibrate();
    }
  } else {
    const newPl = {
      id: 'pl_' + now + '_' + Math.random().toString(36).slice(2, 5),
      name,
      description: desc,
      customCover: selectedEditorCoverUrl || null,
      createdAt: now,
      updatedAt: now,
      lastPlayedAt: 0,
      items: []
    };
    ymsPlaylists.unshift(newPl);
    saveYmsPlaylists();
    if (typeof closeAllOverlays === 'function') closeAllOverlays();
    if (currentLibCategory === 'playlists') {
      openPlaylistDetailView(newPl.id);
    }
    showToast(`Đã tạo playlist "${name}"`);
    vibrate();
  }
}

function duplicateYmsPlaylist(playlistId) {
  const src = ymsPlaylists.find(p => p.id === playlistId);
  if (!src) return;
  let copyName = `${src.name} (Bản sao)`;
  let copyNum = 2;
  while (findPlaylistByNameNormalized(copyName)) {
    copyName = `${src.name} (Bản sao ${copyNum++})`;
  }
  const now = Date.now();
  const copy = {
    id: 'pl_' + now + '_' + Math.random().toString(36).slice(2, 5),
    name: copyName,
    description: src.description || '',
    customCover: src.customCover || null,
    createdAt: now,
    updatedAt: now,
    lastPlayedAt: 0,
    items: src.items.map(it => ({ ...it }))
  };
  ymsPlaylists.unshift(copy);
  saveYmsPlaylists();
  if (currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
  showToast(`Đã nhân bản "${copy.name}"`);
  vibrate();
}

function deleteYmsPlaylist(playlistId, e) {
  if (e) e.stopPropagation();
  const target = ymsPlaylists.find(p => p.id === playlistId);
  if (!target) return;
  ymsPlaylists = ymsPlaylists.filter(p => p.id !== playlistId);
  window.ymsPlaylists = ymsPlaylists;
  selectedPlaylistIds.delete(playlistId);
  saveYmsPlaylists();
  if (activePlaylistDetailId === playlistId) {
    exitPlaylistMultiSelectMode(true);
    activePlaylistDetailId = null;
    lastPlaylistNavDirection = 'back';
  }
  if (typeof renderLibraryView === 'function') renderLibraryView();
  showToast(`Đã xóa playlist "${target.name}"`);
  vibrate();
}

function confirmDeleteYmsPlaylist(playlistId) {
  const target = ymsPlaylists.find(p => p.id === playlistId);
  if (!target) return;
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.openConfirmDialog === 'function') {
    YMSSettings.openConfirmDialog({
      title: 'Xóa playlist?',
      message: `Bạn có chắc muốn xóa playlist "${target.name}"? Các tệp nhạc gốc trên thiết bị vẫn được giữ nguyên.`,
      confirmLabel: 'Xóa playlist',
      cancelLabel: 'Hủy',
      destructive: true,
      onConfirm: () => deleteYmsPlaylist(playlistId)
    });
  } else {
    deleteYmsPlaylist(playlistId);
  }
}

/* --------------------------------------------------------------------------
   PLAYLIST CONTEXT & TRACK CONTEXT BOTTOM SHEETS
   -------------------------------------------------------------------------- */
function openPlaylistContextSheet(playlistId, e) {
  if (e) e.stopPropagation();
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl) return;
  activeContextPlaylistId = playlistId;
  const stats = getPlaylistStats(pl);
  const subParts = [`${stats.count} bài hát`];
  if (stats.durLabel) subParts.push(stats.durLabel);
  if (stats.sourceLabel) subParts.push(stats.sourceLabel);
  const titleEl = document.getElementById('pl-ctx-title');
  const subEl = document.getElementById('pl-ctx-sub');
  if (titleEl) titleEl.innerText = pl.name;
  if (subEl) subEl.innerText = subParts.join(' · ');
  if (typeof pushOverlayState === 'function') pushOverlayState('sheet');
  const bd = document.getElementById('sheet-backdrop');
  const sh = document.getElementById('playlist-context-sheet');
  if (bd) bd.classList.add('active');
  if (sh) sh.classList.add('active');
  vibrate();
}

async function plCtxAction(action) {
  const plId = activeContextPlaylistId;
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (!plId) return;
  if (action === 'play') await playEntirePlaylist(plId, false);
  else if (action === 'shuffle') await playEntirePlaylist(plId, true);
  else if (action === 'queue') await enqueueEntirePlaylist(plId);
  else if (action === 'add_tracks') openPlaylistBatchAddModal(plId);
  else if (action === 'sort') openLibOptionsSheet(activePlaylistDetailId === plId ? 'playlist_detail' : 'playlist_hub');
  else if (action === 'edit') openPlaylistEditorModal(plId);
  else if (action === 'duplicate') duplicateYmsPlaylist(plId);
  else if (action === 'delete') confirmDeleteYmsPlaylist(plId);
}

function openPlaylistTrackContextSheet(playlistId, origIdx, e) {
  if (e) e.stopPropagation();
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl || !pl.items[origIdx]) return;
  activeContextPlTrack = { playlistId, origIdx };
  const item = pl.items[origIdx];
  const dur = resolvePlaylistTrackDuration(item);
  const localMatch = resolvePlaylistLocalMatch(item);
  const spec = item.source === 'youtube' ? 'YouTube' : (localMatch ? formatAudioSpecShort(localMatch) : 'Local');
  const titleEl = document.getElementById('pl-trk-ctx-title');
  const subEl = document.getElementById('pl-trk-ctx-sub');
  if (titleEl) titleEl.innerText = item.title || 'Không rõ tên';
  if (subEl) subEl.innerText = `${item.artist || 'Nghệ sĩ chưa biết'} • ${spec}${dur > 0 ? ' • ' + fmtTime(dur) : ''}`;
  if (typeof pushOverlayState === 'function') pushOverlayState('sheet');
  const bd = document.getElementById('sheet-backdrop');
  const sh = document.getElementById('pl-track-context-sheet');
  if (bd) bd.classList.add('active');
  if (sh) sh.classList.add('active');
  vibrate();
}

async function plTrackCtxAction(action) {
  const ref = activeContextPlTrack;
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (!ref) return;
  const pl = ymsPlaylists.find(p => p.id === ref.playlistId);
  if (!pl || !pl.items[ref.origIdx]) return;
  const item = pl.items[ref.origIdx];

  if (action === 'play') {
    await playPlaylistTrack(pl.id, ref.origIdx);
  } else if (action === 'play_next') {
    const added = (typeof UnifiedPlaybackController !== 'undefined') ? await UnifiedPlaybackController.enqueueTracks([item], true) : 0;
    if (added) showToast(`Sẽ phát tiếp theo: "${item.title}"`);
  } else if (action === 'queue') {
    const added = (typeof UnifiedPlaybackController !== 'undefined') ? await UnifiedPlaybackController.enqueueTracks([item], false) : 0;
    if (added) showToast(`Đã thêm "${item.title}" vào hàng đợi`);
  } else if (action === 'copy_to_pl') {
    openAddTrackToPlaylistModal({ ...item });
  } else if (action === 'move_top') {
    if (ref.origIdx > 0) {
      const [moved] = pl.items.splice(ref.origIdx, 1);
      pl.items.unshift(moved);
      pl.updatedAt = Date.now();
      playlistDetailSortMode = 'manual';
      saveYmsPlaylists();
      if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
      if (typeof renderLibraryView === 'function') renderLibraryView();
      showToast('Đã đưa bài hát lên đầu playlist');
    }
  } else if (action === 'remove') {
    removeItemFromPlaylist(pl.id, ref.origIdx);
  }
  vibrate();
}

/* --------------------------------------------------------------------------
   POWERAMP LIBRARY & PLAYLIST OPTIONS / SORT / FILTER SHEET
   -------------------------------------------------------------------------- */
function setLibTrackSort(mode) {
  libTrackSortMode = mode;
  safeSetStorage('yms_lib_track_sort', mode);
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  vibrate();
}

function setLibGroupSort(mode) {
  libGroupSortMode = mode;
  safeSetStorage('yms_lib_group_sort', mode);
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  vibrate();
}

function setLibFormatFilter(mode) {
  libFormatFilter = mode;
  safeSetStorage('yms_lib_format_filter', mode);
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  vibrate();
}

function setLibGenreFilter(genreKey) {
  libGenreFilter = genreKey || 'all';
  safeSetStorage('yms_lib_genre_filter', libGenreFilter);
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  vibrate();
}

function clearAllLibFilters() {
  libFormatFilter = 'all';
  libGenreFilter = 'all';
  safeSetStorage('yms_lib_format_filter', 'all');
  safeSetStorage('yms_lib_genre_filter', 'all');
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  showToast('Đã xóa bộ lọc thư viện');
  vibrate();
}

function getFavoritePlaylistSnapshot(kw = '') {
  const query = String(kw || '').toLowerCase().trim();
  const songs = Array.isArray(allSongs) ? allSongs : [];
  const localSongs = [];
  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    if (!s || !favorites.has(s.fileName)) continue;
    localSongs.push(s);
  }

  let ytFavAll = [];
  try {
    const ytFavMap = JSON.parse(safeGetStorage('yms_yt_fav_meta_v1', '{}'));
    ytFavAll = Object.values(ytFavMap).filter(it => it && it.videoId && favorites.has(`yt:${it.videoId}`));
  } catch (e) {
    ytFavAll = [];
  }

  const allItems = [
    ...localSongs.map(s => buildUnifiedTrackDescriptorFromLocal(s)),
    ...ytFavAll.map(it => buildUnifiedTrackDescriptorFromYouTube(it))
  ];

  let totalSec = 0;
  for (let i = 0; i < allItems.length; i++) {
    totalSec += Number(allItems[i].duration || 0);
  }
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = Math.floor(totalSec % 60);
  const durLabel = totalSec > 0
    ? (hrs > 0 ? `${hrs}g ${mins}p` : (mins > 0 ? `${mins} phút` : `${secs} giây`))
    : '';

  const filteredLocal = query
    ? localSongs.filter(s => (`${s.title || ''} ${s.artist || ''} ${s.album || ''}`).toLowerCase().includes(query))
    : localSongs;
  const filteredYt = query
    ? ytFavAll.filter(it => (`${it.title || ''} ${it.channelTitle || ''} ${it.artist || ''}`).toLowerCase().includes(query))
    : ytFavAll;

  return {
    localSongs,
    ytItems: ytFavAll,
    filteredLocal,
    filteredYt,
    allItems,
    totalCount: allItems.length,
    totalSec,
    durLabel
  };
}

async function playFavoritesPlaylist(forceShuffle = false) {
  const snap = getFavoritePlaylistSnapshot('');
  if (!snap.allItems.length) {
    showToast('Chưa có bài hát yêu thích nào');
    return;
  }
  let startIdx = 0;
  if (forceShuffle) {
    if (!isShuffle) {
      window.isShuffle = true;
      safeSetStorage('yms_shuffle', 'true');
      if (typeof btnShuffle !== 'undefined' && btnShuffle) btnShuffle.classList.add('active');
    }
    startIdx = Math.floor(Math.random() * snap.allItems.length);
  } else if (isShuffle) {
    window.isShuffle = false;
    safeSetStorage('yms_shuffle', 'false');
    if (typeof btnShuffle !== 'undefined' && btnShuffle) btnShuffle.classList.remove('active');
  }
  if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
  await UnifiedPlaybackController.playUnifiedItem(snap.allItems[startIdx], snap.allItems, startIdx, FAVORITES_PLAYLIST_ID, 'Bài hát yêu thích');
  if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
  showToast(forceShuffle ? 'Trộn phát Bài hát yêu thích' : 'Đang phát Bài hát yêu thích');
  vibrate();
}

function removeTrackFromFavoritesInView(favKey, e) {
  if (e) e.stopPropagation();
  if (!favKey) return;
  favorites.delete(favKey);
  safeSetStorage('yms_favs', JSON.stringify(Array.from(favorites)));
  if (favKey.startsWith('yt:')) {
    try {
      const vid = favKey.slice(3);
      const map = JSON.parse(safeGetStorage('yms_yt_fav_meta_v1', '{}'));
      delete map[vid];
      safeSetStorage('yms_yt_fav_meta_v1', JSON.stringify(map));
    } catch (err) {}
  }
  if (typeof curIndex !== 'undefined' && curIndex >= 0 && allSongs[curIndex] && allSongs[curIndex].fileName === favKey && typeof updateFavUI === 'function') {
    updateFavUI(favKey);
  }
  if (typeof renderLibraryView === 'function') renderLibraryView();
  showToast('Đã bỏ khỏi Yêu thích');
  vibrate();
}

function setPlaylistListSort(mode) {
  playlistListSortMode = mode;
  safeSetStorage('yms_pl_list_sort', mode);
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  vibrate();
}

function applyPlaylistDetailSortMode(playlistId, mode) {
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl) return;
  playlistDetailSortMode = mode;
  if (mode !== 'manual' && pl.items.length >= 2) {
    if (mode === 'alpha') {
      pl.items.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'vi', { sensitivity: 'base' }));
    } else if (mode === 'artist') {
      pl.items.sort((a, b) => (a.artist || '').localeCompare(b.artist || '', 'vi', { sensitivity: 'base' }));
    } else if (mode === 'duration') {
      pl.items.sort((a, b) => resolvePlaylistTrackDuration(b) - resolvePlaylistTrackDuration(a));
    } else if (mode === 'source') {
      pl.items.sort((a, b) => (a.source || '').localeCompare(b.source || ''));
    }
    pl.updatedAt = Date.now();
    saveYmsPlaylists();
    if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
  }
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  vibrate();
}

function openLibOptionsSheet(mode = 'tracks') {
  const titleEl = document.getElementById('lib-opt-title');
  const subEl = document.getElementById('lib-opt-sub');
  const bodyEl = document.getElementById('lib-options-body');
  if (!bodyEl) return;

  let html = '';
  if (mode === 'playlist_hub') {
    if (titleEl) titleEl.innerText = 'Tùy chọn Playlist';
    if (subEl) subEl.innerText = `${ymsPlaylists.length} danh sách phát`;
    const plSorts = [
      ['recent', 'Mới cập nhật'],
      ['last_played', 'Phát gần đây'],
      ['created', 'Ngày tạo mới nhất'],
      ['alpha', 'Tên A-Z'],
      ['count', 'Số bài hát'],
      ['duration', 'Tổng thời lượng']
    ];
    html += `<div class="pa-opt-section-title">Sắp xếp Playlist theo</div><div class="pa-opt-chips">`;
    plSorts.forEach(([k, lbl]) => {
      html += `<button type="button" class="pa-opt-chip ${playlistListSortMode === k ? 'active' : ''}" onclick="setPlaylistListSort('${k}')">${lbl}</button>`;
    });
    html += `</div>`;
    html += `<div class="pa-opt-section-title">Kiểu hiển thị</div><div class="pa-opt-chips">
      <button type="button" class="pa-opt-chip ${playlistViewMode === 'list' ? 'active' : ''}" onclick="if(playlistViewMode!=='list') togglePlaylistViewMode(); closeAllOverlays();">Danh sách gọn</button>
      <button type="button" class="pa-opt-chip ${playlistViewMode === 'grid' ? 'active' : ''}" onclick="if(playlistViewMode!=='grid') togglePlaylistViewMode(); closeAllOverlays();">Thẻ lưới</button>
    </div>`;
    html += `<div class="pa-opt-section-title">Thao tác</div><div class="pa-opt-chips">
      <button type="button" class="pa-opt-chip" onclick="closeAllOverlays(); playAllPlaylistsLibrary(false)">▶ Phát tất cả</button>
      <button type="button" class="pa-opt-chip" onclick="closeAllOverlays(); playAllPlaylistsLibrary(true)">🔀 Trộn tất cả</button>
      <button type="button" class="pa-opt-chip" onclick="closeAllOverlays(); togglePlaylistHubMultiSelectMode()">☑ Chọn nhiều Playlist</button>
    </div>`;
  } else if (mode === 'playlist_detail' && activePlaylistDetailId && activePlaylistDetailId !== FAVORITES_PLAYLIST_ID) {
    const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
    if (titleEl) titleEl.innerText = 'Sắp xếp & Tùy chọn Playlist';
    if (subEl) subEl.innerText = pl ? pl.name : 'Playlist';
    const dSorts = [
      ['manual', 'Thứ tự kéo thả'],
      ['alpha', 'Tên bài A-Z'],
      ['artist', 'Nghệ sĩ A-Z'],
      ['duration', 'Thời lượng giảm dần'],
      ['source', 'Nguồn (Local / YT)']
    ];
    html += `<div class="pa-opt-section-title">Sắp xếp bài hát trong Playlist</div><div class="pa-opt-chips">`;
    dSorts.forEach(([k, lbl]) => {
      html += `<button type="button" class="pa-opt-chip ${playlistDetailSortMode === k ? 'active' : ''}" onclick="applyPlaylistDetailSortMode('${escapeHtml(activePlaylistDetailId)}', '${k}')">${lbl}</button>`;
    });
    html += `</div>`;
    html += `<div class="pa-opt-section-title">Thao tác nhanh</div><div class="pa-opt-chips">
      <button type="button" class="pa-opt-chip" onclick="closeAllOverlays(); openPlaylistBatchAddModal('${escapeHtml(activePlaylistDetailId)}')">+ Thêm nhiều bài</button>
      <button type="button" class="pa-opt-chip" onclick="closeAllOverlays(); enqueueEntirePlaylist('${escapeHtml(activePlaylistDetailId)}')">+ Hàng đợi</button>
      <button type="button" class="pa-opt-chip" onclick="closeAllOverlays(); openPlaylistEditorModal('${escapeHtml(activePlaylistDetailId)}')">✎ Sửa tên &amp; ảnh bìa</button>
      <button type="button" class="pa-opt-chip" onclick="closeAllOverlays(); cycleRepeatFromPlaylist()">🔁 Chế độ lặp</button>
    </div>`;
  } else {
    const isGroupMode = (mode === 'groups');
    if (titleEl) titleEl.innerText = isGroupMode ? 'Sắp xếp & Bộ lọc' : 'Sắp xếp & Bộ lọc';
    if (subEl) subEl.innerText = activeLibGroupDetail ? activeLibGroupDetail.title : 'Thư viện nhạc Local';

    if (isGroupMode) {
      const gSorts = [['alpha', 'Tên A-Z'], ['count', 'Nhiều bài nhất'], ['duration', 'Tổng thời lượng']];
      html += `<div class="pa-opt-section-title">Sắp xếp nhóm theo</div><div class="pa-opt-chips">`;
      gSorts.forEach(([k, lbl]) => {
        html += `<button type="button" class="pa-opt-chip ${libGroupSortMode === k ? 'active' : ''}" onclick="setLibGroupSort('${k}')">${lbl}</button>`;
      });
      html += `</div>`;
      if (currentLibCategory === 'albums') {
        html += `<div class="pa-opt-section-title">Hiển thị Album</div><div class="pa-opt-chips">
          <button type="button" class="pa-opt-chip ${libAlbumViewMode === 'grid' ? 'active' : ''}" onclick="if(libAlbumViewMode!=='grid') toggleLibAlbumViewMode(); closeAllOverlays();">Lưới 3 cột</button>
          <button type="button" class="pa-opt-chip ${libAlbumViewMode === 'list' ? 'active' : ''}" onclick="if(libAlbumViewMode!=='list') toggleLibAlbumViewMode(); closeAllOverlays();">Danh sách</button>
        </div>`;
      }
    } else {
      const tSorts = [['alpha', 'Tên A-Z'], ['artist', 'Nghệ sĩ'], ['album', 'Album / Số bài'], ['duration', 'Thời lượng'], ['format', 'Định dạng'], ['recent', 'Mới thêm']];
      html += `<div class="pa-opt-section-title">Sắp xếp bài hát theo</div><div class="pa-opt-chips">`;
      tSorts.forEach(([k, lbl]) => {
        html += `<button type="button" class="pa-opt-chip ${libTrackSortMode === k ? 'active' : ''}" onclick="setLibTrackSort('${k}')">${lbl}</button>`;
      });
      html += `</div>`;
    }

    const filters = [
      ['all', 'Tất cả'],
      ['flac', 'FLAC'],
      ['mp3', 'MP3'],
      ['m4a', 'M4A'],
      ['wav', 'WAV'],
      ['aac', 'AAC'],
      ['ogg', 'OGG / Opus'],
      ['wma', 'WMA'],
      ['lossless', 'Lossless'],
      ['available', 'Khả dụng']
    ];
    html += `<div class="pa-opt-section-title">Định dạng</div><div class="pa-opt-chips">`;
    filters.forEach(([k, lbl]) => {
      html += `<button type="button" class="pa-opt-chip ${libFormatFilter === k ? 'active' : ''}" onclick="setLibFormatFilter('${k}')">${lbl}</button>`;
    });
    html += `</div>`;

    const genreMap = new Map();
    const songArr = Array.isArray(allSongs) ? allSongs : [];
    for (let i = 0; i < songArr.length; i++) {
      const s = songArr[i];
      if (!s) continue;
      const gLabel = String(s.genre || 'Chưa phân loại').trim() || 'Chưa phân loại';
      const gKey = gLabel.toLowerCase();
      if (!genreMap.has(gKey)) genreMap.set(gKey, { key: gKey, label: gLabel, count: 0 });
      genreMap.get(gKey).count++;
    }
    const genreList = Array.from(genreMap.values()).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'));
    if (genreList.length > 0) {
      html += `<div class="pa-opt-section-title">Thể loại</div><div class="pa-opt-chips">`;
      html += `<button type="button" class="pa-opt-chip ${libGenreFilter === 'all' ? 'active' : ''}" onclick="setLibGenreFilter('all')">Tất cả thể loại</button>`;
      genreList.forEach(g => {
        const isAct = String(libGenreFilter || '').toLowerCase() === g.key;
        html += `<button type="button" class="pa-opt-chip ${isAct ? 'active' : ''}" data-genre="${escapeHtml(g.key)}" onclick="setLibGenreFilter(this.dataset.genre)">${escapeHtml(g.label)} (${g.count})</button>`;
      });
      html += `</div>`;
    }

    const filterActive = (typeof hasActiveLibFilters === 'function')
      ? hasActiveLibFilters()
      : (libFormatFilter !== 'all' || (typeof libGenreFilter !== 'undefined' && libGenreFilter !== 'all'));
    html += `<div class="pa-opt-footer-actions">
      <button type="button" class="pa-opt-clear-btn ${filterActive ? 'is-ready' : ''}" onclick="clearAllLibFilters()">✕ Xóa bộ lọc</button>
    </div>`;
  }

  bodyEl.innerHTML = html;
  if (typeof pushOverlayState === 'function') pushOverlayState('sheet');
  const bd = document.getElementById('sheet-backdrop');
  const sh = document.getElementById('lib-options-sheet');
  if (bd) bd.classList.add('active');
  if (sh) sh.classList.add('active');
  vibrate();
}

/* --------------------------------------------------------------------------
   PLAYBACK CONTROLS: PLAY, SHUFFLE, ALL PLAYLISTS, REPEAT, ADD TO QUEUE
   -------------------------------------------------------------------------- */
async function playEntirePlaylist(playlistId, forceShuffle = false) {
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl || !pl.items.length) {
    showToast('Playlist đang trống — hãy thêm bài hát trước');
    return;
  }
  pl.lastPlayedAt = Date.now();
  saveYmsPlaylists();
  if (forceShuffle) {
    if (!isShuffle) {
      window.isShuffle = true;
      safeSetStorage('yms_shuffle', 'true');
      if (typeof btnShuffle !== 'undefined' && btnShuffle) btnShuffle.classList.add('active');
    }
    if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
    const randIdx = Math.floor(Math.random() * pl.items.length);
    await UnifiedPlaybackController.playUnifiedItem(pl.items[randIdx], pl.items, randIdx, playlistId, pl.name);
    showToast(`Phát ngẫu nhiên "${pl.name}"`);
  } else {
    if (isShuffle) {
      window.isShuffle = false;
      safeSetStorage('yms_shuffle', 'false');
      if (typeof btnShuffle !== 'undefined' && btnShuffle) btnShuffle.classList.remove('active');
    }
    if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
    await UnifiedPlaybackController.playUnifiedItem(pl.items[0], pl.items, 0, playlistId, pl.name);
    showToast(`Đang phát "${pl.name}"`);
  }
  if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
  vibrate();
}

async function playAllPlaylistsLibrary(forceShuffle = false) {
  const merged = [];
  const seen = new Set();
  for (const pl of ymsPlaylists) {
    for (const it of (pl.items || [])) {
      const uid = it.source === 'youtube' ? `yt:${it.videoId}` : `local:${it.key}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      merged.push({ ...it });
    }
  }
  if (!merged.length) {
    showToast('Chưa có bài hát nào trong các Playlist');
    return;
  }
  let startIdx = 0;
  if (forceShuffle) {
    if (!isShuffle) {
      window.isShuffle = true;
      safeSetStorage('yms_shuffle', 'true');
      if (typeof btnShuffle !== 'undefined' && btnShuffle) btnShuffle.classList.add('active');
    }
    startIdx = Math.floor(Math.random() * merged.length);
  } else {
    if (isShuffle) {
      window.isShuffle = false;
      safeSetStorage('yms_shuffle', 'false');
      if (typeof btnShuffle !== 'undefined' && btnShuffle) btnShuffle.classList.remove('active');
    }
  }
  if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
  await UnifiedPlaybackController.playUnifiedItem(merged[startIdx], merged, startIdx, null, 'Tất cả Playlist');
  if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
  showToast(forceShuffle ? `Trộn phát ${merged.length} bài từ Playlist` : `Đang phát ${merged.length} bài từ Playlist`);
  vibrate();
}

async function enqueueEntirePlaylist(playlistId) {
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl || !pl.items.length) {
    showToast('Playlist đang trống');
    return;
  }
  const added = await UnifiedPlaybackController.enqueueTracks(pl.items, false);
  showToast(`Đã thêm ${added} bài từ "${pl.name}" vào hàng đợi`);
  vibrate();
}

function cycleRepeatFromPlaylist() {
  if (typeof toggleRepeat === 'function') toggleRepeat();
  if (currentLibCategory === 'playlists' && activePlaylistDetailId && typeof renderLibraryView === 'function') {
    renderLibraryView();
  }
}

async function playPlaylistTrack(playlistId, itemIdx) {
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl || !pl.items[itemIdx]) return;
  pl.lastPlayedAt = Date.now();
  saveYmsPlaylists();
  await UnifiedPlaybackController.playUnifiedItem(pl.items[itemIdx], pl.items, itemIdx, playlistId, pl.name);
  if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
}

function removeItemFromPlaylist(playlistId, itemIdx, e) {
  if (e) e.stopPropagation();
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl) return;
  pl.items.splice(itemIdx, 1);
  pl.updatedAt = Date.now();
  saveYmsPlaylists();
  if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
  if (typeof renderLibraryView === 'function') renderLibraryView();
  showToast('Đã xóa bài khỏi playlist');
}

/* --------------------------------------------------------------------------
   LEVEL 1 <-> LEVEL 2 POWERAMP NAVIGATION & SORT / VIEW TOGGLES
   -------------------------------------------------------------------------- */
function openPlaylistDetailView(playlistId) {
  if (typeof window.saveLibScrollPos === 'function') window.saveLibScrollPos('playlists');
  exitPlaylistHubMultiSelectMode(true);
  activePlaylistDetailId = playlistId;
  lastPlaylistNavDirection = 'open';
  playlistDetailSortMode = 'manual';
  playlistDetailRenderLimit = 80;
  exitPlaylistMultiSelectMode(true);
  const searchInp = document.getElementById('search-input');
  if (searchInp) searchInp.value = '';
  updateLibrarySearchPlaceholderForCategory();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  const libTab = document.getElementById('tab-folders');
  if (libTab) libTab.scrollTop = 0;
  vibrate();
}

function closePlaylistDetailView() {
  exitPlaylistMultiSelectMode(true);
  activePlaylistDetailId = null;
  lastPlaylistNavDirection = 'back';
  const searchInp = document.getElementById('search-input');
  if (searchInp) searchInp.value = '';
  updateLibrarySearchPlaceholderForCategory();
  if (typeof renderLibraryView === 'function') renderLibraryView();
  if (typeof window.restoreLibScrollPos === 'function') window.restoreLibScrollPos('playlists');
  vibrate();
}

function togglePlaylistViewMode() {
  playlistViewMode = (playlistViewMode === 'list') ? 'grid' : 'list';
  safeSetStorage('yms_pl_view_mode_v2', playlistViewMode);
  if (typeof renderLibraryView === 'function') renderLibraryView();
  vibrate();
}

function cyclePlaylistListSort() {
  const order = ['recent', 'last_played', 'created', 'alpha', 'count', 'duration'];
  const nextIdx = (order.indexOf(playlistListSortMode) + 1) % order.length;
  playlistListSortMode = order[nextIdx];
  safeSetStorage('yms_pl_list_sort', playlistListSortMode);
  if (typeof renderLibraryView === 'function') renderLibraryView();
  const labels = {
    recent: 'Mới cập nhật',
    last_played: 'Phát gần đây',
    created: 'Ngày tạo',
    alpha: 'Tên A-Z',
    count: 'Nhiều bài nhất',
    duration: 'Thời lượng dài nhất'
  };
  showToast(`Sắp xếp: ${labels[playlistListSortMode]}`);
  vibrate();
}

function cyclePlaylistDetailSort(playlistId) {
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl || pl.items.length < 2) return;
  const modes = ['alpha', 'artist', 'duration'];
  const nextMode = modes[(modes.indexOf(playlistDetailSortMode) + 1) % modes.length];
  applyPlaylistDetailSortMode(playlistId, nextMode);
  const labels = { alpha: 'Tên bài A-Z', artist: 'Nghệ sĩ A-Z', duration: 'Thời lượng giảm dần' };
  showToast(`Đã sắp xếp theo ${labels[nextMode]}`);
}

/* --------------------------------------------------------------------------
   UNIFIED MULTI-SELECT SYSTEM (PLAYLIST DETAIL, PLAYLIST HUB & LOCAL TRACKS)
   -------------------------------------------------------------------------- */
function getActiveMultiSelectContext() {
  const onLibTab = document.getElementById('tab-folders')?.classList.contains('active');
  if (!onLibTab) return 'none';
  if (currentLibCategory === 'playlists') {
    if (activePlaylistDetailId && activePlaylistDetailId !== FAVORITES_PLAYLIST_ID && isPlaylistMultiSelectMode) return 'playlist_detail';
    if (!activePlaylistDetailId && isPlaylistHubMultiSelectMode) return 'playlist_hub';
    return 'none';
  }
  if (typeof isLocalMultiSelectMode !== 'undefined' && isLocalMultiSelectMode) return 'local';
  return 'none';
}

function updateUnifiedMultiSelectBarUI() {
  const bar = document.getElementById('pa-multiselect-bar');
  if (!bar) return;
  const ctx = getActiveMultiSelectContext();
  const shouldShow = (ctx !== 'none');
  bar.classList.toggle('visible', shouldShow);
  document.body.classList.toggle('has-multiselect-bar', shouldShow);
  if (!shouldShow) return;

  const countLbl = document.getElementById('pa-ms-count-label');
  const selAllBtn = document.getElementById('pa-ms-select-all-btn');
  const slot4Icon = document.getElementById('pa-ms-slot4-icon');
  const slot4Lbl = document.getElementById('pa-ms-slot4-lbl');
  const delLbl = document.getElementById('pa-ms-delete-lbl');

  if (ctx === 'playlist_detail') {
    const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
    const total = pl ? pl.items.length : 0;
    const selCount = selectedPlaylistTrackIndices.size;
    if (countLbl) countLbl.innerText = `Đã chọn ${selCount}/${total} bài`;
    if (selAllBtn) selAllBtn.innerText = (selCount > 0 && selCount === total) ? 'Bỏ chọn' : 'Chọn tất cả';
    if (slot4Icon) slot4Icon.innerText = '↑';
    if (slot4Lbl) slot4Lbl.innerText = 'Lên đầu';
    if (delLbl) delLbl.innerText = 'Xóa khỏi PL';
  } else if (ctx === 'playlist_hub') {
    const total = ymsPlaylists.length;
    const selCount = selectedPlaylistIds.size;
    if (countLbl) countLbl.innerText = `Đã chọn ${selCount}/${total} playlist`;
    if (selAllBtn) selAllBtn.innerText = (selCount > 0 && selCount === total) ? 'Bỏ chọn' : 'Chọn tất cả';
    if (slot4Icon) slot4Icon.innerText = '⧉';
    if (slot4Lbl) slot4Lbl.innerText = 'Nhân bản';
    if (delLbl) delLbl.innerText = 'Xóa PL';
  } else if (ctx === 'local') {
    const scopedSongs = (typeof getLocalTrackListInCurrentContext === 'function') ? getLocalTrackListInCurrentContext() : [];
    const total = scopedSongs.length;
    const selCount = selectedLocalSongKeys.size;
    if (countLbl) countLbl.innerText = `Đã chọn ${selCount}/${total} bài`;
    if (selAllBtn) selAllBtn.innerText = (total > 0 && selCount >= total) ? 'Bỏ chọn' : 'Chọn tất cả';
    if (slot4Icon) slot4Icon.innerText = '♥';
    if (slot4Lbl) slot4Lbl.innerText = 'Yêu thích';
    if (delLbl) delLbl.innerText = 'Gỡ khỏi TV';
  }
}
const updateMultiSelectBarUI = updateUnifiedMultiSelectBarUI;

function toggleMultiSelectAll() {
  const ctx = getActiveMultiSelectContext();
  if (ctx === 'playlist_detail') {
    toggleSelectAllPlaylistTracks();
  } else if (ctx === 'playlist_hub') {
    toggleSelectAllPlaylistHub();
  } else if (ctx === 'local') {
    const scopedSongs = getLocalTrackListInCurrentContext();
    if (!scopedSongs.length) return;
    const allSelected = scopedSongs.every(s => selectedLocalSongKeys.has(s.key));
    if (allSelected) scopedSongs.forEach(s => selectedLocalSongKeys.delete(s.key));
    else scopedSongs.forEach(s => selectedLocalSongKeys.add(s.key));
    if (typeof renderLibraryView === 'function') renderLibraryView();
    updateUnifiedMultiSelectBarUI();
    vibrate();
  }
}

function exitAnyMultiSelectMode() {
  const ctx = getActiveMultiSelectContext();
  if (ctx === 'playlist_detail') exitPlaylistMultiSelectMode(false);
  else if (ctx === 'playlist_hub') exitPlaylistHubMultiSelectMode(false);
  else if (ctx === 'local' && typeof exitLocalMultiSelectMode === 'function') exitLocalMultiSelectMode(false);
}

function getSelectedLocalSongsOrdered() {
  const scoped = getLocalTrackListInCurrentContext();
  const picked = scoped.filter(s => selectedLocalSongKeys.has(s.key));
  if (picked.length) return picked;
  return allSongs.filter(s => selectedLocalSongKeys.has(s.key));
}

async function handleMultiSelectAction(action) {
  const ctx = getActiveMultiSelectContext();
  if (ctx === 'playlist_detail') {
    if (action === 'play') await batchPlaySelectedTracks();
    else if (action === 'queue') await batchEnqueueSelectedTracks();
    else if (action === 'playlist') batchCopySelectedToOtherPlaylist();
    else if (action === 'slot4') batchMoveSelectedToTop();
    else if (action === 'delete') batchRemoveSelectedTracks();
    return;
  }
  if (ctx === 'playlist_hub') {
    const pickedPlaylists = ymsPlaylists.filter(p => selectedPlaylistIds.has(p.id));
    if (!pickedPlaylists.length) {
      showToast('Hãy chọn ít nhất 1 playlist');
      return;
    }
    const mergedItems = [];
    const seen = new Set();
    pickedPlaylists.forEach(pl => {
      (pl.items || []).forEach(it => {
        const uid = it.source === 'youtube' ? `yt:${it.videoId}` : `local:${it.key}`;
        if (!seen.has(uid)) { seen.add(uid); mergedItems.push({ ...it }); }
      });
    });
    if (action === 'play') {
      if (!mergedItems.length) { showToast('Các playlist đã chọn đang trống'); return; }
      exitPlaylistHubMultiSelectMode(false);
      await UnifiedPlaybackController.playUnifiedItem(mergedItems[0], mergedItems, 0, null, `${pickedPlaylists.length} Playlist đã chọn`);
      if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
      showToast(`Đang phát ${mergedItems.length} bài từ ${pickedPlaylists.length} playlist`);
    } else if (action === 'queue') {
      if (!mergedItems.length) { showToast('Các playlist đã chọn đang trống'); return; }
      const added = await UnifiedPlaybackController.enqueueTracks(mergedItems, false);
      exitPlaylistHubMultiSelectMode(false);
      showToast(`Đã thêm ${added} bài vào hàng đợi`);
    } else if (action === 'playlist') {
      if (!mergedItems.length) { showToast('Các playlist đã chọn đang trống'); return; }
      openAddMultipleTracksToPlaylistModal(mergedItems);
    } else if (action === 'slot4') {
      pickedPlaylists.forEach(pl => duplicateYmsPlaylist(pl.id));
      exitPlaylistHubMultiSelectMode(false);
    } else if (action === 'delete') {
      const delCount = pickedPlaylists.length;
      const performBulkDelete = () => {
        ymsPlaylists = ymsPlaylists.filter(p => !selectedPlaylistIds.has(p.id));
        window.ymsPlaylists = ymsPlaylists;
        saveYmsPlaylists();
        exitPlaylistHubMultiSelectMode(false);
        showToast(`Đã xóa ${delCount} playlist`);
        vibrate();
      };
      if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.openConfirmDialog === 'function') {
        YMSSettings.openConfirmDialog({
          title: `Xóa ${delCount} playlist?`,
          message: `Bạn có chắc muốn xóa ${delCount} playlist đã chọn? Các tệp nhạc gốc trên thiết bị vẫn được giữ nguyên.`,
          confirmLabel: `Xóa ${delCount} playlist`,
          cancelLabel: 'Hủy',
          destructive: true,
          onConfirm: performBulkDelete
        });
      } else {
        performBulkDelete();
      }
    }
    return;
  }
  if (ctx === 'local') {
    const pickedSongs = getSelectedLocalSongsOrdered();
    if (!pickedSongs.length) {
      showToast('Hãy chọn ít nhất 1 bài hát');
      return;
    }
    if (action === 'play') {
      exitLocalMultiSelectMode(false);
      await playLocalSongList(pickedSongs, 0, false, `${pickedSongs.length} bài đã chọn`);
    } else if (action === 'queue') {
      const descs = pickedSongs.map(buildUnifiedTrackDescriptorFromLocal);
      const added = await UnifiedPlaybackController.enqueueTracks(descs, false);
      exitLocalMultiSelectMode(false);
      showToast(`Đã thêm ${added} bài vào hàng đợi`);
    } else if (action === 'playlist') {
      const descs = pickedSongs.map(buildUnifiedTrackDescriptorFromLocal);
      openAddMultipleTracksToPlaylistModal(descs);
    } else if (action === 'slot4') {
      let favAdded = 0;
      pickedSongs.forEach(s => {
        if (!favorites.has(s.fileName)) { favorites.add(s.fileName); favAdded++; }
      });
      safeSetStorage('yms_favs', JSON.stringify(Array.from(favorites)));
      if (curIndex >= 0 && allSongs[curIndex] && typeof updateFavUI === 'function') updateFavUI(allSongs[curIndex].fileName);
      exitLocalMultiSelectMode(false);
      showToast(favAdded > 0 ? `Đã thêm ${favAdded} bài vào Yêu thích ♥` : 'Các bài đã nằm trong Yêu thích ♥');
    } else if (action === 'delete') {
      const keys = pickedSongs.map(s => s.key);
      exitLocalMultiSelectMode(true);
      if (typeof deleteLibrarySongsByKeys === 'function') deleteLibrarySongsByKeys(keys);
    }
  }
}

function enterPlaylistHubMultiSelectMode(initialPlaylistId = null) {
  isPlaylistHubMultiSelectMode = true;
  selectedPlaylistIds.clear();
  if (initialPlaylistId) selectedPlaylistIds.add(initialPlaylistId);
  if (typeof renderLibraryView === 'function') renderLibraryView();
  updateUnifiedMultiSelectBarUI();
  vibrate();
}

function exitPlaylistHubMultiSelectMode(silent = false) {
  if (!isPlaylistHubMultiSelectMode && selectedPlaylistIds.size === 0) return;
  isPlaylistHubMultiSelectMode = false;
  selectedPlaylistIds.clear();
  updateUnifiedMultiSelectBarUI();
  if (!silent && currentLibCategory === 'playlists' && !activePlaylistDetailId && typeof renderLibraryView === 'function') {
    renderLibraryView();
  }
}

function togglePlaylistHubMultiSelectMode() {
  if (isPlaylistHubMultiSelectMode) exitPlaylistHubMultiSelectMode(false);
  else enterPlaylistHubMultiSelectMode(null);
}

function togglePlaylistHubSelection(playlistId) {
  if (selectedPlaylistIds.has(playlistId)) selectedPlaylistIds.delete(playlistId);
  else selectedPlaylistIds.add(playlistId);
  const card = document.querySelector(`.pa-pl-card[data-pl-id="${playlistId}"]`);
  if (card) {
    const checked = selectedPlaylistIds.has(playlistId);
    card.classList.toggle('is-selected', checked);
    const cb = card.querySelector('.pa-pl-grid-check, .pa-pl-checkbox');
    if (cb) {
      cb.classList.toggle('checked', checked);
      cb.innerText = checked ? '✓' : '';
    }
  }
  updateUnifiedMultiSelectBarUI();
  vibrate();
}

function toggleSelectAllPlaylistHub() {
  if (selectedPlaylistIds.size === ymsPlaylists.length) selectedPlaylistIds.clear();
  else ymsPlaylists.forEach(pl => selectedPlaylistIds.add(pl.id));
  if (typeof renderLibraryView === 'function') renderLibraryView();
  updateUnifiedMultiSelectBarUI();
  vibrate();
}

function enterPlaylistMultiSelectMode(initialIdx = -1) {
  isPlaylistMultiSelectMode = true;
  selectedPlaylistTrackIndices.clear();
  if (initialIdx >= 0) selectedPlaylistTrackIndices.add(initialIdx);
  if (typeof renderLibraryView === 'function') renderLibraryView();
  updateUnifiedMultiSelectBarUI();
  vibrate();
}

function exitPlaylistMultiSelectMode(silent = false) {
  if (!isPlaylistMultiSelectMode && selectedPlaylistTrackIndices.size === 0) return;
  isPlaylistMultiSelectMode = false;
  selectedPlaylistTrackIndices.clear();
  updateUnifiedMultiSelectBarUI();
  if (!silent && currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
}

function togglePlaylistMultiSelectMode() {
  if (isPlaylistMultiSelectMode) exitPlaylistMultiSelectMode(false);
  else enterPlaylistMultiSelectMode(-1);
}

function togglePlaylistTrackSelection(idx) {
  if (selectedPlaylistTrackIndices.has(idx)) selectedPlaylistTrackIndices.delete(idx);
  else selectedPlaylistTrackIndices.add(idx);
  const row = document.querySelector(`.pa-pl-track-row[data-pl-idx="${idx}"]`);
  if (row) {
    const checked = selectedPlaylistTrackIndices.has(idx);
    row.classList.toggle('is-selected', checked);
    const cb = row.querySelector('.pa-pl-checkbox');
    if (cb) {
      cb.classList.toggle('checked', checked);
      cb.innerText = checked ? '✓' : '';
    }
  }
  updateUnifiedMultiSelectBarUI();
  vibrate();
}

function toggleSelectAllPlaylistTracks() {
  const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
  if (!pl) return;
  if (selectedPlaylistTrackIndices.size === pl.items.length) {
    selectedPlaylistTrackIndices.clear();
  } else {
    pl.items.forEach((_, idx) => selectedPlaylistTrackIndices.add(idx));
  }
  if (typeof renderLibraryView === 'function') renderLibraryView();
  updateUnifiedMultiSelectBarUI();
  vibrate();
}

function getSelectedPlaylistItemsOrdered() {
  const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
  if (!pl) return [];
  return Array.from(selectedPlaylistTrackIndices)
    .sort((a, b) => a - b)
    .map(idx => pl.items[idx])
    .filter(Boolean);
}

async function batchPlaySelectedTracks() {
  const picked = getSelectedPlaylistItemsOrdered();
  if (!picked.length) {
    showToast('Hãy chọn ít nhất 1 bài hát');
    return;
  }
  exitPlaylistMultiSelectMode(false);
  await UnifiedPlaybackController.playUnifiedItem(picked[0], picked, 0, null, 'Bài hát đã chọn');
  if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
  showToast(`Đang phát ${picked.length} bài đã chọn`);
}

async function batchEnqueueSelectedTracks() {
  const picked = getSelectedPlaylistItemsOrdered();
  if (!picked.length) {
    showToast('Hãy chọn ít nhất 1 bài hát');
    return;
  }
  const added = await UnifiedPlaybackController.enqueueTracks(picked, false);
  exitPlaylistMultiSelectMode(false);
  showToast(`Đã thêm ${added} bài vào hàng đợi`);
}

function batchCopySelectedToOtherPlaylist() {
  const picked = getSelectedPlaylistItemsOrdered();
  if (!picked.length) {
    showToast('Hãy chọn ít nhất 1 bài hát');
    return;
  }
  openAddMultipleTracksToPlaylistModal(picked);
}

function batchMoveSelectedToTop() {
  const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
  if (!pl || !selectedPlaylistTrackIndices.size) {
    showToast('Hãy chọn ít nhất 1 bài hát');
    return;
  }
  const selSet = new Set(selectedPlaylistTrackIndices);
  const topItems = [];
  const restItems = [];
  pl.items.forEach((it, idx) => {
    if (selSet.has(idx)) topItems.push(it);
    else restItems.push(it);
  });
  pl.items = [...topItems, ...restItems];
  pl.updatedAt = Date.now();
  playlistDetailSortMode = 'manual';
  saveYmsPlaylists();
  if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
  exitPlaylistMultiSelectMode(false);
  showToast(`Đã đưa ${topItems.length} bài lên đầu danh sách`);
}

function batchRemoveSelectedTracks() {
  const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
  if (!pl || !selectedPlaylistTrackIndices.size) {
    showToast('Hãy chọn ít nhất 1 bài hát');
    return;
  }
  const count = selectedPlaylistTrackIndices.size;
  const selSet = new Set(selectedPlaylistTrackIndices);
  pl.items = pl.items.filter((_, idx) => !selSet.has(idx));
  pl.updatedAt = Date.now();
  saveYmsPlaylists();
  if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
  exitPlaylistMultiSelectMode(false);
  showToast(`Đã xóa ${count} bài khỏi "${pl.name}"`);
}

/* --------------------------------------------------------------------------
   TOUCH & POINTER DRAG-AND-DROP REORDERING ENGINE (60FPS MOBILE + DESKTOP)
   -------------------------------------------------------------------------- */
function attachPlaylistTrackDragHandlers(handleEl, rowEl, playlistId, fromIdx) {
  if (!handleEl || !rowEl) return;

  handleEl.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();

    const pl = ymsPlaylists.find(p => p.id === playlistId);
    if (!pl || pl.items.length < 2) return;

    if (playlistDetailRenderLimit < pl.items.length) {
      playlistDetailRenderLimit = pl.items.length;
      if (typeof renderLibraryView === 'function') renderLibraryView();
      return;
    }

    const listContainer = document.getElementById('pa-pl-track-list');
    const scrollParent = document.getElementById('tab-folders');
    if (!listContainer) return;

    const allRows = Array.from(listContainer.querySelectorAll('.pa-pl-track-row'));
    const startY = e.clientY;
    const startScrollTop = scrollParent ? scrollParent.scrollTop : 0;
    const baseMidYs = allRows.map(r => {
      const rect = r.getBoundingClientRect();
      return rect.top + rect.height * 0.5;
    });
    let targetIdx = fromIdx;
    let autoScrollRaf = null;
    let dragMoveRaf = null;
    let lastClientY = e.clientY;

    rowEl.classList.add('is-dragging');
    if (handleEl.setPointerCapture) {
      try { handleEl.setPointerCapture(e.pointerId); } catch (err) {}
    }
    vibrate();

    const updateDropTarget = (clientY) => {
      rowEl.style.transform = `translate3d(0, ${clientY - startY}px, 0) scale(1.015)`;
      const scrollDelta = scrollParent ? (scrollParent.scrollTop - startScrollTop) : 0;

      let hoverIdx = fromIdx;
      for (let i = 0; i < baseMidYs.length; i++) {
        if (clientY < (baseMidYs[i] - scrollDelta)) {
          hoverIdx = i;
          break;
        }
        hoverIdx = i;
      }
      if (hoverIdx !== targetIdx) {
        if (targetIdx !== fromIdx && allRows[targetIdx]) {
          allRows[targetIdx].classList.remove('drag-over-above', 'drag-over-below');
        }
        targetIdx = hoverIdx;
        if (targetIdx !== fromIdx && allRows[targetIdx]) {
          allRows[targetIdx].classList.add(targetIdx < fromIdx ? 'drag-over-above' : 'drag-over-below');
        }
      }
    };

    const pRectCache = scrollParent ? scrollParent.getBoundingClientRect() : null;
    const runAutoScroll = () => {
      if (!scrollParent || !pRectCache) return;
      const edgeThreshold = 72;
      let scrolled = false;
      if (lastClientY < pRectCache.top + edgeThreshold) {
        scrollParent.scrollTop -= 9;
        scrolled = true;
      } else if (lastClientY > pRectCache.bottom - edgeThreshold) {
        scrollParent.scrollTop += 9;
        scrolled = true;
      }
      if (scrolled) updateDropTarget(lastClientY);
      autoScrollRaf = requestAnimationFrame(runAutoScroll);
    };
    autoScrollRaf = requestAnimationFrame(runAutoScroll);

    const onPointerMove = (ev) => {
      ev.preventDefault();
      lastClientY = ev.clientY;
      if (dragMoveRaf === null) {
        dragMoveRaf = requestAnimationFrame(() => {
          dragMoveRaf = null;
          updateDropTarget(lastClientY);
        });
      }
    };

    const finishDrag = () => {
      if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf);
      if (dragMoveRaf !== null) { cancelAnimationFrame(dragMoveRaf); dragMoveRaf = null; }
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);

      rowEl.classList.remove('is-dragging');
      rowEl.style.transform = '';
      allRows.forEach(r => r.classList.remove('drag-over-above', 'drag-over-below'));

      if (targetIdx !== fromIdx && targetIdx >= 0 && targetIdx < pl.items.length) {
        const [moved] = pl.items.splice(fromIdx, 1);
        pl.items.splice(targetIdx, 0, moved);
        pl.updatedAt = Date.now();
        playlistDetailSortMode = 'manual';
        saveYmsPlaylists();
        if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
        if (typeof renderLibraryView === 'function') renderLibraryView();
        showToast('Đã cập nhật thứ tự bài hát');
        vibrate();
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
  });
}

/* --------------------------------------------------------------------------
   BATCH MULTI-SELECT ADD TRACKS MODAL (LOCAL + YOUTUBE + FAVORITES)
   -------------------------------------------------------------------------- */
function openPlaylistBatchAddModal(playlistId) {
  const pl = ymsPlaylists.find(p => p.id === playlistId);
  if (!pl) return;
  batchAddTargetPlaylistId = playlistId;
  batchAddFilterMode = 'all';
  batchAddSelectedKeys.clear();

  const subEl = document.getElementById('pl-batch-target-sub');
  if (subEl) subEl.innerText = `Thêm vào: ${pl.name}`;
  const searchInp = document.getElementById('pl-batch-search');
  if (searchInp) searchInp.value = '';

  document.querySelectorAll('#playlist-batch-add-modal .yt-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.bfilter === 'all');
  });

  renderPlaylistBatchAddList();
  if (typeof pushOverlayState === 'function') pushOverlayState('modal');
  const bd = document.getElementById('sheet-backdrop');
  const md = document.getElementById('playlist-batch-add-modal');
  if (bd) bd.classList.add('active');
  if (md) md.classList.add('active');
  vibrate();
}

function setBatchAddFilter(mode, btn) {
  batchAddFilterMode = mode;
  document.querySelectorAll('#playlist-batch-add-modal .yt-chip').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  renderPlaylistBatchAddList();
  vibrate();
}

function getBatchAddCandidatePool() {
  const pool = [];
  const seen = new Set();

  for (const s of allSongs) {
    const uid = `local:${s.key}`;
    if (seen.has(uid)) continue;
    seen.add(uid);
    pool.push({
      uid,
      isFav: favorites.has(s.fileName),
      descriptor: buildUnifiedTrackDescriptorFromLocal(s)
    });
  }

  try {
    const ytFavMap = JSON.parse(safeGetStorage('yms_yt_fav_meta_v1', '{}'));
    for (const it of Object.values(ytFavMap)) {
      if (!it || !it.videoId) continue;
      const uid = `yt:${it.videoId}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      pool.push({
        uid,
        isFav: favorites.has(uid),
        descriptor: buildUnifiedTrackDescriptorFromYouTube(it)
      });
    }
  } catch (e) {}

  if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getResults === 'function') {
    for (const yt of YouTubeEngine.getResults()) {
      if (!yt || !yt.videoId) continue;
      const uid = `yt:${yt.videoId}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      pool.push({
        uid,
        isFav: favorites.has(uid),
        descriptor: buildUnifiedTrackDescriptorFromYouTube(yt)
      });
    }
  }

  for (const pl of ymsPlaylists) {
    for (const it of pl.items) {
      if (it.source !== 'youtube' || !it.videoId) continue;
      const uid = `yt:${it.videoId}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      pool.push({
        uid,
        isFav: favorites.has(uid),
        descriptor: { ...it }
      });
    }
  }

  return pool;
}

function getFilteredBatchCandidates() {
  const kw = (document.getElementById('pl-batch-search')?.value || '').toLowerCase().trim();
  return getBatchAddCandidatePool().filter(item => {
    if (batchAddFilterMode === 'local' && item.descriptor.source !== 'local') return false;
    if (batchAddFilterMode === 'youtube' && item.descriptor.source !== 'youtube') return false;
    if (batchAddFilterMode === 'favs' && !item.isFav) return false;
    if (!kw) return true;
    return (`${item.descriptor.title} ${item.descriptor.artist}`).toLowerCase().includes(kw);
  });
}

function updateBatchAddFooterUI() {
  const countEl = document.getElementById('pl-batch-selected-count');
  const btnEl = document.getElementById('pl-batch-confirm-btn');
  const n = batchAddSelectedKeys.size;
  if (countEl) countEl.innerText = `Đã chọn ${n} bài`;
  if (btnEl) btnEl.innerText = n > 0 ? `+ Thêm ${n} bài vào Playlist` : '+ Thêm vào Playlist';
}

function renderPlaylistBatchAddList() {
  const listEl = document.getElementById('pl-batch-candidates-list');
  if (!listEl) return;
  const pl = ymsPlaylists.find(p => p.id === batchAddTargetPlaylistId);
  const existingUids = new Set((pl ? pl.items : []).map(it =>
    it.source === 'youtube' ? `yt:${it.videoId}` : `local:${it.key}`
  ));

  const filtered = getFilteredBatchCandidates();
  updateBatchAddFooterUI();

  if (!filtered.length) {
    listEl.innerHTML = '<div style="text-align:center; padding:24px 12px; color:var(--outline); font-size:12.5px;">Không tìm thấy bài hát phù hợp. Hãy thêm nhạc Local hoặc tìm bài trên tab YouTube trước!</div>';
    return;
  }

  const slice = filtered.slice(0, 150);
  const frag = document.createDocumentFragment();
  const lookup = buildPlaylistSongLookup();

  slice.forEach(entry => {
    const d = entry.descriptor;
    const alreadyInPl = existingUids.has(entry.uid);
    const isChecked = batchAddSelectedKeys.has(entry.uid);

    const row = document.createElement('div');
    row.className = `pa-pl-track-row ${isChecked ? 'is-selected' : ''}`;
    if (alreadyInPl) row.style.opacity = '0.58';

    const art = resolvePlaylistTrackArtwork(d, lookup);
    const dur = resolvePlaylistTrackDuration(d, lookup);
    const metaParts = [d.artist || 'Nghệ sĩ chưa biết'];
    if (dur > 0) metaParts.push(fmtTime(dur));
    if (d.source === 'youtube') metaParts.push('YouTube');

    row.innerHTML = `
      <span class="pa-pl-checkbox always-show ${isChecked ? 'checked' : ''}">${isChecked ? '✓' : ''}</span>
      <img class="pa-pl-track-thumb" style="width:40px; height:40px; min-width:40px;" src="${escapeHtml(art)}" alt="" loading="lazy" onerror="this.onerror=null;this.src=defaultSvgCover;">
      <div class="pa-pl-track-meta">
        <span class="pa-pl-track-title" style="font-size:13.5px;">${escapeHtml(d.title)}</span>
        <span class="pa-pl-track-sub">${escapeHtml(metaParts.join(' · '))}</span>
      </div>
      ${alreadyInPl ? '<span style="font-size:11px; font-weight:700; color:var(--primary); padding-right:4px; flex-shrink:0;">Đã có</span>' : ''}
    `;

    const localMatch = d.source !== 'youtube' ? resolvePlaylistLocalMatch(d, lookup) : null;
    if (localMatch) {
      const imgEl = row.querySelector('.pa-pl-track-thumb');
      if (imgEl && typeof bindSongCoverImg === 'function') bindSongCoverImg(imgEl, localMatch);
    }

    row.onclick = () => {
      if (batchAddSelectedKeys.has(entry.uid)) batchAddSelectedKeys.delete(entry.uid);
      else batchAddSelectedKeys.add(entry.uid);
      const nowChecked = batchAddSelectedKeys.has(entry.uid);
      row.classList.toggle('is-selected', nowChecked);
      const cb = row.querySelector('.pa-pl-checkbox');
      if (cb) {
        cb.classList.toggle('checked', nowChecked);
        cb.innerText = nowChecked ? '✓' : '';
      }
      updateBatchAddFooterUI();
      vibrate();
    };

    frag.appendChild(row);
  });

  listEl.innerHTML = '';
  listEl.appendChild(frag);
}

function toggleSelectAllBatchCandidates() {
  const filtered = getFilteredBatchCandidates().slice(0, 150);
  if (!filtered.length) return;
  const allSelected = filtered.every(e => batchAddSelectedKeys.has(e.uid));
  if (allSelected) {
    filtered.forEach(e => batchAddSelectedKeys.delete(e.uid));
  } else {
    filtered.forEach(e => batchAddSelectedKeys.add(e.uid));
  }
  renderPlaylistBatchAddList();
  vibrate();
}

function confirmBatchAddTracksToPlaylist() {
  const pl = ymsPlaylists.find(p => p.id === batchAddTargetPlaylistId);
  if (!pl) return;
  if (!batchAddSelectedKeys.size) {
    showToast('Hãy chọn ít nhất 1 bài hát');
    return;
  }

  const poolMap = new Map(getBatchAddCandidatePool().map(e => [e.uid, e.descriptor]));
  const existingUids = new Set(pl.items.map(it =>
    it.source === 'youtube' ? `yt:${it.videoId}` : `local:${it.key}`
  ));

  let addedCount = 0;
  for (const uid of batchAddSelectedKeys) {
    if (existingUids.has(uid)) continue;
    const desc = poolMap.get(uid);
    if (desc) {
      pl.items.push({ ...desc });
      existingUids.add(uid);
      addedCount++;
    }
  }

  pl.updatedAt = Date.now();
  saveYmsPlaylists();
  if (typeof UnifiedPlaybackController !== 'undefined') UnifiedPlaybackController.syncPlaylistQueueUpdate(pl.id, pl.items);
  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (currentLibCategory === 'playlists' && typeof renderLibraryView === 'function') renderLibraryView();
  showToast(addedCount > 0 ? `Đã thêm ${addedCount} bài vào "${pl.name}"` : `Các bài đã có sẵn trong "${pl.name}"`);
  vibrate();
}

function openYouTubePlaylistsShortcut() {
  if (typeof setTab === 'function') setTab('folders', document.querySelectorAll('.nav-item')[2]);
  const plPill = document.querySelector('#lib-nav-pills .lib-pill[data-cat="playlists"]');
  if (typeof setLibCategory === 'function') setLibCategory('playlists', plPill);
}

/* --------------------------------------------------------------------------
   EXTEND setLibCategory & renderLibraryView FOR POWERAMP PLAYLIST HUB & DETAIL
   -------------------------------------------------------------------------- */
const _origSetLibCategory = (typeof setLibCategory === 'function') ? setLibCategory : null;
setLibCategory = function(cat, btn) {
  if (cat !== 'playlists') {
    exitPlaylistMultiSelectMode(true);
    exitPlaylistHubMultiSelectMode(true);
  }
  const res = _origSetLibCategory ? _origSetLibCategory(cat, btn) : undefined;
  updateLibrarySearchPlaceholderForCategory();
  return res;
};

function buildPlaylistTrackRowEl(pl, item, origIdx, qState, isAppPlaying, kw, lookup) {
  const isPlayingThis = (qState.playlistId === pl.id && qState.index === origIdx);
  const isSelected = selectedPlaylistTrackIndices.has(origIdx);
  const art = resolvePlaylistTrackArtwork(item, lookup);
  const dur = resolvePlaylistTrackDuration(item, lookup);
  const localMatch = resolvePlaylistLocalMatch(item, lookup);
  const isMissingLocal = !!(localMatch && localMatch.missing);
  const firstChar = (typeof getFirstAlphaChar === 'function') ? getFirstAlphaChar(item.title) : '#';

  const metaParts = [item.artist || 'Nghệ sĩ chưa biết'];
  if (dur > 0) metaParts.push(fmtTime(dur));
  if (item.source === 'youtube') metaParts.push('YouTube');
  else if (isMissingLocal) metaParts.push('Mất tệp');

  const row = document.createElement('div');
  row.className = `pa-pl-track-row${isPlayingThis ? ' is-playing' : ''}${isSelected ? ' is-selected' : ''}${isMissingLocal ? ' is-missing' : ''}`;
  row.dataset.plIdx = String(origIdx);
  row.setAttribute('data-firstchar', firstChar);

  const numHtml = isPlayingThis
    ? `<div class="eq-wave ${isAppPlaying ? 'playing' : ''}" style="display:flex; justify-content:center;"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>`
    : `${origIdx + 1}`;

  row.innerHTML = `
    <span class="pa-pl-checkbox ${isSelected ? 'checked' : ''}">${isSelected ? '✓' : ''}</span>
    <span class="pa-pl-track-num">${numHtml}</span>
    <img class="pa-pl-track-thumb" src="${escapeHtml(art)}" alt="" loading="lazy" onerror="this.onerror=null;this.src=defaultSvgCover;">
    <div class="pa-pl-track-meta">
      <span class="pa-pl-track-title">${escapeHtml(item.title)}</span>
      <span class="pa-pl-track-sub">${escapeHtml(metaParts.join(' · '))}</span>
    </div>
    <button type="button" class="pa-pl-track-more" onclick="openPlaylistTrackContextSheet('${escapeHtml(pl.id)}', ${origIdx}, event)" title="Tùy chọn bài hát" aria-label="Tùy chọn bài hát">⋮</button>
    <span class="pa-drag-handle" title="Giữ và kéo để sắp xếp" aria-label="Kéo để sắp xếp">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M4 9h16v2H4V9zm0 4h16v2H4v-2z"/></svg>
    </span>
  `;

  if (localMatch) {
    const imgEl = row.querySelector('.pa-pl-track-thumb');
    if (imgEl && typeof bindSongCoverImg === 'function') bindSongCoverImg(imgEl, localMatch);
  }

  let longPressTimer = null;
  let longPressed = false;
  row.addEventListener('pointerdown', (ev) => {
    if (ev.target && ev.target.closest('.pa-drag-handle, .pa-pl-track-more')) return;
    longPressed = false;
    longPressTimer = setTimeout(() => {
      longPressed = true;
      if (!isPlaylistMultiSelectMode) enterPlaylistMultiSelectMode(origIdx);
      else togglePlaylistTrackSelection(origIdx);
    }, 430);
  });
  const clearLp = () => { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } };
  row.addEventListener('pointerup', clearLp);
  row.addEventListener('pointercancel', clearLp);
  row.addEventListener('pointermove', clearLp);

  row.onclick = (ev) => {
    if (longPressed) { longPressed = false; return; }
    if (ev.target && ev.target.closest('.pa-drag-handle, .pa-pl-track-more')) return;
    if (isPlaylistMultiSelectMode) {
      togglePlaylistTrackSelection(origIdx);
      return;
    }
    vibrate();
    playPlaylistTrack(pl.id, origIdx);
  };

  const handleEl = row.querySelector('.pa-drag-handle');
  if (!kw) {
    attachPlaylistTrackDragHandlers(handleEl, row, pl.id, origIdx);
  } else if (handleEl) {
    handleEl.style.opacity = '0.22';
    handleEl.style.pointerEvents = 'none';
  }
  return row;
}

function ensurePlaylistLazyScrollListener() {
  const libTab = document.getElementById('tab-folders');
  if (!libTab || libTab.dataset.plLazyBound === '1') return;
  libTab.dataset.plLazyBound = '1';
  libTab.addEventListener('scroll', () => {
    if (currentLibCategory !== 'playlists' || !activePlaylistDetailId) return;
    const kw = (document.getElementById('search-input')?.value || '').trim();
    if (kw) return;
    const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
    if (!pl || playlistDetailRenderLimit >= pl.items.length) return;
    if (libTab.scrollTop + libTab.clientHeight < libTab.scrollHeight - 240) return;

    const listEl = document.getElementById('pa-pl-track-list');
    if (!listEl) return;
    const prevLimit = playlistDetailRenderLimit;
    playlistDetailRenderLimit = Math.min(pl.items.length, prevLimit + 80);
    const qState = UnifiedPlaybackController.getQueueState();
    const isAppPlaying = (typeof isAppPlayingNow === 'function') ? isAppPlayingNow() : false;
    const lookup = buildPlaylistSongLookup();
    const frag = document.createDocumentFragment();
    for (let i = prevLimit; i < playlistDetailRenderLimit; i++) {
      frag.appendChild(buildPlaylistTrackRowEl(pl, pl.items[i], i, qState, isAppPlaying, '', lookup));
    }
    listEl.appendChild(frag);
    const moreBtn = document.getElementById('pa-pl-load-more-btn');
    if (moreBtn) {
      if (playlistDetailRenderLimit >= pl.items.length) moreBtn.remove();
      else moreBtn.innerText = `Hiển thị thêm (${pl.items.length - playlistDetailRenderLimit} bài còn lại)`;
    }
  }, { passive: true });
}

const _origRenderLibraryView = (typeof renderLibraryView === 'function') ? renderLibraryView : null;
renderLibraryView = function(expandAll = false) {
  updateLibrarySearchPlaceholderForCategory();
  if (typeof updateLibraryStatsBar === 'function') updateLibraryStatsBar();

  if (!expandAll) {
    const foldersTabEl = document.getElementById('tab-folders');
    if (foldersTabEl && !foldersTabEl.classList.contains('active')) {
      window._libViewDirty = true;
      return;
    }
  }
  window._libViewDirty = false;

  if (currentLibCategory === 'playlists') {
    const box = document.getElementById('song-list');
    const toolbarSlot = document.getElementById('pa-lib-toolbar-slot');
    if (toolbarSlot && toolbarSlot._lastToolbarHtml !== '') {
      toolbarSlot._lastToolbarHtml = '';
      toolbarSlot.innerHTML = '';
    }
    const navThumbEl = document.getElementById('lib-nav-indicator');
    if (navThumbEl && !navThumbEl.classList.contains('is-ready') && typeof window.syncLibNavIndicator === 'function') {
      requestAnimationFrame(() => window.syncLibNavIndicator(true));
    }
    if (typeof syncLibSearchClearState === 'function') syncLibSearchClearState();
    if (typeof updateAlphaIndexVisibility === 'function') updateAlphaIndexVisibility();
    ensurePlaylistLazyScrollListener();
    if (!box) return;
    box._libRenderSig = '';

    if (activePlaylistDetailId && activePlaylistDetailId !== FAVORITES_PLAYLIST_ID && !ymsPlaylists.some(p => p.id === activePlaylistDetailId)) {
      activePlaylistDetailId = null;
    }

    const qState = (typeof UnifiedPlaybackController !== 'undefined') ? UnifiedPlaybackController.getQueueState() : { playlistId: null, index: -1 };
    const isAppPlaying = (typeof isAppPlayingNow === 'function') ? isAppPlayingNow() : false;
    const kw = (document.getElementById('search-input')?.value || '').toLowerCase().trim();
    const searchOpen = document.getElementById('lib-search-wrap')?.classList.contains('open');
    const lookup = buildPlaylistSongLookup();

    if (activePlaylistDetailId === FAVORITES_PLAYLIST_ID) {
      const favSnap = getFavoritePlaylistSnapshot(kw);
      const favDetailSig = [
        'pl_fav', kw,
        favSnap.totalCount,
        favSnap.filteredLocal.map(s => `${s.key}:${s.missing ? 1 : 0}`).join('\u0001'),
        favSnap.filteredYt.map(it => it.videoId || '').join('\u0001')
      ].join('|');
      if (box._plRenderSig === favDetailSig && box.querySelector('.pa-pl-shell')) {
        const shufBtn = box.querySelector('.pa-pl-cta-shuffle');
        if (shufBtn) shufBtn.classList.toggle('active', !!(isShuffle && qState.playlistId === FAVORITES_PLAYLIST_ID));
        const secBtns = box.querySelectorAll('.pa-pl-secondary-icons .pa-pl-icon-btn');
        if (secBtns[0]) secBtns[0].classList.toggle('active', repeatMode > 0);
        if (secBtns[1]) secBtns[1].classList.toggle('active', !!searchOpen);
        const rows = box.querySelectorAll('.pa-pl-track-row[data-fav-local-id]');
        for (let r = 0; r < rows.length; r++) {
          const row = rows[r];
          const isCur = (typeof curIndex === 'number' && Number(row.dataset.favLocalId) === curIndex);
          row.classList.toggle('is-playing', isCur);
          const numEl = row.querySelector('.pa-pl-track-num');
          if (numEl) {
            if (isCur) {
              if (!numEl.querySelector('.eq-wave')) {
                numEl.innerHTML = `<div class="eq-wave ${isAppPlaying ? 'playing' : ''}" style="display:flex; justify-content:center;"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>`;
              } else {
                const eq = numEl.querySelector('.eq-wave');
                if (eq) eq.classList.toggle('playing', !!isAppPlaying);
              }
            } else {
              const ord = String(Number(row.dataset.favOrd || 0) + 1);
              if (numEl.textContent !== ord) numEl.textContent = ord;
            }
          }
        }
        updateUnifiedMultiSelectBarUI();
        return;
      }
      box._plRenderSig = favDetailSig;
      const animCls = lastPlaylistNavDirection === 'open' ? 'pa-view-enter-right' : '';
      lastPlaylistNavDirection = 'none';

      const wrap = document.createElement('div');
      wrap.className = `pa-pl-shell${animCls ? ' ' + animCls : ''}`;
      if (animCls && typeof window.bindLibViewAnimCleanup === 'function') window.bindLibViewAnimCleanup(wrap);

      const backBar = document.createElement('div');
      backBar.className = 'pa-pl-back-bar';
      backBar.innerHTML = `
        <button type="button" class="pa-pl-back-btn" onclick="closePlaylistDetailView()">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          <span>Playlist</span>
        </button>
        <span class="pa-fav-pin-badge">★ Ghim đầu danh sách</span>
      `;
      wrap.appendChild(backBar);

      const metaSubParts = [`${favSnap.totalCount} bài hát`];
      if (favSnap.durLabel) metaSubParts.push(favSnap.durLabel);

      const hero = document.createElement('div');
      hero.className = 'pa-pl-hero';
      hero.innerHTML = `
        <div class="pa-pl-hero-top">
          <div class="pa-pl-mosaic is-fav-tile pa-pl-hero-art">
            <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
          </div>
          <div class="pa-pl-hero-meta">
            <div class="pa-pl-hero-title">Yêu thích</div>
            <div class="pa-pl-hero-desc">Tổng hợp các bài hát bạn đã thả tim từ Local &amp; YouTube</div>
            <div class="pa-pl-hero-sub">${escapeHtml(metaSubParts.join(' · '))}</div>
          </div>
        </div>
        <div class="pa-pl-actions-bar">
          <div class="pa-pl-primary-cta-group">
            <button type="button" class="pa-pl-cta-play" onclick="playFavoritesPlaylist(false)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              <span>Phát tất cả</span>
            </button>
            <button type="button" class="pa-pl-cta-shuffle ${isShuffle && qState.playlistId === FAVORITES_PLAYLIST_ID ? 'active' : ''}" onclick="playFavoritesPlaylist(true)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.45 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
              <span>Trộn bài</span>
            </button>
          </div>
          <div class="pa-pl-secondary-icons">
            <button type="button" class="pa-pl-icon-btn ${repeatMode > 0 ? 'active' : ''}" onclick="cycleRepeatFromPlaylist()" title="Chế độ lặp" aria-label="Chế độ lặp">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/>${repeatMode === 2 ? '<circle cx="12" cy="12" r="2.6"/>' : ''}</svg>
            </button>
            <button type="button" class="pa-pl-icon-btn ${searchOpen ? 'active' : ''}" onclick="toggleLibrarySearchBar()" title="Tìm trong Yêu thích" aria-label="Tìm trong Yêu thích">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            </button>
          </div>
        </div>
      `;
      wrap.appendChild(hero);

      if (favSnap.totalCount === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'pa-pl-empty-state';
        emptyBox.innerHTML = `
          <div class="pa-pl-empty-icon">♥</div>
          <div class="pa-pl-empty-title">Chưa có bài hát yêu thích</div>
          <div class="pa-pl-empty-desc">Chạm biểu tượng ♥ ở trình phát hoặc menu bài hát để ghim vào danh sách này.</div>
        `;
        wrap.appendChild(emptyBox);
        box.innerHTML = '';
        box.appendChild(wrap);
        updateUnifiedMultiSelectBarUI();
        return;
      }

      if (!favSnap.filteredLocal.length && !favSnap.filteredYt.length) {
        const noMatch = document.createElement('div');
        noMatch.style.cssText = 'text-align:center; padding:28px 16px; color:var(--outline); font-size:13px;';
        noMatch.innerText = 'Không tìm thấy bài hát yêu thích phù hợp.';
        wrap.appendChild(noMatch);
        box.innerHTML = '';
        box.appendChild(wrap);
        updateUnifiedMultiSelectBarUI();
        return;
      }

      const trackListEl = document.createElement('div');
      trackListEl.className = 'pa-pl-track-list';

      favSnap.filteredLocal.forEach((song, idx) => {
        const isCurrent = (typeof curIndex === 'number' && song.id === curIndex);
        const durLabel = song.duration > 0 ? ` · ${fmtTime(song.duration)}` : '';
        const spec = (typeof formatAudioSpecShort === 'function') ? formatAudioSpecShort(song) : (song.format || 'LOCAL');
        const firstChar = (typeof getFirstAlphaChar === 'function') ? getFirstAlphaChar(song.title) : '#';
        const row = document.createElement('div');
        row.className = `pa-pl-track-row${isCurrent ? ' is-playing' : ''}${song.missing ? ' is-missing' : ''}`;
        row.dataset.favLocalId = String(song.id);
        row.dataset.favOrd = String(idx);
        row.setAttribute('data-firstchar', firstChar);
        row.innerHTML = `
          <span class="pa-pl-track-num">${isCurrent ? `<div class="eq-wave ${isAppPlaying ? 'playing' : ''}" style="display:flex; justify-content:center;"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>` : `${idx + 1}`}</span>
          <img class="pa-pl-track-thumb" src="${escapeHtml(song.coverUrl || defaultSvgCover)}" alt="" loading="lazy" onerror="this.onerror=null;this.src=defaultSvgCover;">
          <div class="pa-pl-track-meta">
            <span class="pa-pl-track-title">${escapeHtml(song.title)}</span>
            <span class="pa-pl-track-sub">${escapeHtml(spec)} · ${escapeHtml(song.artist || 'Nghệ sĩ chưa biết')}${durLabel}</span>
          </div>
          <button type="button" class="pa-pl-track-more pa-fav-heart-btn" title="Bỏ yêu thích" aria-label="Bỏ yêu thích">♥</button>
          <button type="button" class="pa-pl-track-more" title="Tùy chọn bài hát" aria-label="Tùy chọn bài hát">⋮</button>
        `;
        const imgEl = row.querySelector('.pa-pl-track-thumb');
        if (imgEl && typeof bindSongCoverImg === 'function') bindSongCoverImg(imgEl, song);
        const heartBtn = row.querySelector('.pa-fav-heart-btn');
        if (heartBtn) heartBtn.onclick = (ev) => removeTrackFromFavoritesInView(song.fileName, ev);
        const moreBtns = row.querySelectorAll('.pa-pl-track-more');
        if (moreBtns[1]) moreBtns[1].onclick = (ev) => { if (typeof openBottomSheet === 'function') openBottomSheet(song.id, ev); };
        row.onclick = (ev) => {
          if (ev.target && ev.target.closest('button')) return;
          vibrate();
          const allDescs = favSnap.filteredLocal.map(buildUnifiedTrackDescriptorFromLocal).concat(favSnap.filteredYt.map(buildUnifiedTrackDescriptorFromYouTube));
          UnifiedPlaybackController.playUnifiedItem(allDescs[idx], allDescs, idx, FAVORITES_PLAYLIST_ID, 'Bài hát yêu thích');
          if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
        };
        trackListEl.appendChild(row);
      });

      favSnap.filteredYt.forEach((it, yIdx) => {
        const durLabel = it.duration > 0 ? ` · ${fmtTime(it.duration)}` : '';
        const rowNum = favSnap.filteredLocal.length + yIdx;
        const firstChar = (typeof getFirstAlphaChar === 'function') ? getFirstAlphaChar(it.title) : '#';
        const row = document.createElement('div');
        row.className = 'pa-pl-track-row';
        row.setAttribute('data-firstchar', firstChar);
        row.innerHTML = `
          <span class="pa-pl-track-num">${rowNum + 1}</span>
          <img class="pa-pl-track-thumb" src="${escapeHtml(it.thumbnail || defaultSvgCover)}" alt="" loading="lazy" onerror="this.onerror=null;this.src=defaultSvgCover;">
          <div class="pa-pl-track-meta">
            <span class="pa-pl-track-title">${escapeHtml(it.title)}</span>
            <span class="pa-pl-track-sub"><span class="source-badge yt">YT</span> ${escapeHtml(it.channelTitle || it.artist || 'YouTube')}${durLabel}</span>
          </div>
          <button type="button" class="pa-pl-track-more pa-fav-heart-btn" title="Bỏ yêu thích" aria-label="Bỏ yêu thích">♥</button>
        `;
        const heartBtn = row.querySelector('.pa-fav-heart-btn');
        if (heartBtn) heartBtn.onclick = (ev) => removeTrackFromFavoritesInView(`yt:${it.videoId}`, ev);
        row.onclick = (ev) => {
          if (ev.target && ev.target.closest('button')) return;
          vibrate();
          const allDescs = favSnap.filteredLocal.map(buildUnifiedTrackDescriptorFromLocal).concat(favSnap.filteredYt.map(buildUnifiedTrackDescriptorFromYouTube));
          UnifiedPlaybackController.playUnifiedItem(allDescs[rowNum], allDescs, rowNum, FAVORITES_PLAYLIST_ID, 'Bài hát yêu thích');
          if (typeof setTab === 'function') setTab('player', document.querySelectorAll('.nav-item')[0]);
        };
        trackListEl.appendChild(row);
      });

      wrap.appendChild(trackListEl);
      box.innerHTML = '';
      box.appendChild(wrap);
      updateUnifiedMultiSelectBarUI();
      return;
    }

    if (activePlaylistDetailId) {
      const pl = ymsPlaylists.find(p => p.id === activePlaylistDetailId);
      const stats = getPlaylistStats(pl, lookup);
      const indexedItemsPreview = (pl && Array.isArray(pl.items))
        ? pl.items.map((item, origIdx) => ({ item, origIdx })).filter(({ item }) => !kw || (`${item.title} ${item.artist}`).toLowerCase().includes(kw))
        : [];
      const visibleCountPreview = kw ? indexedItemsPreview.length : Math.min(indexedItemsPreview.length, playlistDetailRenderLimit);
      const plDetailSig = [
        'pl_detail', pl.id, pl.name || '', pl.description || '', pl.updatedAt || 0,
        kw, playlistDetailSortMode, isPlaylistMultiSelectMode ? 1 : 0,
        indexedItemsPreview.length, visibleCountPreview,
        indexedItemsPreview.slice(0, visibleCountPreview).map(v => `${v.origIdx}:${v.item.key || v.item.videoId || ''}`).join('\u0001')
      ].join('|');

      if (box._plRenderSig === plDetailSig && box.querySelector('.pa-pl-shell')) {
        const shufBtn = box.querySelector('.pa-pl-cta-shuffle');
        if (shufBtn) shufBtn.classList.toggle('active', !!(isShuffle && qState.playlistId === pl.id));
        const secBtns = box.querySelectorAll('.pa-pl-secondary-icons .pa-pl-icon-btn');
        if (secBtns[0]) secBtns[0].classList.toggle('active', repeatMode > 0);
        if (secBtns[1]) secBtns[1].classList.toggle('active', !!searchOpen);
        if (secBtns[2]) secBtns[2].classList.toggle('active', !!isPlaylistMultiSelectMode);
        const rows = box.querySelectorAll('.pa-pl-track-row[data-pl-idx]');
        for (let r = 0; r < rows.length; r++) {
          const row = rows[r];
          const origIdx = Number(row.dataset.plIdx);
          const isPlayingThis = (qState.playlistId === pl.id && qState.index === origIdx);
          const isSel = selectedPlaylistTrackIndices.has(origIdx);
          row.classList.toggle('is-playing', isPlayingThis);
          row.classList.toggle('is-selected', isSel);
          const cb = row.querySelector('.pa-pl-checkbox');
          if (cb) {
            cb.classList.toggle('checked', isSel);
            const nextChk = isSel ? '✓' : '';
            if (cb.innerText !== nextChk) cb.innerText = nextChk;
          }
          const numEl = row.querySelector('.pa-pl-track-num');
          if (numEl) {
            if (isPlayingThis) {
              if (!numEl.querySelector('.eq-wave')) {
                numEl.innerHTML = `<div class="eq-wave ${isAppPlaying ? 'playing' : ''}" style="display:flex; justify-content:center;"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>`;
              } else {
                const eq = numEl.querySelector('.eq-wave');
                if (eq) eq.classList.toggle('playing', !!isAppPlaying);
              }
            } else {
              const ord = String(origIdx + 1);
              if (numEl.textContent !== ord) numEl.textContent = ord;
            }
          }
        }
        updateUnifiedMultiSelectBarUI();
        return;
      }
      box._plRenderSig = plDetailSig;

      const animCls = lastPlaylistNavDirection === 'open' ? 'pa-view-enter-right' : '';
      lastPlaylistNavDirection = 'none';

      const sortLabels = { manual: 'Thủ công', alpha: 'A-Z', artist: 'Nghệ sĩ', duration: 'Thời lượng', source: 'Nguồn' };
      const metaSubParts = [`${stats.count} bài hát`];
      if (stats.durLabel) metaSubParts.push(stats.durLabel);
      if (playlistDetailSortMode !== 'manual') metaSubParts.push(sortLabels[playlistDetailSortMode]);

      const wrap = document.createElement('div');
      wrap.className = `pa-pl-shell${animCls ? ' ' + animCls : ''}`;
      if (animCls && typeof window.bindLibViewAnimCleanup === 'function') window.bindLibViewAnimCleanup(wrap);

      const backBar = document.createElement('div');
      backBar.className = 'pa-pl-back-bar';
      backBar.innerHTML = `
        <button type="button" class="pa-pl-back-btn" onclick="closePlaylistDetailView()">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          <span>Playlist</span>
        </button>
        <button type="button" class="btn-tool" style="min-height:38px; padding:0 12px; font-size:12.5px;" onclick="openPlaylistBatchAddModal('${escapeHtml(pl.id)}')">+ Thêm bài</button>
      `;
      wrap.appendChild(backBar);

      const hero = document.createElement('div');
      hero.className = 'pa-pl-hero';
      hero.innerHTML = `
        <div class="pa-pl-hero-top">
          <div onclick="openPlaylistEditorModal('${escapeHtml(pl.id)}')" style="cursor:pointer;" title="Chỉnh sửa ảnh bìa & thông tin">
            ${buildPlaylistMosaicHtml(pl, 'pa-pl-hero-art', '', lookup)}
          </div>
          <div class="pa-pl-hero-meta">
            <div class="pa-pl-hero-title" onclick="openPlaylistEditorModal('${escapeHtml(pl.id)}')" title="Chạm để đổi tên">${escapeHtml(pl.name)}</div>
            ${pl.description ? `<div class="pa-pl-hero-desc">${escapeHtml(pl.description)}</div>` : ''}
            <div class="pa-pl-hero-sub">${escapeHtml(metaSubParts.join(' · '))}</div>
          </div>
        </div>
        <div class="pa-pl-actions-bar">
          <div class="pa-pl-primary-cta-group">
            <button type="button" class="pa-pl-cta-play" onclick="playEntirePlaylist('${escapeHtml(pl.id)}', false)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              <span>Phát tất cả</span>
            </button>
            <button type="button" class="pa-pl-cta-shuffle ${isShuffle && qState.playlistId === pl.id ? 'active' : ''}" onclick="playEntirePlaylist('${escapeHtml(pl.id)}', true)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.45 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
              <span>Trộn bài</span>
            </button>
          </div>
          <div class="pa-pl-secondary-icons">
            <button type="button" class="pa-pl-icon-btn ${repeatMode > 0 ? 'active' : ''}" onclick="cycleRepeatFromPlaylist()" title="${repeatMode === 2 ? 'Lặp 1 bài' : (repeatMode === 1 ? 'Lặp tất cả' : 'Lặp lại')}" aria-label="Chế độ lặp">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/>${repeatMode === 2 ? '<circle cx="12" cy="12" r="2.6"/>' : ''}</svg>
            </button>
            <button type="button" class="pa-pl-icon-btn ${searchOpen ? 'active' : ''}" onclick="toggleLibrarySearchBar()" title="Tìm trong playlist" aria-label="Tìm trong playlist">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            </button>
            <button type="button" class="pa-pl-icon-btn ${isPlaylistMultiSelectMode ? 'active' : ''}" onclick="togglePlaylistMultiSelectMode()" title="Chọn nhiều bài" aria-label="Chọn nhiều bài">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
            </button>
            <button type="button" class="pa-pl-icon-btn" onclick="openPlaylistContextSheet('${escapeHtml(pl.id)}', event)" title="Tùy chọn playlist" aria-label="Tùy chọn playlist">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
            </button>
          </div>
        </div>
      `;
      wrap.appendChild(hero);
      observePlaylistMosaicHydration(hero, pl, lookup);

      if (!pl.items.length) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'pa-pl-empty-state';
        emptyBox.innerHTML = `
          <div class="pa-pl-empty-icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
          </div>
          <div class="pa-pl-empty-title">Playlist chưa có bài hát</div>
          <div class="pa-pl-empty-desc">Thêm nhiều bài hát từ thư viện nhạc Local hoặc YouTube Music ngay.</div>
          <button type="button" class="pa-pl-create-btn" onclick="openPlaylistBatchAddModal('${escapeHtml(pl.id)}')">+ Thêm bài hát</button>
        `;
        wrap.appendChild(emptyBox);
        box.innerHTML = '';
        box.appendChild(wrap);
        updateUnifiedMultiSelectBarUI();
        return;
      }

      const indexedItems = pl.items
        .map((item, origIdx) => ({ item, origIdx }))
        .filter(({ item }) => !kw || (`${item.title} ${item.artist}`).toLowerCase().includes(kw));

      if (!indexedItems.length) {
        const noMatch = document.createElement('div');
        noMatch.style.cssText = 'text-align:center; padding:28px 16px; color:var(--outline); font-size:13px;';
        noMatch.innerText = 'Không tìm thấy bài hát phù hợp trong playlist này.';
        wrap.appendChild(noMatch);
        box.innerHTML = '';
        box.appendChild(wrap);
        updateUnifiedMultiSelectBarUI();
        return;
      }

      if (expandAll) playlistDetailRenderLimit = indexedItems.length;
      const visibleItems = kw ? indexedItems : indexedItems.slice(0, playlistDetailRenderLimit);

      const trackListEl = document.createElement('div');
      trackListEl.id = 'pa-pl-track-list';
      trackListEl.className = `pa-pl-track-list${isPlaylistMultiSelectMode ? ' pa-pl-multiselect-active' : ''}`;

      visibleItems.forEach(({ item, origIdx }) => {
        trackListEl.appendChild(buildPlaylistTrackRowEl(pl, item, origIdx, qState, isAppPlaying, kw, lookup));
      });

      wrap.appendChild(trackListEl);

      if (!kw && indexedItems.length > playlistDetailRenderLimit) {
        const moreBtn = document.createElement('button');
        moreBtn.id = 'pa-pl-load-more-btn';
        moreBtn.type = 'button';
        moreBtn.className = 'btn-tool';
        moreBtn.style.cssText = 'width:100%; min-height:44px; padding:10px; margin-top:10px;';
        moreBtn.innerText = `Hiển thị thêm (${indexedItems.length - playlistDetailRenderLimit} bài còn lại)`;
        moreBtn.onclick = () => {
          playlistDetailRenderLimit += 80;
          renderLibraryView();
        };
        wrap.appendChild(moreBtn);
      }

      box.innerHTML = '';
      box.appendChild(wrap);
      updateUnifiedMultiSelectBarUI();
      return;
    }

    let visiblePlaylists = ymsPlaylists.filter(pl => {
      if (!kw) return true;
      return (`${pl.name} ${pl.description || ''}`).toLowerCase().includes(kw);
    });

    visiblePlaylists = [...visiblePlaylists].sort((a, b) => {
      if (playlistListSortMode === 'alpha') {
        return (a.name || '').localeCompare(b.name || '', 'vi', { sensitivity: 'base' });
      }
      if (playlistListSortMode === 'last_played') {
        return (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0);
      }
      if (playlistListSortMode === 'created') {
        return (b.createdAt || 0) - (a.createdAt || 0);
      }
      if (playlistListSortMode === 'count') {
        return (b.items?.length || 0) - (a.items?.length || 0);
      }
      if (playlistListSortMode === 'duration') {
        return getPlaylistStats(b, lookup).totalSec - getPlaylistStats(a, lookup).totalSec;
      }
      return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    });

    const showPinnedFav = !kw || 'yêu thích yeu thich favorites'.includes(kw);
    const favSnap = getFavoritePlaylistSnapshot('');
    const totalTracksAcross = ymsPlaylists.reduce((acc, p) => acc + (p.items?.length || 0), 0);
    const hubMetaText = ymsPlaylists.length > 0
      ? `${ymsPlaylists.length} playlist · ${totalTracksAcross} bài hát`
      : `Yêu thích (${favSnap.totalCount} bài) · Chưa có playlist tự tạo`;

    const hubSig = [
      'pl_hub', playlistViewMode, playlistListSortMode, isPlaylistHubMultiSelectMode ? 1 : 0,
      kw, showPinnedFav ? 1 : 0,
      visiblePlaylists.map(p => `${p.id}:${p.name || ''}:${p.items ? p.items.length : 0}:${p.updatedAt || 0}:${p.customCover || ''}`).join('\u0001')
    ].join('|');

    if (box._plRenderSig === hubSig && box.querySelector('.pa-pl-shell')) {
      const hubMetaEl = box.querySelector('.pa-pl-hub-meta');
      if (hubMetaEl && hubMetaEl.textContent !== hubMetaText) hubMetaEl.textContent = hubMetaText;
      const hubBtns = box.querySelectorAll('.pa-pl-hub-actions .pa-pl-icon-btn');
      if (hubBtns[0]) hubBtns[0].classList.toggle('active', !!searchOpen);
      if (hubBtns[1]) hubBtns[1].classList.toggle('active', !!isPlaylistHubMultiSelectMode);

      const favCard = box.querySelector(`.pa-pl-card[data-pl-id="${FAVORITES_PLAYLIST_ID}"]`);
      if (favCard) {
        const isPlayingFav = (qState.playlistId === FAVORITES_PLAYLIST_ID);
        favCard.classList.toggle('is-playing-pl', isPlayingFav);
        const favName = favCard.querySelector('.pa-pl-name');
        if (favName) favName.style.color = isPlayingFav ? 'var(--primary)' : '';
        const favSub = favCard.querySelector('.pa-pl-sub-secondary');
        if (favSub) {
          const favSubText = playlistViewMode === 'grid'
            ? [`${favSnap.totalCount} bài`, favSnap.durLabel].filter(Boolean).join(' · ')
            : `${favSnap.totalCount} bài${favSnap.durLabel ? ' · ' + favSnap.durLabel : ''}`;
          if (favSub.textContent !== favSubText) favSub.textContent = favSubText;
        }
      }
      const plCards = box.querySelectorAll('.pa-pl-card[data-pl-id]');
      for (let c = 0; c < plCards.length; c++) {
        const card = plCards[c];
        const plId = card.dataset.plId;
        if (!plId || plId === FAVORITES_PLAYLIST_ID) continue;
        const isCurrentPl = (qState.playlistId === plId);
        const isSel = selectedPlaylistIds.has(plId);
        card.classList.toggle('is-playing-pl', isCurrentPl);
        card.classList.toggle('is-selected', isSel);
        const nm = card.querySelector('.pa-pl-name');
        if (nm) nm.style.color = isCurrentPl ? 'var(--primary)' : '';
        const chk = card.querySelector('.pa-pl-checkbox, .pa-pl-grid-check');
        if (chk) {
          chk.classList.toggle('checked', isSel);
          const nextTxt = isSel ? '✓' : '';
          if (chk.textContent !== nextTxt) chk.textContent = nextTxt;
        }
      }
      updateUnifiedMultiSelectBarUI();
      return;
    }
    box._plRenderSig = hubSig;

    updateUnifiedMultiSelectBarUI();
    const hubAnimCls = lastPlaylistNavDirection === 'back' ? 'pa-view-enter-left' : '';
    lastPlaylistNavDirection = 'none';

    const hubWrap = document.createElement('div');
    hubWrap.className = `pa-pl-shell${hubAnimCls ? ' ' + hubAnimCls : ''}`;

    const hubHead = document.createElement('div');
    hubHead.className = 'pa-pl-hub-head';
    hubHead.innerHTML = `
      <div class="pa-pl-hub-title-wrap">
        <h4 class="pa-pl-hub-title">Playlist</h4>
        <div class="pa-pl-hub-meta">${hubMetaText}</div>
      </div>
      <div class="pa-pl-hub-actions">
        ${ymsPlaylists.length > 0 ? `
          <button type="button" class="pa-pl-icon-btn ${searchOpen ? 'active' : ''}" onclick="toggleLibrarySearchBar()" title="Tìm Playlist" aria-label="Tìm Playlist">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          </button>
          <button type="button" class="pa-pl-icon-btn ${isPlaylistHubMultiSelectMode ? 'active' : ''}" onclick="openLibOptionsSheet('playlist_hub')" title="Sắp xếp & Tùy chọn" aria-label="Sắp xếp & Tùy chọn">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
          </button>
        ` : ''}
        <button type="button" class="pa-pl-create-btn" onclick="openPlaylistEditorModal(null)" title="Tạo Playlist mới">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          <span>Tạo</span>
        </button>
      </div>
    `;
    hubWrap.appendChild(hubHead);

    if (!showPinnedFav && !visiblePlaylists.length) {
      const noRes = document.createElement('div');
      noRes.style.cssText = 'text-align:center; padding:28px 16px; color:var(--outline); font-size:13px;';
      noRes.innerText = 'Không tìm thấy playlist phù hợp.';
      hubWrap.appendChild(noRes);
      box.innerHTML = '';
      box.appendChild(hubWrap);
      return;
    }

    const listContainer = document.createElement('div');
    listContainer.className = `${playlistViewMode === 'grid' ? 'pa-pl-grid' : 'pa-pl-list'}${isPlaylistHubMultiSelectMode ? ' pa-hub-multiselect-active pa-pl-multiselect-active' : ''}`;

    if (showPinnedFav) {
      const favCard = document.createElement('div');
      const isPlayingFav = (qState.playlistId === FAVORITES_PLAYLIST_ID);
      favCard.className = `pa-pl-card is-pinned-fav${isPlayingFav ? ' is-playing-pl' : ''}`;
      favCard.dataset.plId = FAVORITES_PLAYLIST_ID;
      favCard.setAttribute('data-firstchar', 'Y');
      const favMetaParts = [`${favSnap.totalCount} bài`];
      if (favSnap.durLabel) favMetaParts.push(favSnap.durLabel);
      if (playlistViewMode !== 'grid') favMetaParts.push('Ghim');

      if (playlistViewMode === 'grid') {
        favCard.innerHTML = `
          <div class="pa-pl-mosaic is-fav-tile">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
          </div>
          <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:2px;">
            <div class="pa-pl-info">
              <div class="pa-pl-name" style="${isPlayingFav ? 'color:var(--primary);' : ''}">Yêu thích</div>
              <div class="pa-pl-sub-secondary">${escapeHtml(favMetaParts.join(' · '))}</div>
            </div>
            <button type="button" class="pa-pl-quick-play" style="width:30px; height:30px; flex-shrink:0;" onclick="event.stopPropagation(); playFavoritesPlaylist(false);" title="Phát Yêu thích" aria-label="Phát Yêu thích">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" style="margin-left:1px;"><path d="M8 5v14l11-7z"/></svg>
            </button>
          </div>
        `;
      } else {
        favCard.innerHTML = `
          <div class="pa-pl-mosaic is-fav-tile">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
          </div>
          <div class="pa-pl-info">
            <div class="pa-pl-name" style="${isPlayingFav ? 'color:var(--primary);' : ''}">Yêu thích <span class="pa-fav-pin-badge">Ghim</span></div>
            <div class="pa-pl-sub-secondary">${escapeHtml(`${favSnap.totalCount} bài${favSnap.durLabel ? ' · ' + favSnap.durLabel : ''}`)}</div>
          </div>
          <button type="button" class="pa-pl-quick-play" onclick="event.stopPropagation(); playFavoritesPlaylist(false);" title="Phát Yêu thích" aria-label="Phát Yêu thích">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;"><path d="M8 5v14l11-7z"/></svg>
          </button>
        `;
      }
      listContainer.appendChild(favCard);
    }

    visiblePlaylists.forEach((pl, idx) => {
      const stats = getPlaylistStats(pl, lookup);
      const isCurrentPl = (qState.playlistId === pl.id);
      const isSelected = selectedPlaylistIds.has(pl.id);
      const firstChar = (typeof getFirstAlphaChar === 'function') ? getFirstAlphaChar(pl.name) : '#';
      const metaParts = [`${stats.count} bài`];
      if (stats.durLabel) metaParts.push(stats.durLabel);
      if (pl.items?.length && stats.sourceLabel && playlistViewMode !== 'grid') metaParts.push(stats.sourceLabel);

      const card = document.createElement('div');
      card.className = `pa-pl-card${isCurrentPl ? ' is-playing-pl' : ''}${isSelected ? ' is-selected' : ''}`;
      card.dataset.plId = pl.id;
      card.setAttribute('data-firstchar', firstChar);
      card.style.setProperty('--stagger-i', idx);

      if (playlistViewMode === 'grid') {
        const overlayHtml = `<span class="pa-pl-grid-check ${isSelected ? 'checked' : ''}">${isSelected ? '✓' : ''}</span>`;
        card.innerHTML = `
          ${buildPlaylistMosaicHtml(pl, '', overlayHtml, lookup)}
          <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:2px;">
            <div class="pa-pl-info">
              <div class="pa-pl-name" style="${isCurrentPl ? 'color:var(--primary);' : ''}">${escapeHtml(pl.name)}</div>
              <div class="pa-pl-sub-secondary">${escapeHtml(metaParts.join(' · '))}</div>
            </div>
            <button type="button" class="pa-pl-more-btn" style="width:32px; height:36px; font-size:16px;" onclick="openPlaylistContextSheet('${escapeHtml(pl.id)}', event)" title="Tùy chọn" aria-label="Tùy chọn">⋮</button>
          </div>
        `;
      } else {
        card.innerHTML = `
          <span class="pa-pl-checkbox ${isSelected ? 'checked' : ''}">${isSelected ? '✓' : ''}</span>
          ${buildPlaylistMosaicHtml(pl, '', '', lookup)}
          <div class="pa-pl-info">
            <div class="pa-pl-name" style="${isCurrentPl ? 'color:var(--primary);' : ''}">${escapeHtml(pl.name)}</div>
            <div class="pa-pl-sub-secondary">${escapeHtml(metaParts.join(' · '))}</div>
          </div>
          <button type="button" class="pa-pl-more-btn" onclick="openPlaylistContextSheet('${escapeHtml(pl.id)}', event)" title="Tùy chọn" aria-label="Tùy chọn">⋮</button>
        `;
      }

      listContainer.appendChild(card);
      observePlaylistMosaicHydration(card, pl, lookup);
    });

    let hubLpTimer = null;
    let hubLpTriggered = false;
    const clearHubLp = () => { if (hubLpTimer) { clearTimeout(hubLpTimer); hubLpTimer = null; } };
    listContainer.addEventListener('pointerdown', (ev) => {
      if (ev.target && ev.target.closest('button')) return;
      const card = ev.target && ev.target.closest ? ev.target.closest('.pa-pl-card[data-pl-id]') : null;
      if (!card || card.dataset.plId === FAVORITES_PLAYLIST_ID) return;
      clearHubLp();
      hubLpTriggered = false;
      const plId = card.dataset.plId;
      hubLpTimer = setTimeout(() => {
        hubLpTriggered = true;
        if (!isPlaylistHubMultiSelectMode) enterPlaylistHubMultiSelectMode(plId);
        else togglePlaylistHubSelection(plId);
      }, 430);
    }, { passive: true });
    listContainer.addEventListener('pointerup', clearHubLp, { passive: true });
    listContainer.addEventListener('pointercancel', clearHubLp, { passive: true });
    listContainer.addEventListener('pointermove', clearHubLp, { passive: true });
    listContainer.addEventListener('click', (ev) => {
      if (hubLpTriggered) { hubLpTriggered = false; return; }
      if (ev.target && ev.target.closest('button')) return;
      const card = ev.target && ev.target.closest ? ev.target.closest('.pa-pl-card[data-pl-id]') : null;
      if (!card) return;
      const plId = card.dataset.plId;
      if (plId === FAVORITES_PLAYLIST_ID) {
        if (isPlaylistHubMultiSelectMode) exitPlaylistHubMultiSelectMode(true);
        openPlaylistDetailView(FAVORITES_PLAYLIST_ID);
        return;
      }
      if (isPlaylistHubMultiSelectMode) {
        togglePlaylistHubSelection(plId);
        return;
      }
      openPlaylistDetailView(plId);
    });

    hubWrap.appendChild(listContainer);

    if (!ymsPlaylists.length) {
      const emptyHero = document.createElement('div');
      emptyHero.className = 'pa-pl-empty-state';
      emptyHero.style.marginTop = '12px';
      emptyHero.innerHTML = `
        <div class="pa-pl-empty-title">Chưa có playlist tự tạo</div>
        <div class="pa-pl-empty-desc">Tạo playlist riêng để lưu trữ và phát nhanh nhạc Local hoặc YouTube Music.</div>
        <button type="button" class="pa-pl-create-btn" style="margin-top:4px;" onclick="openPlaylistEditorModal(null)">+ Tạo playlist đầu tiên</button>
      `;
      hubWrap.appendChild(emptyHero);
    }

    box.innerHTML = '';
    box.appendChild(hubWrap);
    return;
  }

  if (!allSongs.length && currentLibCategory !== 'playlists') {
    const toolbarSlot = document.getElementById('pa-lib-toolbar-slot');
    if (toolbarSlot) {
      toolbarSlot._lastToolbarHtml = '';
      toolbarSlot.innerHTML = '';
    }
    const box = document.getElementById('song-list');
    if (box) {
      box._plRenderSig = '';
      if (box._libRenderSig !== 'empty' || !box.firstElementChild) {
        box._libRenderSig = 'empty';
        box.innerHTML = `<div style="text-align:center;color:var(--outline);padding:42px 20px;font-size:13px;">Chưa có bài hát trong thư viện — chạm <b>+ Nguồn nhạc</b> để chọn bài hoặc quét thư mục.</div>`;
      }
    }
    if (typeof updateAlphaIndexVisibility === 'function') updateAlphaIndexVisibility();
    return;
  }

  const res = _origRenderLibraryView ? _origRenderLibraryView(expandAll) : undefined;
  updateUnifiedMultiSelectBarUI();
  return res;
};

function initPlaylistManager() {
  loadYmsPlaylists();
  ensurePlaylistLazyScrollListener();
}

window.loadYmsPlaylists = loadYmsPlaylists;
window.saveYmsPlaylists = saveYmsPlaylists;
window.buildUnifiedTrackDescriptorFromLocal = buildUnifiedTrackDescriptorFromLocal;
window.buildUnifiedTrackDescriptorFromYouTube = buildUnifiedTrackDescriptorFromYouTube;
window.updateUnifiedMultiSelectBarUI = updateUnifiedMultiSelectBarUI;
window.updateMultiSelectBarUI = updateMultiSelectBarUI;
window.initPlaylistManager = initPlaylistManager;
