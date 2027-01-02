/* ==========================================================================
   YMS Settings Controller & Preference Handlers
   - 4-Group Settings Hub (Appearance & Audio, Lyrics & Floating, Sources, System)
   - Progressive Disclosure (EQ, Floating Sub-options, Conditional API Quota, Dev Mode)
   - Live Normalized Search, Bottom Sheet Pickers & Confirm Dialogs
   ========================================================================== */
'use strict';

function setSleepTimer(val) {
  if (typeof sleepTimerId !== 'undefined' && sleepTimerId) clearTimeout(sleepTimerId);
  window.sleepTimerType = val;
  if (typeof setSegmentedActive === 'function') setSegmentedActive('seg-sleep-timer', val);
  if (window.YMSNativeBridge && typeof window.YMSNativeBridge.nativeSetSleepTimer === 'function') {
    window.YMSNativeBridge.nativeSetSleepTimer({ mode: String(val || 'off') }).catch(() => {});
  }
  if (val !== 'off' && val !== 'eot') {
    window.sleepTimerId = setTimeout(() => {
      if (typeof audio !== 'undefined' && audio) audio.pause();
      if (window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative && window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
        window.YMSNativeBridge.sendMediaCommand('pause').catch(() => {});
      }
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
  const targetMode = (mode === 'amoled' || mode === 'light') ? mode : 'dark';
  const prevAmoled = document.body.classList.contains('theme-amoled');
  const prevLight = document.body.classList.contains('theme-light');
  const wantAmoled = targetMode === 'amoled';
  const wantLight = targetMode === 'light';
  if (prevAmoled !== wantAmoled) document.body.classList.toggle('theme-amoled', wantAmoled);
  if (prevLight !== wantLight) document.body.classList.toggle('theme-light', wantLight);

  if (wantAmoled || wantLight || (typeof isDynamicArtEnabled !== 'undefined' && !isDynamicArtEnabled)) {
    const docRoot = document.documentElement;
    if (docRoot && docRoot.style) {
      docRoot.style.removeProperty('--primary');
      docRoot.style.removeProperty('--primary-rgb');
      docRoot.style.removeProperty('--on-primary');
      docRoot.style.removeProperty('--primary-container');
    }
    const appContainer = document.querySelector('.app-container');
    if (appContainer && appContainer.style.background) {
      appContainer.style.background = '';
    }
  } else if (typeof reapplyDynamicThemeForCurrentMode === 'function') {
    reapplyDynamicThemeForCurrentMode();
  }

  if (typeof setSegmentedActive === 'function') setSegmentedActive('seg-theme-mode', targetMode);
  safeSetStorage('yms_theme_mode', targetMode);
  if (prevAmoled && !wantAmoled && typeof window._lastRawBackdropCover === 'string' && window._lastRawBackdropCover && typeof setBackdropCover === 'function') {
    setBackdropCover(window._lastRawBackdropCover);
  }
  if (typeof applyBackgroundSettingsToDOM === 'function') applyBackgroundSettingsToDOM();
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
    YMSSettings.refreshAll();
  }
  if (typeof vibrate === 'function') vibrate();
}

function toggleDynamicArt(enabled) {
  window.isDynamicArtEnabled = enabled;
  safeSetStorage('yms_dynamic_art', enabled);
  const hasTrack = (typeof curIndex === 'number' && curIndex !== -1)
    || (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.hasActiveTrack());
  if (enabled && hasTrack && typeof applyDynamicTheme === 'function' && typeof artImg !== 'undefined' && artImg && artImg.src) {
    applyDynamicTheme(artImg);
    if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
      YMSSettings.refreshSummaries();
    }
  } else {
    setThemeMode(safeGetStorage('yms_theme_mode', 'dark'));
    if (typeof applyBackgroundSettingsToDOM === 'function') applyBackgroundSettingsToDOM();
  }
}

async function executeClearAllData() {
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    try {
      navigator.serviceWorker.controller.postMessage({ type: 'YMS_AUTH_SIGN_OUT' });
    } catch (_e) {}
  }

  await new Promise((resolve) => setTimeout(resolve, 150));

  try {
    if (window.idb && typeof window.idb.close === 'function') {
      window.idb.close();
    }
  } catch (_e) {}

  if (window.indexedDB) {
    const dbNames = Array.from(new Set([
      typeof DB_NAME !== 'undefined' ? DB_NAME : 'YMS_Hybrid_Lite_DB',
      'YMS_Hybrid_Lite_DB',
      'yms_auth_sw_db'
    ]));
    await Promise.all(
      dbNames.map(
        (name) =>
          new Promise((resolve) => {
            let settled = false;
            const done = () => {
              if (!settled) {
                settled = true;
                resolve();
              }
            };
            const timer = setTimeout(done, 450);
            try {
              const req = indexedDB.deleteDatabase(name);
              req.onsuccess = req.onerror = req.onblocked = () => {
                clearTimeout(timer);
                done();
              };
            } catch (_e) {
              clearTimeout(timer);
              done();
            }
          })
      )
    );
  }

  if ('caches' in window) {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch (_e) {}
  }

  try { localStorage.clear(); } catch (_e) {}
  try { sessionStorage.clear(); } catch (_e) {}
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
   MODULE: YMS SETTINGS CONTROLLER (4-GROUP HUB, SEARCH, PROGRESSIVE DISCLOSURE)
   ========================================================================== */
var YMSSettings = (() => {
  const DEV_MODE_STORAGE_KEY = 'yms_dev_mode';
  const DEV_TAP_WINDOW_MS = 1500;
  let activeGroup = null;
  let currentQuery = '';
  let lastRenderedSearchKey = '';
  let versionTapTimestamps = [];

  const GROUPS = {
    appearance: { vi: 'Giao diện & Nền', en: 'Appearance & Backdrop' },
    audio: { vi: 'Âm thanh & Sóng nhạc', en: 'Audio & Visualizer' },
    lyrics: { vi: 'Lời bài hát & PiP', en: 'Lyrics & PiP' },
    sources: { vi: 'Tài khoản & Nguồn nhạc', en: 'Accounts & Sources' },
    system: { vi: 'Hệ thống & Sao lưu', en: 'System & Backup' }
  };

  function isDeveloperMode() {
    return safeGetStorage(DEV_MODE_STORAGE_KEY, 'false') === 'true';
  }

  function isQuotaExceeded() {
    try {
      if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getQuotaStatus === 'function') {
        const qs = YouTubeEngine.getQuotaStatus();
        return !!(qs && qs.exceeded);
      }
    } catch (e) {}
    return false;
  }

  function isSystemPipEnabled() {
    if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.isSystemPipEnabled === 'function') {
      return !!window.YMSFloatingPiP.isSystemPipEnabled();
    }
    const chk = document.getElementById('toggle-fpip-system-pip');
    return !!(chk && chk.checked) || safeGetStorage('yms_system_pip_v1', '0') === '1';
  }

  function isEqFeatureEnabled() {
    if (typeof eqEnabled === 'boolean') return eqEnabled;
    const chk = document.getElementById('toggle-eq-enabled');
    return !!(chk && chk.checked);
  }

  function isAmoledThemeActive() {
    return !!(document.body && document.body.classList.contains('theme-amoled'));
  }

  function isBgEffectsConfigurable() {
    return !isAmoledThemeActive() || !!window.amoledGradientEnabled;
  }

  function getActiveBgMode() {
    const m = window.bgMode;
    return (m === 'static' || m === 'gradient' || m === 'dynamic') ? m : 'dynamic';
  }

  function isBgModeDynamic() {
    return isBgEffectsConfigurable() && getActiveBgMode() === 'dynamic';
  }

  function isBgModeGradient() {
    return isBgEffectsConfigurable() && getActiveBgMode() === 'gradient';
  }

  function isBgBlurVisible() {
    return isBgEffectsConfigurable() && !isAmoledThemeActive();
  }

  function isBgIntensityVisible() {
    return isBgEffectsConfigurable() && (!isAmoledThemeActive() || getActiveBgMode() === 'dynamic');
  }

  function isBgSaturationVisible() {
    return isBgEffectsConfigurable() && (!isAmoledThemeActive() || getActiveBgMode() === 'dynamic');
  }

  function isBgGradListsVisible() {
    return isBgEffectsConfigurable() && getActiveBgMode() !== 'static';
  }

  const SETTINGS_INDEX = [
    { id: 'theme', group: 'appearance', rowId: 'set-row-theme', vi: 'Chủ đề màu (Tối / AMOLED / Sáng)', en: 'Theme Mode (Dark / AMOLED / Light)', keywords: 'theme dark amoled light mau sac chu de toi sang' },
    { id: 'dynamic-art', group: 'appearance', rowId: 'set-row-dynamic-art', vi: 'Đổi màu nền theo ảnh bìa', en: 'Dynamic cover backdrop', toggleId: 'toggle-dynamic-art', keywords: 'dynamic art anh bia mau nen phoi mau' },
    { id: 'nav-labels', group: 'appearance', rowId: 'set-row-nav-labels', vi: 'Hiển thị nhãn thanh tab', en: 'Show Tab Bar Labels', toggleId: 'toggle-nav-labels', keywords: 'nhan chu thanh tab bottom nav icon an hien label' },
    { id: 'layout', group: 'appearance', rowId: 'set-row-layout', vi: 'Kiểu trình phát (Poweramp / Đĩa than)', en: 'Player Layout', keywords: 'layout trinh phat poweramp vinyl dia than' },
    { id: 'vinyl-cover-rotate', group: 'appearance', rowId: 'set-row-vinyl-cover-rotate', vi: 'Xoay ảnh cover theo đĩa', en: 'Rotate Cover with Vinyl', toggleId: 'toggle-vinyl-cover-rotate', keywords: 'xoay anh cover dia than vinyl rotate spin' },
    { id: 'cover-size', group: 'appearance', rowId: 'set-row-cover-size', vi: 'Kích thước ảnh cover', en: 'Cover Art Size', keywords: 'cover size kich thuoc anh bia to nho poweramp vinyl' },
    { id: 'waveform-height', group: 'appearance', rowId: 'set-row-waveform-height', vi: 'Chiều cao sóng nhạc (Waveform Height)', en: 'Waveform Height', keywords: 'waveform height chieu cao song nhac thanh song seekbar' },
    { id: 'amoled-gradient', group: 'appearance', rowId: 'set-row-amoled-gradient', vi: 'Dùng nền Gradient & Dynamic Art trong AMOLED', en: 'Gradient & Dynamic Art in AMOLED', toggleId: 'toggle-amoled-gradient', isVisible: isAmoledThemeActive, keywords: 'amoled gradient dynamic art nen mau den oled background' },
    { id: 'bg-mode', group: 'appearance', rowId: 'set-row-bg-mode', vi: 'Kiểu nền (Tĩnh / Gradient / Dynamic Art)', en: 'Background Mode (Static / Gradient / Dynamic)', isVisible: isBgEffectsConfigurable, keywords: 'background mode kieu nen tinh static gradient dynamic album artwork salt player nen dong radial crossfade' },
    { id: 'dyn-bg-visibility', group: 'appearance', rowId: 'set-row-dyn-bg-visibility', vi: 'Mức độ hiển thị nền động', en: 'Dynamic Background Visibility', isVisible: isBgModeDynamic, keywords: 'visibility muc do hien thi nen dong dynamic background do sang' },
    { id: 'dyn-bg-speed', group: 'appearance', rowId: 'set-row-dyn-bg-speed', vi: 'Tốc độ animation nền động', en: 'Dynamic Background Animation Speed', isVisible: isBgModeDynamic, keywords: 'animation speed toc do nen dong dynamic background quy dao' },
    { id: 'dyn-bg-beat-sync', group: 'appearance', rowId: 'set-row-dyn-bg-beat-sync', vi: 'Chuyển động nền theo nhịp nhạc', en: 'Beat-Reactive Background Motion', toggleId: 'toggle-dyn-bg-beat-sync', isVisible: isBgModeDynamic, keywords: 'beat sync nhip nhac bass nen dong phan ung dynamic background' },
    { id: 'bg-gradient', group: 'appearance', rowId: 'set-row-bg-gradient', vi: 'Background Gradient (Cường độ)', en: 'Background Gradient', isVisible: isBgModeGradient, keywords: 'background gradient nen mau none max cuong do' },
    { id: 'bg-grad-color', group: 'appearance', rowId: 'set-row-bg-grad-color', vi: 'Background Gradient Color (Màu nền)', en: 'Background Gradient Color', isVisible: isBgModeGradient, keywords: 'background gradient color mau nen tuy chinh hex' },
    { id: 'blur', group: 'appearance', rowId: 'set-row-blur', vi: 'Background Blur (Độ mờ nền)', en: 'Background Blur', isVisible: isBgBlurVisible, keywords: 'blur mo nen background cuong do hieu ung' },
    { id: 'bg-intensity', group: 'appearance', rowId: 'set-row-bg-intensity', vi: 'Background Intensity (Độ sáng nền)', en: 'Background Intensity', isVisible: isBgIntensityVisible, keywords: 'background intensity do sang nen hien thi tuy chinh nang cao' },
    { id: 'bg-saturation', group: 'appearance', rowId: 'set-row-bg-saturation', vi: 'Background Saturation (Độ bão hòa màu)', en: 'Background Saturation', isVisible: isBgSaturationVisible, keywords: 'background saturation bao hoa mau sac ruc ro tuy chinh nang cao' },
    { id: 'bg-grad-lists', group: 'appearance', rowId: 'set-row-bg-grad-lists', vi: 'Background Gradient For Lists', en: 'Background Gradient For Lists', toggleId: 'toggle-bg-grad-lists', isVisible: isBgGradListsVisible, keywords: 'background gradient lists danh sach thu vien tuy chinh nang cao' },
    { id: 'bg-scope', group: 'appearance', rowId: 'set-row-bg-scope', vi: 'Background Scope (Phạm vi áp dụng)', en: 'Background Scope', isVisible: isBgEffectsConfigurable, keywords: 'background scope pham vi player lyrics list all tuy chinh nang cao' },
    { id: 'bg-restore', group: 'appearance', rowId: 'set-row-bg-restore', vi: 'Restore Defaults (Khôi phục mặc định nền)', en: 'Restore Background Defaults', keywords: 'restore defaults khoi phuc mac dinh background' },
    { id: 'viz', group: 'audio', rowId: 'set-row-viz', vi: 'Sóng âm & Visualizer', en: 'Visualizer Style', keywords: 'visualizer song am liquid bars waveform am thanh' },
    { id: 'eq-enable', group: 'audio', rowId: 'set-row-eq-toggle', vi: 'Bật Equalizer 10 dải', en: 'Enable 10-Band Equalizer', toggleId: 'toggle-eq-enabled', keywords: 'eq equalizer am thanh bass treble 10 band' },
    { id: 'eq-preset', group: 'audio', rowId: 'set-row-eq-preset-picker', vi: 'Preset & Tùy chỉnh Equalizer', en: 'Equalizer Presets & Faders', keywords: 'eq preset flat bass pop rock vocal equalizer 10 dai tuy chinh am thanh' },

    { id: 'lrc-fontsize', group: 'lyrics', rowId: 'set-row-lrc-fontsize', vi: 'Cỡ chữ lời bài hát', en: 'Lyrics Font Size', keywords: 'co chu font size lyrics hien thi' },
    { id: 'auto-trans', group: 'lyrics', rowId: 'set-row-auto-trans', vi: 'Dịch lời sang tiếng Việt', en: 'Translate lyrics to Vietnamese', toggleId: 'toggle-auto-trans', keywords: 'dich loi tieng viet translate lyrics' },
    { id: 'lyric-anim', group: 'lyrics', rowId: 'set-row-lyric-anim', vi: 'Chế độ Spotify Lyric', en: 'Spotify Lyric Mode', toggleId: 'toggle-lyric-anim', keywords: 'spotify lyric animation cuon muot loi nhac' },
    { id: 'lrc-anim-speed', group: 'lyrics', rowId: 'set-row-lrc-anim-speed', vi: 'Tốc độ animation lời bài hát', en: 'Lyrics Animation Speed', keywords: 'toc do speed animation hieu ung cuon nhanh cham muot lyric' },
    { id: 'word-sync', group: 'lyrics', rowId: 'set-row-word-sync', vi: 'Đồng bộ từng từ (Word-by-Word)', en: 'Word-by-Word Lyrics Sync', toggleId: 'toggle-word-sync', keywords: 'word by word karaoke tung tu dong bo loi' },
    { id: 'yt-lrc-align', group: 'lyrics', rowId: 'set-row-yt-lrc-align', vi: 'Căn chỉnh lời dưới video YouTube', en: 'YouTube Lyrics Alignment', keywords: 'youtube lyrics can le align trai giua phai' },
    { id: 'yt-lrc-fontsize', group: 'lyrics', rowId: 'set-row-yt-lrc-fontsize', vi: 'Cỡ chữ lời dưới video YouTube', en: 'YouTube Lyrics Font Size', keywords: 'youtube lyrics co chu font size nho lon' },
    { id: 'yt-lrc-offset', group: 'lyrics', rowId: 'set-row-yt-lrc-offset', vi: 'Vị trí ngang lời dưới video YouTube (Ox)', en: 'YouTube Lyrics Horizontal Offset (X)', keywords: 'youtube lyrics vi tri ngang ox offset trai phai' },
    { id: 'yt-lrc-offset-y', group: 'lyrics', rowId: 'set-row-yt-lrc-offset-y', vi: 'Vị trí dọc lời dưới video YouTube (Oy)', en: 'YouTube Lyrics Vertical Offset (Y)', keywords: 'youtube lyrics vi tri doc oy offset len xuong' },
    { id: 'sys-pip', group: 'lyrics', rowId: 'set-row-syspip', vi: 'Thu nhỏ cửa sổ (PiP)', en: 'Minimize Window (PiP)', toggleId: 'toggle-fpip-system-pip', keywords: 'pip picture in picture thu nho android system' },
    { id: 'fpip-lyrics', group: 'lyrics', rowId: 'set-row-fpip-lyrics', vi: 'Hiển thị lời bài hát trong PiP', en: 'Show Lyrics in PiP', toggleId: 'toggle-fpip-lyrics', isVisible: isSystemPipEnabled, keywords: 'pip lyrics loi bai hat thu nho' },

    { id: 'yt-account', group: 'sources', rowId: 'set-row-yt-account', vi: 'Tài khoản Google / YouTube Music', en: 'Google Account / YouTube Music', keywords: 'google oauth account dang nhap dang xuat tai khoan youtube' },
    { id: 'yt-sync', group: 'sources', rowId: 'set-row-yt-sync', vi: 'Đồng bộ thư viện YouTube', en: 'Sync YouTube Library', keywords: 'youtube dong bo sync playlist liked' },
    { id: 'yt-quota', group: 'sources', rowId: 'set-row-yt-quota', vi: 'Giới hạn YouTube API (Hết quota)', en: 'YouTube API Quota Limit', isVisible: isQuotaExceeded, keywords: 'youtube api quota gioi han thu lai' },
    { id: 'yt-cache', group: 'sources', rowId: 'set-row-yt-clear-cache', vi: 'Xóa bộ nhớ đệm YouTube', en: 'Clear YouTube Cache', keywords: 'cache bo nho dem xoa youtube metadata tim kiem' },
    { id: 'yt-history', group: 'sources', rowId: 'set-row-yt-clear-history', vi: 'Xóa lịch sử tìm kiếm YouTube', en: 'Clear YouTube Search History', keywords: 'lich su tim kiem history youtube clear' },
    { id: 'lib-rescan', group: 'sources', rowId: 'set-row-lib-rescan', vi: 'Quét cập nhật thư viện', en: 'Rescan Music Library', keywords: 'quet nhac rescan thu vien cap nhat' },
    { id: 'lib-mediastore', group: 'sources', rowId: 'set-row-lib-mediastore', vi: 'Quét MediaStore thiết bị', en: 'Scan Android MediaStore', keywords: 'mediastore bo nho android quet nhac' },
    { id: 'lib-folder', group: 'sources', rowId: 'set-row-lib-folder', vi: 'Chọn thư mục nhạc (SAF)', en: 'Choose Music Folder', keywords: 'thu muc folder saf chon nhac' },
    { id: 'lib-files', group: 'sources', rowId: 'set-row-lib-files', vi: 'Thêm tệp nhạc lẻ', en: 'Add Audio Files', keywords: 'tep nhac file mp3 flac wav m4a' },
    { id: 'lib-storage-perm', group: 'sources', rowId: 'set-row-lib-storage-perm', vi: 'Quyền truy cập bộ nhớ', en: 'Storage Access Permission', keywords: 'quyen bo nho storage permission doc nhac' },
    { id: 'lib-prune', group: 'sources', rowId: 'set-row-lib-prune', vi: 'Dọn bài hát mất đường dẫn', en: 'Prune Missing Tracks', keywords: 'don dep missing track metadata mat duong dan' },

    { id: 'language', group: 'system', rowId: 'set-row-language', vi: 'Ngôn ngữ (Tiếng Việt / English)', en: 'Language', keywords: 'ngon ngu language tieng viet english' },
    { id: 'sleep-timer', group: 'system', rowId: 'set-row-sleep-timer', vi: 'Hẹn giờ tắt nhạc', en: 'Sleep Timer', keywords: 'hen gio sleep timer tat nhac' },
    { id: 'perf-mode', group: 'system', rowId: 'set-row-perf-mode', vi: 'Hiệu năng thích ứng (Thấp / TB / Cao)', en: 'Adaptive Performance Mode', keywords: 'hieu nang performance fps pin ram low medium high antutu giat lag' },
    { id: 'wv-mediasession', group: 'system', rowId: 'set-row-wv-mediasession', vi: 'Điều khiển màn hình khóa & Thông báo', en: 'Lock Screen & Media Notification', toggleId: 'toggle-wv-mediasession', keywords: 'mediasession thong bao notification man hinh khoa' },
    { id: 'wv-headset', group: 'system', rowId: 'set-row-wv-headset', vi: 'Tạm dừng khi rút tai nghe', en: 'Pause on Headset Disconnect', toggleId: 'toggle-wv-headset', keywords: 'tai nghe bluetooth tam dung pause disconnect' },
    { id: 'wv-wakelock', group: 'system', rowId: 'set-row-wv-wakelock', vi: 'Giữ sáng màn hình khi phát', en: 'Keep Screen On While Playing', toggleId: 'toggle-wv-wakelock', keywords: 'wake lock giu sang man hinh' },
    { id: 'sys-perms', group: 'system', rowId: 'fpip-permission-setup', vi: 'Quyền hệ thống, PiP & Pin (ColorOS)', en: 'System Permissions, PiP & Battery', keywords: 'quyen permission pip pin battery background coloros oneplus app info' },
    { id: 'backup', group: 'system', rowId: 'set-row-backup', vi: 'Sao lưu & Khôi phục JSON', en: 'Backup & Restore JSON', keywords: 'sao luu backup restore json xuat nhap du lieu' },
    { id: 'clear-all', group: 'system', rowId: 'set-row-clear-all', vi: 'Xóa dữ liệu & Đặt lại ứng dụng', en: 'Clear All Data & Reset', keywords: 'xoa du lieu dat lai clear reset thu vien' },
    { id: 'app-version', group: 'system', rowId: 'set-row-version', vi: 'Phiên bản ứng dụng', en: 'App Version', keywords: 'phien ban version yms thong tin' },
    { id: 'diag-logger', group: 'system', rowId: 'set-row-diag-logger', vi: 'Nhật ký chẩn đoán đồng bộ (Debug Log)', en: 'Sync Diagnostic Logger', toggleId: 'toggle-diag-logger', keywords: 'debug log diagnostic chan doan resume native sync' },
    { id: 'wv-bridge', group: 'system', rowId: 'set-row-wv-bridge', vi: 'Developer Mode · WebView Bridge', en: 'Developer Mode · WebView Bridge', isVisible: isDeveloperMode, keywords: 'webview bridge api developer mode debug' }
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

  function setElementProgressiveHidden(el, shouldHide) {
    if (!el) return;
    const hide = !!shouldHide;
    if (el.classList.contains('set-progressive-hidden') !== hide) {
      el.classList.toggle('set-progressive-hidden', hide);
    }
    if (el.hidden !== hide) {
      el.hidden = hide;
    }
    if (hide) {
      if (el.getAttribute('aria-hidden') !== 'true') el.setAttribute('aria-hidden', 'true');
    } else if (el.hasAttribute('aria-hidden')) {
      el.removeAttribute('aria-hidden');
    }
  }

  function syncProgressiveSettingGroups() {
    const sysPipOn = isSystemPipEnabled();
    setElementProgressiveHidden(document.getElementById('syspip-sub-group'), !sysPipOn);

    const quotaExceeded = isQuotaExceeded();
    setElementProgressiveHidden(document.getElementById('set-row-yt-quota'), !quotaExceeded);

    const devOn = isDeveloperMode();
    setElementProgressiveHidden(document.getElementById('set-row-wv-bridge'), !devOn);
    const devBadge = document.getElementById('set-version-dev-badge');
    if (devBadge && devBadge.hidden !== !devOn) devBadge.hidden = !devOn;

    const diagOn = !!(window.YMSDiag && typeof window.YMSDiag.isEnabled === 'function' && window.YMSDiag.isEnabled());
    setElementProgressiveHidden(document.getElementById('set-diag-actions'), !diagOn);
  }

  let transitionCleanupTimer = null;

  function triggerTransientClass(el, cls, durationMs) {
    if (!el) return;
    if (transitionCleanupTimer) {
      clearTimeout(transitionCleanupTimer);
      transitionCleanupTimer = null;
    }
    const hadClass = el.classList.contains(cls);
    el.classList.remove(cls);
    if (hadClass) {
      void el.offsetWidth;
    }
    el.classList.add(cls);
    const cleanup = () => {
      el.classList.remove(cls);
      el.removeEventListener('animationend', cleanup);
    };
    el.addEventListener('animationend', cleanup, { once: true });
    transitionCleanupTimer = setTimeout(cleanup, durationMs + 80);
  }

  function focusSettingRow(rowId) {
    if (!rowId) return;
    const preRow = document.getElementById(rowId);
    let expandedCollapsible = false;
    if (preRow && preRow.closest) {
      if (preRow.closest('#bg-advanced-group') && typeof toggleBgAdvanced === 'function') {
        if (!window.bgAdvancedExpanded) expandedCollapsible = true;
        toggleBgAdvanced(true);
      } else if (preRow.closest('#yt-lrc-advanced-group') && typeof toggleYtLyricsAdvanced === 'function') {
        if (!window.ytLyricsAdvancedExpanded) expandedCollapsible = true;
        toggleYtLyricsAdvanced(true);
      }
    }
    setTimeout(() => {
      const row = document.getElementById(rowId);
      if (!row || row.hidden || row.classList.contains('set-progressive-hidden')) return;
      try { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
      row.classList.remove('set-row-flash');
      void row.offsetWidth;
      row.classList.add('set-row-flash');
      setTimeout(() => row.classList.remove('set-row-flash'), 1180);
    }, expandedCollapsible ? 300 : 120);
  }

  let savedHomeScrollTop = 0;

  function openGroup(groupId, opts = {}) {
    if (!GROUPS[groupId]) return;
    const prevGroup = activeGroup;
    const tabEl = document.getElementById('tab-settings');
    if (!prevGroup && tabEl) {
      savedHomeScrollTop = Math.max(0, tabEl.scrollTop || 0);
    }
    activeGroup = groupId;

    if ((groupId === 'lyrics' || groupId === 'system')
      && typeof window.YMSFloatingPiP !== 'undefined'
      && typeof window.YMSFloatingPiP.syncSettingsUI === 'function') {
      window.YMSFloatingPiP.syncSettingsUI({ skipNativeAsync: true, skipRefreshAll: true });
    }
    refreshAll();

    const home = document.getElementById('settings-home-view');
    const detail = document.getElementById('settings-detail-view');
    const titleEl = document.getElementById('settings-detail-title');
    setTextIfChanged(titleEl, getGroupTitle(groupId));

    let activePanelEl = null;
    document.querySelectorAll('.settings-panel').forEach(p => {
      const want = p.getAttribute('data-settings-panel') === groupId;
      if (p.classList.contains('active') !== want) p.classList.toggle('active', want);
      if (want) activePanelEl = p;
    });

    if (home) {
      if (typeof window.clearStaggeredEnter === 'function') window.clearStaggeredEnter(home);
      home.classList.remove('entering');
      if (!home.classList.contains('hidden')) home.classList.add('hidden');
    }
    if (detail) {
      if (!detail.classList.contains('active')) detail.classList.add('active');
      if (typeof window.triggerStaggeredEnter === 'function') {
        detail.classList.remove('is-entering');
        window.triggerStaggeredEnter(detail, 'settings-detail', 'right');
      } else {
        triggerTransientClass(detail, 'is-entering', 300);
      }
    }

    if (typeof syncSegmentedThumbs === 'function' && activePanelEl) {
      requestAnimationFrame(() => syncSegmentedThumbs(activePanelEl, true));
    }

    if (tabEl && !opts.focusRowId) tabEl.scrollTop = 0;

    if (opts.focusRowId) focusSettingRow(opts.focusRowId);
  }

  function closeGroup() {
    if (!activeGroup) return false;
    activeGroup = null;
    refreshAll();
    const home = document.getElementById('settings-home-view');
    const detail = document.getElementById('settings-detail-view');
    if (detail) {
      if (typeof window.clearStaggeredEnter === 'function') window.clearStaggeredEnter(detail);
      detail.classList.remove('is-entering');
      if (detail.classList.contains('active')) detail.classList.remove('active');
    }
    if (home) {
      if (home.classList.contains('hidden')) home.classList.remove('hidden');
      if (typeof window.triggerStaggeredEnter === 'function') {
        home.classList.remove('entering');
        window.triggerStaggeredEnter(home, 'settings-home', 'left');
      } else {
        triggerTransientClass(home, 'entering', 280);
      }
    }
    const tabEl = document.getElementById('tab-settings');
    if (tabEl) {
      const restoreY = savedHomeScrollTop;
      tabEl.scrollTop = restoreY;
      requestAnimationFrame(() => {
        if (!activeGroup && tabEl) tabEl.scrollTop = restoreY;
      });
    }
    return true;
  }

  function cycleTheme() {
    const order = ['dark', 'amoled', 'light'];
    const cur = safeGetStorage('yms_theme_mode', 'dark');
    const idx = order.indexOf(cur);
    const next = order[(idx + 1) % order.length];
    if (typeof setThemeMode === 'function') setThemeMode(next);
  }

  function toggleQuickDynArt() {
    const next = !(typeof isDynamicArtEnabled === 'boolean' ? isDynamicArtEnabled : true);
    const chk = document.getElementById('toggle-dynamic-art');
    if (chk) chk.checked = next;
    if (typeof toggleDynamicArt === 'function') toggleDynamicArt(next);
    refreshSummaries();
    if (typeof vibrate === 'function') vibrate();
  }

  function toggleQuickNavLabels() {
    const next = !(typeof navShowLabels === 'boolean' ? navShowLabels : true);
    if (typeof setNavShowLabels === 'function') setNavShowLabels(next);
    refreshSummaries();
    if (typeof vibrate === 'function') vibrate();
  }

  function openLayoutSheet() {
    const lang = getLang();
    const curLayout = (typeof playerLayout === 'string' && playerLayout) ? playerLayout : 'poweramp';
    openOptionSheet({
      title: lang === 'en' ? 'Player Layout' : 'Kiểu trình phát',
      subtitle: lang === 'en' ? 'Choose how the main player screen looks' : 'Chọn giao diện hiển thị trên màn hình Player',
      options: [
        { val: 'poweramp', label: 'Poweramp' },
        { val: 'half-vinyl', label: lang === 'en' ? 'Half Vinyl' : 'Nửa đĩa than' },
        { val: 'vinyl', label: lang === 'en' ? 'Vinyl Disc' : 'Đĩa tròn' }
      ],
      currentVal: curLayout,
      onSelect: (val) => {
        if (typeof setPlayerLayout === 'function') setPlayerLayout(val);
      }
    });
  }

  function openQuickEq() {
    openGroup('audio', { focusRowId: 'eq-settings-card' });
    if (typeof vibrate === 'function') vibrate();
  }

  function openVizSheet() {
    const lang = getLang();
    const curViz = (typeof visualizerStyle === 'string' && visualizerStyle) ? visualizerStyle : 'liquid';
    openOptionSheet({
      title: 'Visualizer',
      subtitle: lang === 'en' ? 'Choose the audio wave style' : 'Chọn kiểu sóng âm hiển thị theo nhạc',
      options: [
        { val: 'liquid', label: lang === 'en' ? 'Liquid' : 'Sóng lỏng' },
        { val: 'bars', label: lang === 'en' ? 'Bars' : 'Cột' },
        { val: 'waveform', label: lang === 'en' ? 'Waveform' : 'Sóng nét' }
      ],
      currentVal: curViz,
      onSelect: (val) => {
        if (typeof setVisualizerStyle === 'function') setVisualizerStyle(val);
      }
    });
  }

  function onSearchInput(val) {
    currentQuery = String(val || '');
    const clearBtn = document.getElementById('settings-search-clear');
    const showClear = currentQuery.trim().length > 0;
    if (clearBtn && clearBtn.classList.contains('visible') !== showClear) {
      clearBtn.classList.toggle('visible', showClear);
    }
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
    const mirror = document.querySelector(`[data-search-toggle="${toggleId}"]`);
    if (mirror && mirror.checked !== !!real.checked) mirror.checked = !!real.checked;
  }

  function createSearchResultRow(item, lang) {
    const title = lang === 'en' ? item.en : item.vi;
    const grp = escapeHtml(getGroupTitle(item.group));
    const wrap = document.createElement('div');
    if (item.toggleId) {
      const realEl = document.getElementById(item.toggleId);
      const checkedAttr = realEl && realEl.checked ? 'checked' : '';
      wrap.innerHTML = `
        <div class="set-row inline" data-search-item-id="${item.id}" data-search-lang="${lang}">
          <div class="set-row-text" style="cursor:pointer;" onclick="YMSSettings.openGroup('${item.group}', { focusRowId: '${item.rowId}' })">
            <div class="settings-search-kicker">${grp}</div>
            <div class="setting-label">${escapeHtml(title)}</div>
          </div>
          <label class="switch"><input type="checkbox" data-search-toggle="${item.toggleId}" ${checkedAttr} onchange="YMSSettings.toggleFromSearch('${item.toggleId}', this.checked)"><span class="slider"></span></label>
        </div>
      `;
    } else {
      wrap.innerHTML = `
        <button type="button" class="set-row tap" data-search-item-id="${item.id}" data-search-lang="${lang}" onclick="YMSSettings.openGroup('${item.group}', { focusRowId: '${item.rowId}' })">
          <div class="set-row-text">
            <div class="settings-search-kicker">${grp}</div>
            <div class="setting-label">${escapeHtml(title)}</div>
          </div>
          <span class="settings-chevron" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg></span>
        </button>
      `;
    }
    return wrap.firstElementChild;
  }

  function renderSearchResults(forceRebuild = false) {
    const resultsEl = document.getElementById('settings-search-results');
    const groupsEl = document.getElementById('settings-groups-list');
    if (!resultsEl || !groupsEl) return;

    const qFold = foldText(currentQuery);
    if (!qFold) {
      lastRenderedSearchKey = '';
      if (resultsEl.classList.contains('active')) resultsEl.classList.remove('active');
      if (resultsEl.innerHTML !== '') resultsEl.innerHTML = '';
      if (groupsEl.style.display !== '') groupsEl.style.display = '';
      return;
    }

    if (groupsEl.style.display !== 'none') groupsEl.style.display = 'none';
    if (!resultsEl.classList.contains('active')) resultsEl.classList.add('active');
    const lang = getLang();
    const tokens = qFold.split(/\s+/).filter(Boolean);

    const matches = SETTINGS_INDEX.filter(item => {
      if (typeof item.isVisible === 'function' && !item.isVisible()) return false;
      const hay = foldText(`${item.vi} ${item.en} ${getGroupTitle(item.group)} ${item.keywords}`);
      return tokens.every(tok => hay.includes(tok));
    });

    const matchIdsKey = matches.map(m => m.id).join(',');
    const searchKey = `${qFold}|${lang}|${matchIdsKey}`;
    if (!forceRebuild && lastRenderedSearchKey === searchKey) {
      matches.forEach(item => {
        if (!item.toggleId) return;
        const realEl = document.getElementById(item.toggleId);
        const mirror = resultsEl.querySelector(`[data-search-toggle="${item.toggleId}"]`);
        if (realEl && mirror && mirror.checked !== !!realEl.checked) {
          mirror.checked = !!realEl.checked;
        }
      });
      return;
    }
    lastRenderedSearchKey = searchKey;

    if (!matches.length) {
      const emptyTxt = lang === 'en' ? 'No matching settings found.' : 'Không tìm thấy cài đặt phù hợp.';
      const existingEmpty = resultsEl.firstElementChild && resultsEl.firstElementChild.classList.contains('settings-empty-search')
        ? resultsEl.firstElementChild
        : null;
      if (existingEmpty) {
        if (existingEmpty.textContent !== emptyTxt) existingEmpty.textContent = emptyTxt;
      } else {
        resultsEl.innerHTML = `<div class="settings-empty-search">${emptyTxt}</div>`;
      }
      return;
    }

    let surface = resultsEl.firstElementChild && resultsEl.firstElementChild.classList.contains('settings-section-surface')
      ? resultsEl.firstElementChild
      : null;
    if (forceRebuild || !surface) {
      resultsEl.innerHTML = '';
      surface = document.createElement('div');
      surface.className = 'settings-section-surface';
      matches.forEach(item => {
        const node = createSearchResultRow(item, lang);
        if (node) surface.appendChild(node);
      });
      resultsEl.appendChild(surface);
      return;
    }

    const existingMap = new Map();
    Array.from(surface.children).forEach(child => {
      const id = child.getAttribute('data-search-item-id');
      if (id) existingMap.set(id, child);
    });

    const desiredIds = new Set(matches.map(m => m.id));
    existingMap.forEach((node, id) => {
      if (!desiredIds.has(id) && node.parentNode === surface) {
        surface.removeChild(node);
        existingMap.delete(id);
      }
    });

    matches.forEach((item, idx) => {
      let rowNode = existingMap.get(item.id);
      if (!rowNode || rowNode.getAttribute('data-search-lang') !== lang) {
        const fresh = createSearchResultRow(item, lang);
        if (rowNode && rowNode.parentNode === surface) {
          surface.replaceChild(fresh, rowNode);
        }
        rowNode = fresh;
      } else if (item.toggleId) {
        const realEl = document.getElementById(item.toggleId);
        const mirror = rowNode.querySelector(`[data-search-toggle="${item.toggleId}"]`);
        if (realEl && mirror && mirror.checked !== !!realEl.checked) {
          mirror.checked = !!realEl.checked;
        }
      }
      const currentAtIdx = surface.children[idx] || null;
      if (rowNode && currentAtIdx !== rowNode) {
        surface.insertBefore(rowNode, currentAtIdx);
      }
    });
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

  function setTextIfChanged(el, nextText) {
    if (el && el.innerText !== nextText) el.innerText = nextText;
  }

  function refreshControlStates() {
    const eqChk = document.getElementById('toggle-eq-enabled');
    if (eqChk && typeof eqEnabled === 'boolean' && eqChk.checked !== !!eqEnabled) eqChk.checked = !!eqEnabled;

    const wordSyncChk = document.getElementById('toggle-word-sync');
    if (wordSyncChk && typeof isWordSyncEnabled === 'boolean' && wordSyncChk.checked !== !!isWordSyncEnabled) {
      wordSyncChk.checked = !!isWordSyncEnabled;
    }

    const eqVal = document.getElementById('set-eq-preset-val');
    if (eqVal) {
      const preset = (typeof savedEqPreset === 'string' && savedEqPreset)
        ? savedEqPreset
        : (typeof detectMatchingEqPreset === 'function' ? detectMatchingEqPreset(savedEqGains) : 'flat');
      const labels = { flat: 'Flat', bass: 'Bass', pop: 'Pop', rock: 'Rock', vocal: 'Vocal', custom: 'Tùy chỉnh' };
      setTextIfChanged(eqVal, labels[preset] || 'Tùy chỉnh');
    }

    const sleepValEl = document.getElementById('set-sleep-timer-val');
    if (sleepValEl && typeof sleepTimerType === 'string') {
      const sleepLabels = getLang() === 'en'
        ? { off: 'Off', '15': '15 min', '30': '30 min', '60': '60 min', eot: 'End of track' }
        : { off: 'Tắt', '15': '15 phút', '30': '30 phút', '60': '60 phút', eot: 'Hết bài' };
      setTextIfChanged(sleepValEl, sleepLabels[sleepTimerType] || 'Tắt');
    }

    const lrcSizeEl = document.getElementById('set-lrc-fontsize-val');
    if (lrcSizeEl && typeof currentFontSize === 'number') {
      setTextIfChanged(lrcSizeEl, `${currentFontSize}px`);
    }

    if (typeof applyLyricAnimSpeedUI === 'function') {
      applyLyricAnimSpeedUI(typeof lyricAnimSpeed === 'number' ? lyricAnimSpeed : 1.0);
    }

    const vinylCoverChk = document.getElementById('toggle-vinyl-cover-rotate');
    const wantVinylCoverRotate = typeof isVinylCoverRotateEnabled === 'boolean' ? !!isVinylCoverRotateEnabled : true;
    if (vinylCoverChk && vinylCoverChk.checked !== wantVinylCoverRotate) {
      vinylCoverChk.checked = wantVinylCoverRotate;
    }

    if (typeof applyYouTubeLyricsStyleUI === 'function') {
      applyYouTubeLyricsStyleUI();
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
        const nextPerfVal = mode === 'auto'
          ? (lang === 'en' ? `Auto (${tierNames[tier] || tier})` : `Tự động (${tierNames[tier] || tier})`)
          : (tierNames[mode] || mode);
        setTextIfChanged(perfValEl, nextPerfVal);
      }
      if (perfSubEl) {
        const hw = window.YMSPerf.getHardwareSummary();
        const nextPerfSub = lang === 'en'
          ? `${hw ? hw + ' · ' : ''}Active tier: ${tier.toUpperCase()}`
          : `${hw ? hw + ' · ' : ''}Mức đang chạy: ${tierNames[tier] || tier}`;
        setTextIfChanged(perfSubEl, nextPerfSub);
      }
    }

    const coverSlider = document.getElementById('cover-size-slider');
    const coverBadge = document.getElementById('cover-size-val-badge');
    if (typeof playerCoverSize === 'number') {
      if (coverSlider && parseInt(coverSlider.value, 10) !== playerCoverSize) coverSlider.value = playerCoverSize;
      setTextIfChanged(coverBadge, `${playerCoverSize}%`);
      if (typeof setSegmentedActive === 'function') setSegmentedActive('seg-cover-size-presets', playerCoverSize);
    }

    if (typeof setWaveformHeight === 'function' && typeof waveformHeight === 'number') {
      setWaveformHeight(waveformHeight, true);
    }

    if (typeof refreshBackgroundSettingsUI === 'function') {
      refreshBackgroundSettingsUI();
    }

    const diagChk = document.getElementById('toggle-diag-logger');
    if (diagChk) {
      const diagOn = !!(window.YMSDiag && typeof window.YMSDiag.isEnabled === 'function' && window.YMSDiag.isEnabled());
      if (diagChk.checked !== diagOn) diagChk.checked = diagOn;
    }

    if (activeGroup) {
      const titleEl = document.getElementById('settings-detail-title');
      setTextIfChanged(titleEl, getGroupTitle(activeGroup));
    }

    syncProgressiveSettingGroups();
  }

  function refreshSummaries() {
    const lang = getLang();
    const theme = safeGetStorage('yms_theme_mode', 'dark');
    const themeNames = { dark: lang === 'en' ? 'Dark' : 'Tối', amoled: 'AMOLED', light: lang === 'en' ? 'Light' : 'Sáng' };
    const themeValText = themeNames[theme] || theme;
    const layoutNames = { poweramp: 'Poweramp', 'half-vinyl': lang === 'en' ? 'Half Vinyl' : 'Nửa đĩa', vinyl: lang === 'en' ? 'Vinyl' : 'Đĩa tròn' };
    const appSum = document.getElementById('set-sum-appearance');
    if (appSum) {
      const bgModeMap = { static: lang === 'en' ? 'Static' : 'Tĩnh', gradient: 'Gradient', dynamic: 'Dynamic' };
      const bgTxt = bgModeMap[getActiveBgMode()] || 'Dynamic';
      setTextIfChanged(appSum, `${layoutNames[playerLayout] || playerLayout} · ${bgTxt}`);
    }
    setTextIfChanged(document.getElementById('set-val-appearance'), themeValText);

    // Audio & Visualizer group summary
    const vizStyle = (typeof visualizerStyle === 'string' && visualizerStyle) ? visualizerStyle : 'liquid';
    const vizMap = lang === 'en'
      ? { liquid: 'Liquid', bars: 'Bars', waveform: 'Wave' }
      : { liquid: 'Sóng lỏng', bars: 'Cột', waveform: 'Sóng nét' };
    const curPreset = (typeof savedEqPreset === 'string' && savedEqPreset)
      ? savedEqPreset
      : (typeof detectMatchingEqPreset === 'function' ? detectMatchingEqPreset(savedEqGains) : 'flat');
    const eqLabels = { flat: 'Flat', bass: 'Bass', pop: 'Pop', rock: 'Rock', vocal: 'Vocal', custom: lang === 'en' ? 'Custom' : 'Tùy chỉnh' };
    const eqOn = isEqFeatureEnabled();
    const eqShort = eqOn ? (eqLabels[curPreset] || 'Custom') : (lang === 'en' ? 'Off' : 'Tắt');
    setTextIfChanged(
      document.getElementById('set-sum-audio'),
      `${vizMap[vizStyle] || vizStyle} · ${eqOn ? `EQ ${eqShort}` : (lang === 'en' ? 'EQ Off' : 'EQ đang tắt')}`
    );
    setTextIfChanged(document.getElementById('set-val-audio'), eqShort);

    // Lyrics & PiP summary
    const lrcSum = document.getElementById('set-sum-lyrics');
    if (lrcSum) {
      const modeTxt = (typeof isLyricAnimEnabled === 'boolean' && isLyricAnimEnabled) ? 'Spotify Lyric' : (lang === 'en' ? 'Standard' : 'Lời thường');
      const spdVal = (typeof lyricAnimSpeed === 'number' && isFinite(lyricAnimSpeed)) ? Math.max(0.5, Math.min(2.0, Math.round(lyricAnimSpeed * 20) / 20)) : 1.0;
      const spdTag = Math.abs(spdVal - 1.0) > 0.01 ? ` · ${(Math.round(spdVal * 100) % 10 === 0 ? spdVal.toFixed(1) : spdVal.toFixed(2))}x` : '';
      const pipTxt = isSystemPipEnabled()
        ? (lang === 'en' ? 'PiP On' : 'PiP bật')
        : (lang === 'en' ? 'PiP Off' : 'PiP tắt');
      setTextIfChanged(lrcSum, `${modeTxt}${spdTag} · ${pipTxt}`);
    }
    setTextIfChanged(document.getElementById('set-val-lyrics'), `${currentFontSize || 20}px`);

    // Accounts & Music Sources summary + detail rows
    let ytAccConnected = false;
    let ytDisplay = '';
    let ytEmail = '';
    let ytPhoto = '';
    if (typeof YouTubeOAuthModule !== 'undefined' && typeof YouTubeOAuthModule.getState === 'function') {
      const st = YouTubeOAuthModule.getState();
      const prof = (typeof YouTubeAccountModule !== 'undefined' && typeof YouTubeAccountModule.getUserProfile === 'function') ? YouTubeAccountModule.getUserProfile() : null;
      ytAccConnected = !!(st.isConnected || st.hasPersistentSession);
      ytDisplay = (prof && prof.name) || st.userName || st.userEmail || '';
      ytEmail = (prof && prof.email) || st.userEmail || '';
      ytPhoto = (prof && (prof.picture || prof.avatar)) || '';
    }
    const cacheStats = (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getCacheStats === 'function')
      ? YouTubeEngine.getCacheStats()
      : { searchCount: 0, metaCount: 0, historyCount: 0 };

    const ytAccTitle = document.getElementById('set-yt-acc-title');
    const ytAccSub = document.getElementById('set-yt-acc-sub');
    const ytAccBtn = document.getElementById('btn-set-yt-account-action');
    const ytExtra = document.getElementById('set-yt-account-extra-actions');
    setTextIfChanged(ytAccTitle, ytAccConnected ? (ytDisplay || 'Đã kết nối Google') : 'Chưa kết nối Google');
    setTextIfChanged(ytAccSub, ytAccConnected ? (ytEmail || 'Phiên đồng bộ YouTube đang hoạt động') : 'Đăng nhập để đồng bộ Playlist và video đã thích');
    setTextIfChanged(ytAccBtn, ytAccConnected ? 'Làm mới' : 'Đăng nhập');
    const nextYtExtraDisplay = ytAccConnected ? 'flex' : 'none';
    if (ytExtra && ytExtra.style.display !== nextYtExtraDisplay) ytExtra.style.display = nextYtExtraDisplay;

    const ytQuotaSub = document.getElementById('set-yt-quota-sub');
    const ytRetryBtn = document.getElementById('btn-set-yt-retry-quota');
    if (ytQuotaSub) {
      if (isQuotaExceeded()) {
        setTextIfChanged(ytQuotaSub, 'API tạm hết quota — đang dùng cache & trình phát nhúng');
        if (ytRetryBtn && ytRetryBtn.style.display !== 'inline-flex') ytRetryBtn.style.display = 'inline-flex';
      } else if (ytRetryBtn && ytRetryBtn.style.display !== 'none') {
        ytRetryBtn.style.display = 'none';
      }
    }
    const ytCacheSub = document.getElementById('set-yt-cache-sub');
    setTextIfChanged(ytCacheSub, `${cacheStats.searchCount || 0} tìm kiếm · ${cacheStats.metaCount || 0} metadata video`);
    const ytHistSub = document.getElementById('set-yt-history-sub');
    setTextIfChanged(ytHistSub, `${cacheStats.historyCount || 0} từ khóa đã lưu`);

    const songCount = Array.isArray(allSongs) ? allSongs.length : 0;
    const libSub = document.getElementById('set-lib-stats-sub');
    setTextIfChanged(libSub, `${songCount} bài hát trong thư viện · Giữ nguyên playlist & metadata`);

    const sourcesSum = document.getElementById('set-sum-sources');
    if (sourcesSum) {
      const ytPart = ytAccConnected
        ? (ytDisplay || 'Google')
        : (lang === 'en' ? 'Google: Off' : 'Chưa đăng nhập');
      const libPart = songCount > 0
        ? (lang === 'en' ? `${songCount} tracks` : `${songCount} bài hát`)
        : (lang === 'en' ? 'No local tracks' : 'Chưa quét nhạc');
      setTextIfChanged(sourcesSum, `${ytPart} · ${libPart}`);
    }
    setTextIfChanged(
      document.getElementById('set-val-sources'),
      lang === 'en' ? `${songCount} songs` : `${songCount} bài`
    );

    // System summary
    const tierRaw = window.YMSPerf ? window.YMSPerf.getTier() : 'high';
    const tierLabelMap = lang === 'en'
      ? { low: 'Low', medium: 'Balanced', high: 'High' }
      : { low: 'Thấp', medium: 'Trung bình', high: 'Cao' };
    const tierDisplay = tierLabelMap[tierRaw] || tierRaw.toUpperCase();
    const sysSum = document.getElementById('set-sum-system');
    if (sysSum) {
      const langLabel = lang === 'en' ? 'English' : 'Tiếng Việt';
      const devSuffix = isDeveloperMode() ? ' · Dev' : '';
      setTextIfChanged(sysSum, `${langLabel} · ${tierDisplay} · v1.0${devSuffix}`);
    }
    setTextIfChanged(document.getElementById('set-val-system'), lang === 'en' ? 'EN' : 'VI');

    // Home Status Summary Card
    const statusName = document.getElementById('set-status-name');
    const statusMeta = document.getElementById('set-status-meta');
    const statusAvatar = document.getElementById('set-status-avatar');
    if (statusName) {
      setTextIfChanged(
        statusName,
        ytAccConnected ? (ytDisplay || 'Google Account') : (lang === 'en' ? 'Local Mode' : 'Chế độ cục bộ')
      );
    }
    if (statusMeta) {
      const countTxt = lang === 'en' ? `${songCount} tracks` : `${songCount} bài hát`;
      setTextIfChanged(statusMeta, `${themeValText} · ${tierDisplay} · ${countTxt}`);
    }
    if (statusAvatar) {
      const targetKey = ytAccConnected ? (ytPhoto ? `img:${ytPhoto}` : `init:${(ytDisplay || 'G').charAt(0).toUpperCase()}`) : 'guest';
      if (statusAvatar.dataset.avatarKey !== targetKey) {
        statusAvatar.dataset.avatarKey = targetKey;
        if (ytAccConnected && ytPhoto) {
          statusAvatar.innerHTML = `<img src="${escapeHtml(ytPhoto)}" referrerpolicy="no-referrer" alt="">`;
        } else if (ytAccConnected && ytDisplay) {
          statusAvatar.textContent = ytDisplay.trim().charAt(0).toUpperCase();
        } else {
          statusAvatar.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"></circle><path d="M5 20a7 7 0 0 1 14 0"></path></svg>';
        }
      }
    }

    // Home Quick Tiles (Player Layout, EQ, Visualizer)
    const curLayoutVal = (typeof playerLayout === 'string' && playerLayout) ? playerLayout : 'poweramp';
    const quickLayoutVal = document.getElementById('set-quick-layout-val');
    if (quickLayoutVal) setTextIfChanged(quickLayoutVal, layoutNames[curLayoutVal] || curLayoutVal);

    const quickEqBtn = document.getElementById('btn-set-quick-eq');
    const quickEqVal = document.getElementById('set-quick-eq-val');
    if (quickEqVal) setTextIfChanged(quickEqVal, eqShort);
    if (quickEqBtn) {
      quickEqBtn.classList.toggle('is-on', eqOn);
      quickEqBtn.setAttribute('aria-pressed', eqOn ? 'true' : 'false');
    }

    const quickVizVal = document.getElementById('set-quick-viz-val');
    if (quickVizVal) setTextIfChanged(quickVizVal, vizMap[vizStyle] || vizStyle);
  }

  function refreshAll() {
    refreshControlStates();
    refreshSummaries();
    if (currentQuery && currentQuery.trim()) {
      renderSearchResults();
    }
  }

  function toggleDeveloperMode() {
    const next = !isDeveloperMode();
    safeSetStorage(DEV_MODE_STORAGE_KEY, next ? 'true' : 'false');
    refreshAll();
    if (typeof showToast === 'function') {
      showToast(next ? 'Đã bật Chế độ nhà phát triển' : 'Đã tắt Chế độ nhà phát triển');
    }
    if (typeof vibrate === 'function') vibrate();
    if (next && activeGroup === 'system') {
      focusSettingRow('set-row-wv-bridge');
    }
    return next;
  }

  function bindDeveloperModeTrigger() {
    const versionRow = document.getElementById('set-row-version');
    if (!versionRow || versionRow.dataset.devTapBound === '1') return;
    versionRow.dataset.devTapBound = '1';

    const handleTap = () => {
      const now = Date.now();
      versionTapTimestamps = versionTapTimestamps.filter(ts => now - ts <= DEV_TAP_WINDOW_MS);
      versionTapTimestamps.push(now);
      if (versionTapTimestamps.length >= 5) {
        versionTapTimestamps = [];
        toggleDeveloperMode();
      }
    };

    versionRow.addEventListener('click', handleTap);
    versionRow.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleTap();
      }
    });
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
    cycleTheme,
    toggleQuickDynArt,
    toggleQuickNavLabels,
    openLayoutSheet,
    openQuickEq,
    openVizSheet,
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
    syncProgressiveSettingGroups,
    isDeveloperMode,
    bindDeveloperModeTrigger,
    refreshControlStates,
    refreshSummaries,
    refreshAll,
    handleBack
  };
})();

function initSettingsModule() {
  initWebViewSettingsDiagnostics();
  YMSSettings.bindDeveloperModeTrigger();
  YMSSettings.refreshAll();
  if (!window._ymsSegResizeBound) {
    window._ymsSegResizeBound = true;
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (typeof syncSegmentedThumbs === 'function') {
          const activePanel = document.querySelector('.settings-panel.active');
          if (activePanel) syncSegmentedThumbs(activePanel, true);
        }
      }, 120);
    }, { passive: true });
  }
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
window.syncProgressiveSettingGroups = YMSSettings.syncProgressiveSettingGroups;
window.YMSSettings = YMSSettings;
window.initSettingsModule = initSettingsModule;
