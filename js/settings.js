/* ==========================================================================
   YMS Settings Controller & Preference Handlers
   - 5-Group Settings Hub (Appearance, Lyrics, YouTube Music, Library, System)
   - Live Normalized Search, Bottom Sheet Pickers & Confirm Dialogs
   - Theme Mode, Sleep Timer, Clear All Data & WebView Diagnostics
   ========================================================================== */
'use strict';

function setSleepTimer(val) {
  if (typeof sleepTimerId !== 'undefined' && sleepTimerId) clearTimeout(sleepTimerId);
  window.sleepTimerType = val;
  if (typeof setSegmentedActive === 'function') setSegmentedActive('seg-sleep-timer', val);
  if (val !== 'off' && val !== 'eot') {
    window.sleepTimerId = setTimeout(() => {
      if (typeof audio !== 'undefined' && audio) audio.pause();
      if (typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
      if (typeof syncPlaybackUI === 'function') syncPlaybackUI(false);
      if (typeof showToast === 'function') showToast('Đã tắt nhạc theo hẹn giờ');
    }, parseInt(val, 10) * 60000);
    if (typeof showToast === 'function') showToast(`Hẹn giờ tắt sau ${val} phút`);
  } else if (val === 'eot') {
    if (typeof showToast === 'function') showToast('Sẽ tắt nhạc sau khi hết bài');
  } else {
    if (typeof showToast === 'function') showToast('Đã tắt hẹn giờ');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
    YMSSettings.refreshAll();
  }
  if (typeof vibrate === 'function') vibrate();
}

function setThemeMode(mode) {
  document.body.classList.remove('theme-amoled', 'theme-light');
  if (typeof setSegmentedActive === 'function') setSegmentedActive('seg-theme-mode', mode);
  if (mode === 'amoled') document.body.classList.add('theme-amoled');
  else if (mode === 'light') document.body.classList.add('theme-light');
  safeSetStorage('yms_theme_mode', mode);
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
    YMSSettings.refreshAll();
  }
  if (typeof vibrate === 'function') vibrate();
}

function toggleDynamicArt(enabled) {
  window.isDynamicArtEnabled = enabled;
  safeSetStorage('yms_dynamic_art', enabled);
  if (enabled && typeof curIndex === 'number' && curIndex !== -1 && typeof applyDynamicTheme === 'function') {
    applyDynamicTheme(artImg);
  } else {
    setThemeMode(safeGetStorage('yms_theme_mode', 'dark'));
  }
}

function executeClearAllData() {
  if (window.indexedDB) {
    try { indexedDB.deleteDatabase(typeof DB_NAME !== 'undefined' ? DB_NAME : 'YMS_Music_DB'); } catch (e) {}
    try { indexedDB.deleteDatabase('YMS_Hybrid_Persist_DB'); } catch (e) {}
  }
  try { localStorage.clear(); } catch (e) {}
  location.reload();
}

function clearAllData() {
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.openConfirmDialog === 'function') {
    YMSSettings.openConfirmDialog({
      title: 'Đặt lại thư viện & dữ liệu',
      message: 'Thao tác này sẽ xóa toàn bộ danh sách bài hát đã lập chỉ mục, playlist và đưa cài đặt về mặc định. Bạn có muốn tiếp tục?',
      confirmLabel: 'Đặt lại',
      destructive: true,
      onConfirm: executeClearAllData
    });
  } else {
    executeClearAllData();
  }
}

function initWebViewSettingsDiagnostics() {
  const bridge = typeof getAndroidBridge === 'function' ? getAndroidBridge() : null;
  const badge = document.getElementById('wv-bridge-badge');
  const info = document.getElementById('wv-runtime-info');
  const isWebView = /; wv\)|Android.*Version\/[0-9.]+/i.test(navigator.userAgent || '') || !!bridge;

  if (badge) {
    if (bridge) {
      badge.innerText = '● Android Bridge Đã Kết Nối';
      badge.classList.add('connected');
    } else if (isWebView) {
      badge.innerText = '● Android WebView';
    } else {
      badge.innerText = '● WebView / PWA Mode';
    }
  }
  if (info) {
    const originLabel = window.location.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'file:// (Local Asset)';
    info.innerText = bridge
      ? `Đã kết nối Native Bridge (${originLabel}). Hỗ trợ quét MediaStore/SAF trực tiếp, khóa màn hình & nút Back.`
      : `Đang chạy ở chế độ tự chủ (${originLabel}). Tích hợp sẵn MediaSession khóa màn hình, EQ 10-band & sao lưu JSON.`;
  }

  const msToggle = document.getElementById('toggle-wv-mediasession');
  const hsToggle = document.getElementById('toggle-wv-headset');
  const wlToggle = document.getElementById('toggle-wv-wakelock');
  if (msToggle && typeof wvMediaSessionEnabled !== 'undefined') msToggle.checked = wvMediaSessionEnabled;
  if (hsToggle && typeof wvHeadsetPauseEnabled !== 'undefined') hsToggle.checked = wvHeadsetPauseEnabled;
  if (wlToggle && typeof wvWakeLockEnabled !== 'undefined') wlToggle.checked = wvWakeLockEnabled;
}

function requestNativeStoragePermissionFromSettings() {
  const bridge = typeof getAndroidBridge === 'function' ? getAndroidBridge() : null;
  if (bridge) {
    if (typeof bridge.requestStoragePermission === 'function') {
      bridge.requestStoragePermission();
      return;
    }
    if (typeof bridge.pickMusicFolder === 'function') {
      bridge.pickMusicFolder();
      return;
    }
  }
  if (typeof triggerAddMoreMusic === 'function') triggerAddMoreMusic();
}

function openWebViewBridgeSpecModal() {
  if (typeof pushOverlayState === 'function') pushOverlayState('modal');
  document.getElementById('sheet-backdrop')?.classList.add('active');
  document.getElementById('webview-bridge-modal')?.classList.add('active');
  if (typeof vibrate === 'function') vibrate();
}

async function copyWebViewBridgeSpec() {
  const codeEl = document.getElementById('wv-bridge-spec-code');
  const txt = codeEl ? codeEl.innerText : '';
  try {
    await navigator.clipboard.writeText(txt);
    if (typeof showToast === 'function') showToast('Đã sao chép giao diện WebView Bridge');
  } catch (e) {
    if (typeof showToast === 'function') showToast('Hãy chọn và sao chép đoạn mã trong khung');
  }
}

/* ==========================================================================
   MODULE: YMS SETTINGS CONTROLLER (5-GROUP HUB, SEARCH, SHEET PICKER, DIALOG)
   ========================================================================== */
var YMSSettings = (() => {
  let activeGroup = null;
  let currentQuery = '';

  const GROUPS = {
    appearance: { vi: 'Giao diện', en: 'Appearance' },
    lyrics: { vi: 'Lyrics', en: 'Lyrics' },
    youtube: { vi: 'YouTube Music', en: 'YouTube Music' },
    library: { vi: 'Thư viện', en: 'Library' },
    system: { vi: 'Hệ thống', en: 'System' }
  };

  const SETTINGS_INDEX = [
    { id: 'theme', group: 'appearance', rowId: 'set-row-theme', vi: 'Chủ đề màu (Tối / AMOLED / Sáng)', en: 'Theme Mode (Dark / AMOLED / Light)', sub: 'Giao diện', keywords: 'theme dark amoled light mau sac chu de toi sang' },
    { id: 'dynamic-art', group: 'appearance', rowId: 'set-row-dynamic-art', vi: 'Đổi màu nền theo ảnh bìa', en: 'Dynamic cover backdrop', toggleId: 'toggle-dynamic-art', keywords: 'dynamic art anh bia mau nen phoi mau' },
    { id: 'layout', group: 'appearance', rowId: 'set-row-layout', vi: 'Kiểu trình phát (Poweramp / Đĩa than)', en: 'Player Layout', sub: 'Trình phát', keywords: 'layout trinh phat poweramp vinyl dia than' },
    { id: 'cover-size', group: 'appearance', rowId: 'set-row-cover-size', vi: 'Kích thước ảnh cover (Poweramp / Đĩa tròn)', en: 'Cover Art Size (Poweramp / Vinyl)', sub: 'Trình phát', keywords: 'cover size kich thuoc anh bia to nho poweramp vinyl' },
    { id: 'blur', group: 'appearance', rowId: 'set-row-blur', vi: 'Cường độ Blur nền', en: 'Backdrop Blur Intensity', sub: 'Hiệu ứng', keywords: 'blur mo nen cuong do hieu ung' },
    { id: 'viz', group: 'appearance', rowId: 'set-row-viz', vi: 'Hiệu ứng sóng âm', en: 'Visualizer Style', sub: 'Hiệu ứng', keywords: 'visualizer song am liquid bars waveform' },
    { id: 'eq-enable', group: 'appearance', rowId: 'set-row-eq-toggle', vi: 'Bật Equalizer 10 dải', en: 'Enable 10-Band Equalizer', toggleId: 'toggle-eq-enabled', keywords: 'eq equalizer am thanh bass treble 10 band' },
    { id: 'eq-preset', group: 'appearance', rowId: 'set-row-eq-preset-picker', vi: 'Preset & Tùy chỉnh Equalizer', en: 'Equalizer Presets & Faders', sub: 'Âm thanh', keywords: 'eq preset flat bass pop rock vocal equalizer 10 dai' },

    { id: 'lyric-anim', group: 'lyrics', rowId: 'set-row-lyric-anim', vi: 'Chế độ Spotify Lyric', en: 'Spotify Lyric Mode', toggleId: 'toggle-lyric-anim', keywords: 'spotify lyric animation cuon muot loi nhac' },
    { id: 'auto-trans', group: 'lyrics', rowId: 'set-row-auto-trans', vi: 'Dịch lời sang tiếng Việt', en: 'Translate lyrics to Vietnamese', toggleId: 'toggle-auto-trans', keywords: 'dich loi tieng viet translate lyrics' },
    { id: 'lrc-fontsize', group: 'lyrics', rowId: 'set-row-lrc-fontsize', vi: 'Cỡ chữ lời bài hát', en: 'Lyrics Font Size', sub: 'Hiển thị lời', keywords: 'co chu font size lyrics' },
    { id: 'fpip-enabled', group: 'lyrics', rowId: 'set-row-fpip-enabled', vi: 'Floating Mode (Cửa sổ nổi)', en: 'Floating Mode Bubble', toggleId: 'toggle-fpip-enabled', keywords: 'floating bubble cua so noi bong bong overlay' },
    { id: 'fpip-lyrics', group: 'lyrics', rowId: 'set-row-fpip-lyrics', vi: 'Hiển thị lời trên bong bóng', en: 'Show Floating Lyrics', toggleId: 'toggle-fpip-lyrics', keywords: 'floating lyrics bong bong noi' },
    { id: 'fpip-anim', group: 'lyrics', rowId: 'set-row-fpip-lyric-anim', vi: 'Animation lời nổi', en: 'Floating Lyrics Animation', toggleId: 'toggle-fpip-lyric-anim', keywords: 'floating lyric animation chuyen dong' },
    { id: 'fpip-style', group: 'lyrics', rowId: 'set-row-fpip-anim-style', vi: 'Kiểu animation & trạng thái mặc định', en: 'Floating Animation & Default State', sub: 'Floating', keywords: 'fade slide highlight bubble expanded' },
    { id: 'fpip-autosnap', group: 'lyrics', rowId: 'set-row-fpip-autosnap', vi: 'Tự bám cạnh màn hình (Auto Snap)', en: 'Auto Snap Floating Bubble', toggleId: 'toggle-fpip-autosnap', keywords: 'auto snap bam canh bong bong' },
    { id: 'fpip-restore', group: 'lyrics', rowId: 'set-row-fpip-restore', vi: 'Khôi phục trạng thái phát khi quay lại', en: 'Restore Playback State', toggleId: 'toggle-fpip-restore', keywords: 'restore playback state khoi phuc' },

    { id: 'yt-account', group: 'youtube', rowId: 'set-row-yt-account', vi: 'Tài khoản Google / YouTube Music', en: 'Google Account / YouTube Music', sub: 'Tài khoản', keywords: 'google oauth account dang nhap dang xuat tai khoan youtube' },
    { id: 'yt-quota', group: 'youtube', rowId: 'set-row-yt-quota', vi: 'Trạng thái YouTube API & Đồng bộ', en: 'YouTube API Status & Sync', sub: 'Phát nhạc', keywords: 'youtube api quota dong bo sync playlist' },
    { id: 'yt-cache', group: 'youtube', rowId: 'set-row-yt-clear-cache', vi: 'Xóa bộ nhớ đệm YouTube', en: 'Clear YouTube Cache', sub: 'Bộ nhớ đệm', keywords: 'cache bo nho dem xoa youtube metadata tim kiem' },
    { id: 'yt-history', group: 'youtube', rowId: 'set-row-yt-clear-history', vi: 'Xóa lịch sử tìm kiếm YouTube', en: 'Clear YouTube Search History', sub: 'Bộ nhớ đệm', keywords: 'lich su tim kiem history youtube clear' },

    { id: 'lib-rescan', group: 'library', rowId: 'set-row-lib-rescan', vi: 'Quét cập nhật thư viện nhạc', en: 'Rescan Music Library', sub: 'Quét nhạc', keywords: 'quet nhac rescan thu vien cap nhat' },
    { id: 'lib-mediastore', group: 'library', rowId: 'set-row-lib-mediastore', vi: 'Quét MediaStore thiết bị', en: 'Scan Android MediaStore', sub: 'Quét nhạc', keywords: 'mediastore bo nho android quet nhac' },
    { id: 'lib-folder', group: 'library', rowId: 'set-row-lib-folder', vi: 'Chọn thư mục nhạc (SAF)', en: 'Choose Music Folder', sub: 'Quản lý thư mục', keywords: 'thu muc folder saf chon nhac' },
    { id: 'lib-files', group: 'library', rowId: 'set-row-lib-files', vi: 'Thêm tệp nhạc lẻ', en: 'Add Audio Files', sub: 'Quản lý thư mục', keywords: 'tep nhac file mp3 flac wav m4a' },
    { id: 'lib-prune', group: 'library', rowId: 'set-row-lib-prune', vi: 'Dọn bài hát mất đường dẫn', en: 'Prune Missing Tracks', sub: 'Metadata', keywords: 'don dep missing track metadata mat duong dan' },
    { id: 'lib-reset', group: 'library', rowId: 'set-row-lib-reset', vi: 'Đặt lại thư viện nhạc', en: 'Reset Music Library', sub: 'Metadata', keywords: 'dat lai reset thu vien xoa du lieu' },

    { id: 'language', group: 'system', rowId: 'set-row-language', vi: 'Ngôn ngữ (Tiếng Việt / English)', en: 'Language', sub: 'Chung', keywords: 'ngon ngu language tieng viet english' },
    { id: 'sleep-timer', group: 'system', rowId: 'set-row-sleep-timer', vi: 'Hẹn giờ tắt nhạc', en: 'Sleep Timer', sub: 'Chung', keywords: 'hen gio sleep timer tat nhac' },
    { id: 'perf-mode', group: 'system', rowId: 'set-row-perf-mode', vi: 'Hiệu năng thích ứng (Thấp / TB / Cao)', en: 'Adaptive Performance Mode', sub: 'Chung', keywords: 'hieu nang performance fps pin ram low medium high antutu giat lag' },
    { id: 'wv-mediasession', group: 'system', rowId: 'set-row-wv-mediasession', vi: 'Điều khiển màn hình khóa & Thông báo', en: 'Lock Screen & Media Notification', toggleId: 'toggle-wv-mediasession', keywords: 'mediasession thong bao notification man hinh khoa' },
    { id: 'wv-headset', group: 'system', rowId: 'set-row-wv-headset', vi: 'Tạm dừng khi rút tai nghe', en: 'Pause on Headset Disconnect', toggleId: 'toggle-wv-headset', keywords: 'tai nghe bluetooth tam dung pause disconnect' },
    { id: 'wv-wakelock', group: 'system', rowId: 'set-row-wv-wakelock', vi: 'Giữ sáng màn hình khi phát', en: 'Keep Screen On While Playing', toggleId: 'toggle-wv-wakelock', keywords: 'wake lock giu sang man hinh' },
    { id: 'sys-pip', group: 'system', rowId: 'set-row-syspip', vi: 'Android System PiP', en: 'Android System PiP', toggleId: 'toggle-fpip-system-pip', keywords: 'pip picture in picture thu nho android' },
    { id: 'sys-perms', group: 'system', rowId: 'fpip-permission-setup', vi: 'Quyền ứng dụng, Overlay & Pin (ColorOS)', en: 'App Permissions, Overlay & Battery', sub: 'Quyền', keywords: 'quyen permission overlay pin battery background coloros oneplus app info' },
    { id: 'backup', group: 'system', rowId: 'set-row-backup', vi: 'Sao lưu & Khôi phục dữ liệu JSON', en: 'Backup & Restore JSON', sub: 'Dữ liệu', keywords: 'sao luu backup restore json xuat nhap du lieu' },
    { id: 'clear-all', group: 'system', rowId: 'set-row-clear-all', vi: 'Xóa dữ liệu & Đặt lại ứng dụng', en: 'Clear All Data & Reset', sub: 'Dữ liệu', keywords: 'xoa du lieu dat lai clear reset' },
    { id: 'wv-bridge', group: 'system', rowId: 'set-row-wv-bridge', vi: 'Trạng thái WebView Bridge & Phiên bản', en: 'WebView Bridge & App Version', sub: 'Hệ thống', keywords: 'webview bridge phien ban version api' }
  ];

  function foldText(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .trim();
  }

  function getLang() {
    return (typeof currentLang === 'string' && currentLang === 'en') ? 'en' : 'vi';
  }

  function getGroupTitle(groupId) {
    const g = GROUPS[groupId];
    if (!g) return '';
    return getLang() === 'en' ? g.en : g.vi;
  }

  function focusSettingRow(rowId) {
    if (!rowId) return;
    setTimeout(() => {
      const row = document.getElementById(rowId);
      if (!row) return;
      try { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
      row.classList.add('set-row-flash');
      setTimeout(() => row.classList.remove('set-row-flash'), 1100);
    }, 70);
  }

  function openGroup(groupId, opts = {}) {
    if (!GROUPS[groupId]) return;
    activeGroup = groupId;
    const home = document.getElementById('settings-home-view');
    const detail = document.getElementById('settings-detail-view');
    const titleEl = document.getElementById('settings-detail-title');
    if (titleEl) titleEl.innerText = getGroupTitle(groupId);
    if (home) home.classList.add('hidden');
    if (detail) detail.classList.add('active');

    document.querySelectorAll('.settings-panel').forEach(p => {
      p.classList.toggle('active', p.getAttribute('data-settings-panel') === groupId);
    });

    const tabEl = document.getElementById('tab-settings');
    if (tabEl && !opts.focusRowId) tabEl.scrollTop = 0;

    if (groupId === 'system' && typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.syncSettingsUI === 'function') {
      window.YMSFloatingPiP.syncSettingsUI({ skipNativeAsync: true });
    }
    refreshAll();
    if (opts.focusRowId) focusSettingRow(opts.focusRowId);
  }

  function closeGroup() {
    if (!activeGroup) return false;
    activeGroup = null;
    const home = document.getElementById('settings-home-view');
    const detail = document.getElementById('settings-detail-view');
    if (detail) detail.classList.remove('active');
    if (home) {
      home.classList.remove('hidden');
      home.classList.add('entering');
      setTimeout(() => home.classList.remove('entering'), 220);
    }
    const tabEl = document.getElementById('tab-settings');
    if (tabEl) tabEl.scrollTop = 0;
    refreshAll();
    return true;
  }

  function onSearchInput(val) {
    currentQuery = String(val || '');
    const clearBtn = document.getElementById('settings-search-clear');
    if (clearBtn) clearBtn.classList.toggle('visible', currentQuery.trim().length > 0);
    renderSearchResults();
  }

  function clearSearch() {
    currentQuery = '';
    const inp = document.getElementById('settings-search-input');
    if (inp) inp.value = '';
    const clearBtn = document.getElementById('settings-search-clear');
    if (clearBtn) clearBtn.classList.remove('visible');
    renderSearchResults();
  }

  function toggleFromSearch(toggleId, checked) {
    const real = document.getElementById(toggleId);
    if (!real) return;
    real.checked = !!checked;
    if (typeof real.onchange === 'function') {
      real.onchange.call(real, { target: real });
    } else {
      real.dispatchEvent(new Event('change', { bubbles: true }));
    }
    setTimeout(() => {
      real.checked = !!document.getElementById(toggleId)?.checked;
      const mirror = document.querySelector(`[data-search-toggle="${toggleId}"]`);
      if (mirror) mirror.checked = real.checked;
      refreshAll();
    }, 40);
  }

  function renderSearchResults() {
    const resultsEl = document.getElementById('settings-search-results');
    const groupsEl = document.getElementById('settings-groups-list');
    if (!resultsEl || !groupsEl) return;

    const qFold = foldText(currentQuery);
    if (!qFold) {
      resultsEl.classList.remove('active');
      resultsEl.innerHTML = '';
      groupsEl.style.display = '';
      return;
    }

    groupsEl.style.display = 'none';
    resultsEl.classList.add('active');
    const lang = getLang();
    const tokens = qFold.split(/\s+/).filter(Boolean);

    const matches = SETTINGS_INDEX.filter(item => {
      const hay = foldText(`${item.vi} ${item.en} ${getGroupTitle(item.group)} ${item.keywords}`);
      return tokens.every(tok => hay.includes(tok));
    });

    if (!matches.length) {
      resultsEl.innerHTML = `<div class="settings-empty-search">${lang === 'en' ? 'No matching settings found.' : 'Không tìm thấy cài đặt phù hợp.'}</div>`;
      return;
    }

    resultsEl.innerHTML = `<div class="settings-section-surface">${matches.map(item => {
      const title = lang === 'en' ? item.en : item.vi;
      const grp = escapeHtml(getGroupTitle(item.group));
      if (item.toggleId) {
        const realEl = document.getElementById(item.toggleId);
        const checkedAttr = realEl && realEl.checked ? 'checked' : '';
        return `
          <div class="set-row inline">
            <div class="set-row-text" style="cursor:pointer;" onclick="YMSSettings.openGroup('${item.group}', { focusRowId: '${item.rowId}' })">
              <div class="settings-search-kicker">${grp}</div>
              <div class="setting-label">${escapeHtml(title)}</div>
            </div>
            <label class="switch"><input type="checkbox" data-search-toggle="${item.toggleId}" ${checkedAttr} onchange="YMSSettings.toggleFromSearch('${item.toggleId}', this.checked)"><span class="slider"></span></label>
          </div>
        `;
      }
      return `
        <button type="button" class="set-row tap" onclick="YMSSettings.openGroup('${item.group}', { focusRowId: '${item.rowId}' })">
          <div class="set-row-text">
            <div class="settings-search-kicker">${grp}</div>
            <div class="setting-label">${escapeHtml(title)}</div>
          </div>
          <span class="settings-chevron" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg></span>
        </button>
      `;
    }).join('')}</div>`;
  }

  function openOptionSheet({ title, subtitle = '', options = [], currentVal, onSelect }) {
    const sheet = document.getElementById('yms-settings-sheet');
    const backdrop = document.getElementById('sheet-backdrop');
    const titleEl = document.getElementById('yms-settings-sheet-title');
    const subEl = document.getElementById('yms-settings-sheet-sub');
    const bodyEl = document.getElementById('yms-settings-sheet-body');
    if (!sheet || !backdrop || !bodyEl) return;

    if (titleEl) titleEl.innerText = title || '';
    if (subEl) {
      subEl.innerText = subtitle || '';
      subEl.style.display = subtitle ? 'block' : 'none';
    }
    bodyEl.innerHTML = '';

    options.forEach(opt => {
      const isSelected = String(opt.val) === String(currentVal);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sheet-item';
      btn.style.cssText = 'width:100%; border:none; background:transparent; justify-content:space-between; min-height:48px; text-align:left;';
      if (isSelected) btn.style.color = 'var(--primary)';
      btn.innerHTML = `<span>${escapeHtml(opt.label)}</span><span style="font-weight:800; color:var(--primary);">${isSelected ? '✓' : ''}</span>`;
      btn.onclick = () => {
        if (typeof closeAllOverlays === 'function') closeAllOverlays();
        if (typeof onSelect === 'function') onSelect(opt.val);
        refreshAll();
      };
      bodyEl.appendChild(btn);
    });

    if (typeof pushOverlayState === 'function') pushOverlayState('modal');
    backdrop.classList.add('active');
    sheet.classList.add('active');
    if (typeof vibrate === 'function') vibrate();
  }

  function openEqPresetSheet() {
    const curPreset = (typeof savedEqPreset === 'string' && savedEqPreset)
      ? savedEqPreset
      : (typeof detectMatchingEqPreset === 'function' ? detectMatchingEqPreset(savedEqGains) : 'flat');
    openOptionSheet({
      title: 'Preset Equalizer',
      subtitle: curPreset === 'custom' ? 'Đang dùng cấu hình thủ công' : '',
      currentVal: curPreset,
      options: [
        { val: 'flat', label: 'Flat (0 dB mặc định)' },
        { val: 'bass', label: 'Bass Boost' },
        { val: 'pop', label: 'Pop' },
        { val: 'rock', label: 'Rock' },
        { val: 'vocal', label: 'Vocal' }
      ],
      onSelect: (val) => {
        if (typeof applyEqPreset === 'function') applyEqPreset(val);
      }
    });
  }

  function openSleepTimerSheet() {
    const cur = typeof sleepTimerType === 'string' ? sleepTimerType : 'off';
    openOptionSheet({
      title: getLang() === 'en' ? 'Sleep Timer' : 'Hẹn giờ tắt nhạc',
      currentVal: cur,
      options: [
        { val: 'off', label: getLang() === 'en' ? 'Off' : 'Tắt hẹn giờ' },
        { val: '15', label: getLang() === 'en' ? '15 minutes' : '15 phút' },
        { val: '30', label: getLang() === 'en' ? '30 minutes' : '30 phút' },
        { val: '60', label: getLang() === 'en' ? '60 minutes' : '60 phút' },
        { val: 'eot', label: getLang() === 'en' ? 'End of track' : 'Sau khi hết bài hiện tại' }
      ],
      onSelect: (val) => {
        if (typeof setSleepTimer === 'function') setSleepTimer(val);
      }
    });
  }

  function openFontSizeSheet() {
    const cur = typeof currentFontSize === 'number' ? currentFontSize : 20;
    const sizes = [14, 16, 18, 20, 22, 24, 26, 28, 30, 32];
    openOptionSheet({
      title: getLang() === 'en' ? 'Lyrics Font Size' : 'Cỡ chữ lời bài hát',
      currentVal: String(cur),
      options: sizes.map(px => ({ val: String(px), label: `${px}px${px === 20 ? ' (Mặc định)' : ''}` })),
      onSelect: (val) => {
        const target = parseInt(val, 10);
        if (!isNaN(target) && typeof changeFontSize === 'function' && typeof currentFontSize === 'number') {
          changeFontSize(target - currentFontSize);
        }
      }
    });
  }

  function openPerformanceModeSheet() {
    const perf = window.YMSPerf;
    const cur = perf ? perf.getMode() : 'auto';
    const detected = perf ? perf.getDetectedTier().toUpperCase() : 'HIGH';
    const hwInfo = perf && typeof perf.getHardwareSummary === 'function' ? perf.getHardwareSummary() : '';
    const lang = getLang();
    openOptionSheet({
      title: lang === 'en' ? 'Adaptive Performance' : 'Hiệu năng thích ứng',
      subtitle: hwInfo ? `${lang === 'en' ? 'Device' : 'Thiết bị'}: ${hwInfo} (${detected})` : '',
      currentVal: cur,
      options: [
        { val: 'auto', label: lang === 'en' ? `Auto (Detected: ${detected})` : `Tự động (Nhận diện: ${detected})` },
        { val: 'low', label: lang === 'en' ? 'Low — Battery & low-RAM optimization' : 'Thấp — Tối ưu tối đa cho máy yếu (< 300k)' },
        { val: 'medium', label: lang === 'en' ? 'Medium — Balanced 30fps effects' : 'Trung bình — Cân bằng mượt mà (300k–600k)' },
        { val: 'high', label: lang === 'en' ? 'High — Full 60fps animations & blur' : 'Cao — Đầy đủ hiệu ứng 60fps & blur' }
      ],
      onSelect: (val) => {
        if (window.YMSPerf && typeof window.YMSPerf.setMode === 'function') {
          window.YMSPerf.setMode(val);
        }
      }
    });
  }

  function openConfirmDialog({ title, message, confirmLabel = 'Xác nhận', cancelLabel = 'Hủy', destructive = true, onConfirm }) {
    const modal = document.getElementById('yms-confirm-modal');
    const backdrop = document.getElementById('sheet-backdrop');
    const titleEl = document.getElementById('yms-confirm-title');
    const msgEl = document.getElementById('yms-confirm-msg');
    const okBtn = document.getElementById('yms-confirm-ok');
    const cancelBtn = document.getElementById('yms-confirm-cancel');
    if (!modal || !backdrop || !okBtn) {
      if (typeof onConfirm === 'function') onConfirm();
      return;
    }
    if (titleEl) titleEl.innerText = title || 'Xác nhận';
    if (msgEl) msgEl.innerText = message || '';
    if (cancelBtn) cancelBtn.innerText = cancelLabel || 'Hủy';
    okBtn.innerText = confirmLabel || 'Xác nhận';
    okBtn.className = destructive ? 'btn-tool danger-solid' : 'btn-tool active';
    okBtn.onclick = () => {
      if (typeof closeAllOverlays === 'function') closeAllOverlays();
      if (typeof onConfirm === 'function') onConfirm();
    };

    if (typeof pushOverlayState === 'function') pushOverlayState('modal');
    backdrop.classList.add('active');
    modal.classList.add('active');
    if (typeof vibrate === 'function') vibrate();
  }

  function handleYouTubePrimaryAction() {
    if (typeof YouTubeOAuthModule === 'undefined') return;
    const st = YouTubeOAuthModule.getState();
    if (st && (st.isConnected || st.hasPersistentSession)) {
      YouTubeOAuthModule.reconnect();
    } else {
      YouTubeOAuthModule.connect();
    }
  }

  function confirmYouTubeSignOut() {
    openConfirmDialog({
      title: 'Đăng xuất Google',
      message: 'Ngắt kết nối tài khoản Google khỏi YMS? Các playlist nhạc nội bộ trên máy vẫn được giữ nguyên.',
      confirmLabel: 'Đăng xuất',
      destructive: true,
      onConfirm: () => {
        if (typeof YouTubeOAuthModule !== 'undefined') YouTubeOAuthModule.signOut();
      }
    });
  }

  function syncYouTubeNow() {
    if (typeof setTab === 'function') setTab('youtube');
    if (typeof switchYouTubeSubTab === 'function') switchYouTubeSubTab('library');
    if (typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.syncLibrary === 'function') {
      YouTubeLibraryModule.syncLibrary(true);
    }
  }

  function confirmClearYouTubeCache() {
    openConfirmDialog({
      title: 'Xóa bộ nhớ đệm YouTube',
      message: 'Xóa cache tìm kiếm và metadata YouTube đã lưu tạm. Dữ liệu sẽ được tải lại khi bạn tìm kiếm hoặc phát nhạc.',
      confirmLabel: 'Xóa cache',
      destructive: true,
      onConfirm: () => {
        if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.clearCaches === 'function') {
          YouTubeEngine.clearCaches();
        }
        if (typeof YouTubeApiClient !== 'undefined' && typeof YouTubeApiClient.clearCache === 'function') {
          YouTubeApiClient.clearCache();
        }
        if (typeof showToast === 'function') showToast('Đã xóa bộ nhớ đệm YouTube');
        refreshAll();
      }
    });
  }

  function confirmClearYouTubeHistory() {
    openConfirmDialog({
      title: 'Xóa lịch sử tìm kiếm',
      message: 'Xóa toàn bộ các từ khóa tìm kiếm YouTube đã lưu trên thiết bị?',
      confirmLabel: 'Xóa lịch sử',
      destructive: true,
      onConfirm: () => {
        if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.clearSearchHistory === 'function') {
          YouTubeEngine.clearSearchHistory();
        }
        if (typeof renderYouTubeHistoryChips === 'function') {
          try { renderYouTubeHistoryChips(); } catch (e) {}
        }
        if (typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.renderExploreView === 'function') {
          try { YouTubeLibraryModule.renderExploreView(); } catch (e) {}
        }
        if (typeof showToast === 'function') showToast('Đã xóa lịch sử tìm kiếm YouTube');
        refreshAll();
      }
    });
  }

  function scanDeviceMediaStore() {
    const hasNative = (typeof hasNativeMusicBridge === 'function' && hasNativeMusicBridge())
      || (typeof hasCapacitorLocalMusicBridge === 'function' && hasCapacitorLocalMusicBridge());
    if (typeof scanNativeMediaStore === 'function' && hasNative) {
      scanNativeMediaStore(false);
    } else if (typeof triggerAddMoreMusic === 'function') {
      triggerAddMoreMusic();
    }
  }

  function refreshControlStates() {
    const eqChk = document.getElementById('toggle-eq-enabled');
    if (eqChk && typeof eqEnabled === 'boolean') eqChk.checked = !!eqEnabled;

    const eqVal = document.getElementById('set-eq-preset-val');
    if (eqVal) {
      const preset = (typeof savedEqPreset === 'string' && savedEqPreset)
        ? savedEqPreset
        : (typeof detectMatchingEqPreset === 'function' ? detectMatchingEqPreset(savedEqGains) : 'flat');
      const labels = { flat: 'Flat', bass: 'Bass', pop: 'Pop', rock: 'Rock', vocal: 'Vocal', custom: 'Tùy chỉnh' };
      eqVal.innerText = labels[preset] || 'Tùy chỉnh';
    }

    const sleepValEl = document.getElementById('set-sleep-timer-val');
    if (sleepValEl && typeof sleepTimerType === 'string') {
      const sleepLabels = getLang() === 'en'
        ? { off: 'Off', '15': '15 min', '30': '30 min', '60': '60 min', eot: 'End of track' }
        : { off: 'Tắt', '15': '15 phút', '30': '30 phút', '60': '60 phút', eot: 'Hết bài' };
      sleepValEl.innerText = sleepLabels[sleepTimerType] || 'Tắt';
    }

    const lrcSizeEl = document.getElementById('set-lrc-fontsize-val');
    if (lrcSizeEl && typeof currentFontSize === 'number') {
      lrcSizeEl.innerText = `${currentFontSize}px`;
    }

    const perfValEl = document.getElementById('set-perf-mode-val');
    const perfSubEl = document.getElementById('set-perf-mode-sub');
    if (window.YMSPerf) {
      const mode = window.YMSPerf.getMode();
      const tier = window.YMSPerf.getTier();
      const lang = getLang();
      const tierNames = lang === 'en'
        ? { low: 'Low', medium: 'Medium', high: 'High' }
        : { low: 'Thấp', medium: 'Trung bình', high: 'Cao' };
      if (perfValEl) {
        perfValEl.innerText = mode === 'auto'
          ? (lang === 'en' ? `Auto (${tierNames[tier] || tier})` : `Tự động (${tierNames[tier] || tier})`)
          : (tierNames[mode] || mode);
      }
      if (perfSubEl) {
        const hw = window.YMSPerf.getHardwareSummary();
        perfSubEl.innerText = lang === 'en'
          ? `${hw ? hw + ' · ' : ''}Active tier: ${tier.toUpperCase()}`
          : `${hw ? hw + ' · ' : ''}Mức đang chạy: ${tierNames[tier] || tier}`;
      }
    }

    const coverSlider = document.getElementById('cover-size-slider');
    const coverBadge = document.getElementById('cover-size-val-badge');
    if (typeof playerCoverSize === 'number') {
      if (coverSlider && parseInt(coverSlider.value, 10) !== playerCoverSize) coverSlider.value = playerCoverSize;
      if (coverBadge) coverBadge.innerText = `${playerCoverSize}%`;
      if (typeof setSegmentedActive === 'function') setSegmentedActive('seg-cover-size-presets', playerCoverSize);
    }

    if (activeGroup) {
      const titleEl = document.getElementById('settings-detail-title');
      if (titleEl) titleEl.innerText = getGroupTitle(activeGroup);
    }
  }

  function refreshSummaries() {
    const lang = getLang();
    const theme = safeGetStorage('yms_theme_mode', 'dark');
    const themeNames = { dark: lang === 'en' ? 'Dark' : 'Tối', amoled: 'AMOLED', light: lang === 'en' ? 'Light' : 'Sáng' };
    const layoutNames = { poweramp: 'Poweramp', 'half-vinyl': lang === 'en' ? 'Half Vinyl' : 'Nửa đĩa', vinyl: lang === 'en' ? 'Vinyl' : 'Đĩa tròn' };
    const appSum = document.getElementById('set-sum-appearance');
    if (appSum) {
      const eqTag = (typeof eqEnabled === 'boolean' && eqEnabled) ? 'EQ' : (lang === 'en' ? 'EQ Off' : 'Tắt EQ');
      appSum.innerText = `${themeNames[theme] || theme} · ${layoutNames[playerLayout] || playerLayout} · ${eqTag}`;
    }

    const lrcSum = document.getElementById('set-sum-lyrics');
    if (lrcSum) {
      const modeTxt = (typeof isLyricAnimEnabled === 'boolean' && isLyricAnimEnabled) ? 'Spotify Lyric' : (lang === 'en' ? 'Standard' : 'Lời thường');
      const fpipState = (typeof YMSFloatingPiP !== 'undefined' && typeof YMSFloatingPiP.getSettings === 'function') ? YMSFloatingPiP.getSettings() : null;
      const floatTxt = fpipState && fpipState.enabled ? (lang === 'en' ? 'Floating On' : 'Bong bóng bật') : (lang === 'en' ? 'Floating Off' : 'Bong bóng tắt');
      lrcSum.innerText = `${modeTxt} · ${currentFontSize || 20}px · ${floatTxt}`;
    }

    // YouTube group summary & detail rows
    let ytAccConnected = false;
    let ytDisplay = '';
    let ytEmail = '';
    if (typeof YouTubeOAuthModule !== 'undefined' && typeof YouTubeOAuthModule.getState === 'function') {
      const st = YouTubeOAuthModule.getState();
      const prof = (typeof YouTubeAccountModule !== 'undefined' && typeof YouTubeAccountModule.getUserProfile === 'function') ? YouTubeAccountModule.getUserProfile() : null;
      ytAccConnected = !!(st.isConnected || st.hasPersistentSession);
      ytDisplay = (prof && prof.name) || st.userName || st.userEmail || '';
      ytEmail = (prof && prof.email) || st.userEmail || '';
    }
    const cacheStats = (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getCacheStats === 'function')
      ? YouTubeEngine.getCacheStats()
      : { searchCount: 0, metaCount: 0, historyCount: 0 };
    const totalCache = (cacheStats.searchCount || 0) + (cacheStats.metaCount || 0);

    const ytSum = document.getElementById('set-sum-youtube');
    if (ytSum) {
      ytSum.innerText = ytAccConnected
        ? `${ytDisplay || 'Google'} · ${totalCache} cache`
        : `${lang === 'en' ? 'Not signed in' : 'Chưa đăng nhập'} · ${totalCache} cache`;
    }
    const ytAccTitle = document.getElementById('set-yt-acc-title');
    const ytAccSub = document.getElementById('set-yt-acc-sub');
    const ytAccBtn = document.getElementById('btn-set-yt-account-action');
    const ytExtra = document.getElementById('set-yt-account-extra-actions');
    if (ytAccTitle) ytAccTitle.innerText = ytAccConnected ? (ytDisplay || 'Đã kết nối Google') : 'Chưa kết nối Google';
    if (ytAccSub) ytAccSub.innerText = ytAccConnected ? (ytEmail || 'Phiên đồng bộ YouTube đang hoạt động') : 'Đăng nhập để đồng bộ Playlist và video đã thích';
    if (ytAccBtn) ytAccBtn.innerText = ytAccConnected ? 'Làm mới' : 'Đăng nhập';
    if (ytExtra) ytExtra.style.display = ytAccConnected ? 'flex' : 'none';

    const ytQuotaSub = document.getElementById('set-yt-quota-sub');
    const ytRetryBtn = document.getElementById('btn-set-yt-retry-quota');
    if (ytQuotaSub && typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getQuotaStatus === 'function') {
      const qs = YouTubeEngine.getQuotaStatus();
      if (qs && qs.exceeded) {
        ytQuotaSub.innerText = 'API tạm hết quota — đang dùng cache & IFrame player';
        if (ytRetryBtn) ytRetryBtn.style.display = 'inline-flex';
      } else {
        const units = qs ? (qs.dailyUnitsUsed || 0) : 0;
        ytQuotaSub.innerText = `Hoạt động bình thường · ${units} đơn vị API hôm nay`;
        if (ytRetryBtn) ytRetryBtn.style.display = 'none';
      }
    }
    const ytCacheSub = document.getElementById('set-yt-cache-sub');
    if (ytCacheSub) ytCacheSub.innerText = `${cacheStats.searchCount || 0} tìm kiếm · ${cacheStats.metaCount || 0} metadata video`;
    const ytHistSub = document.getElementById('set-yt-history-sub');
    if (ytHistSub) ytHistSub.innerText = `${cacheStats.historyCount || 0} từ khóa đã lưu`;

    // Library summary
    const songCount = Array.isArray(allSongs) ? allSongs.length : 0;
    const folderCount = new Set((allSongs || []).map(s => s && (s.folder || s.folderPath)).filter(Boolean)).size;
    const libSum = document.getElementById('set-sum-library');
    const libSub = document.getElementById('set-lib-stats-sub');
    const libText = songCount > 0
      ? `${songCount} bài hát · ${folderCount || 1} thư mục`
      : (lang === 'en' ? 'Scan music, folders, metadata' : 'Quét nhạc, quản lý thư mục, metadata');
    if (libSum) libSum.innerText = libText;
    if (libSub) libSub.innerText = `${songCount} bài hát trong thư viện · Giữ nguyên playlist & metadata`;

    // System summary
    const sysSum = document.getElementById('set-sum-system');
    if (sysSum) {
      const langLabel = lang === 'en' ? 'English' : 'Tiếng Việt';
      const tierTxt = window.YMSPerf ? window.YMSPerf.getTier().toUpperCase() : 'HIGH';
      sysSum.innerText = `${langLabel} · ${tierTxt} · v1.0`;
    }
  }

  function refreshAll() {
    refreshControlStates();
    refreshSummaries();
    if (currentQuery && currentQuery.trim()) {
      renderSearchResults();
    }
  }

  function handleBack() {
    if (activeGroup) {
      closeGroup();
      return true;
    }
    if (currentQuery && currentQuery.trim()) {
      clearSearch();
      return true;
    }
    return false;
  }

  return {
    openGroup,
    closeGroup,
    onSearchInput,
    clearSearch,
    toggleFromSearch,
    openOptionSheet,
    openEqPresetSheet,
    openSleepTimerSheet,
    openFontSizeSheet,
    openPerformanceModeSheet,
    openConfirmDialog,
    handleYouTubePrimaryAction,
    confirmYouTubeSignOut,
    syncYouTubeNow,
    confirmClearYouTubeCache,
    confirmClearYouTubeHistory,
    scanDeviceMediaStore,
    refreshControlStates,
    refreshSummaries,
    refreshAll,
    handleBack
  };
})();

function initSettingsModule() {
  initWebViewSettingsDiagnostics();
  YMSSettings.refreshAll();
}

window.setSleepTimer = setSleepTimer;
window.setThemeMode = setThemeMode;
window.toggleDynamicArt = toggleDynamicArt;
window.executeClearAllData = executeClearAllData;
window.clearAllData = clearAllData;
window.initWebViewSettingsDiagnostics = initWebViewSettingsDiagnostics;
window.requestNativeStoragePermissionFromSettings = requestNativeStoragePermissionFromSettings;
window.openWebViewBridgeSpecModal = openWebViewBridgeSpecModal;
window.copyWebViewBridgeSpec = copyWebViewBridgeSpec;
window.YMSSettings = YMSSettings;
window.initSettingsModule = initSettingsModule;
