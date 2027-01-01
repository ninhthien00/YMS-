/* ==========================================================================
   YMS Core Utilities, State Registry, Safe Storage, Logging & Error Isolation
   - Zero LocalStorage persistence for OAuth tokens or secrets
   - Module-scoped logger & YMSSafeRun error boundary
   - Offline-ready i18n dictionary & shared UI helpers
   ========================================================================== */
(function (root) {
  'use strict';

  var LOG_BUFFER_MAX = 120;
  var logBuffer = [];

  var YMSLogger = {
    _push: function (level, moduleName, message, detail) {
      var entry = {
        ts: Date.now(),
        level: String(level || 'info'),
        module: String(moduleName || 'app'),
        message: String(message || ''),
        detail: detail ? (detail.message || String(detail)) : ''
      };
      logBuffer.push(entry);
      if (logBuffer.length > LOG_BUFFER_MAX) {
        logBuffer.shift();
      }
      return entry;
    },
    info: function (moduleName, message, detail) {
      var e = this._push('info', moduleName, message, detail);
      if (typeof console !== 'undefined' && console.info) {
        console.info('[YMS][' + e.module + '] ' + e.message, detail || '');
      }
    },
    warn: function (moduleName, message, detail) {
      var e = this._push('warn', moduleName, message, detail);
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[YMS][' + e.module + '] ' + e.message, detail || '');
      }
    },
    error: function (moduleName, message, err) {
      var e = this._push('error', moduleName, message, err);
      if (typeof console !== 'undefined' && console.error) {
        console.error('[YMS][' + e.module + '] ' + e.message, err || '');
      }
    },
    getLogs: function () {
      return logBuffer.slice();
    },
    clearLogs: function () {
      logBuffer.length = 0;
    }
  };

  function YMSSafeRun(moduleName, fn, fallbackValue) {
    try {
      return fn();
    } catch (err) {
      YMSLogger.error(moduleName, 'Unhandled execution error', err);
      return fallbackValue;
    }
  }

  var busListeners = new Map();
  var YMSBus = {
    on: function (eventName, cb) {
      if (!eventName || typeof cb !== 'function') return function () {};
      if (!busListeners.has(eventName)) busListeners.set(eventName, new Set());
      busListeners.get(eventName).add(cb);
      return function () { YMSBus.off(eventName, cb); };
    },
    off: function (eventName, cb) {
      var set = busListeners.get(eventName);
      if (set) set.delete(cb);
    },
    emit: function (eventName, payload) {
      var set = busListeners.get(eventName);
      if (!set) return;
      set.forEach(function (cb) {
        try { cb(payload); } catch (err) {
          YMSLogger.error('YMSBus', 'Listener failed for ' + eventName, err);
        }
      });
    }
  };

  /* Block storing sensitive auth tokens/secrets in LocalStorage */
  var SENSITIVE_STORAGE_KEY_RE = /(access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|code[_-]?verifier|oauth[_-]?token|bearer)/i;

  function isSensitiveStorageKey(key) {
    return SENSITIVE_STORAGE_KEY_RE.test(String(key || ''));
  }

  function safeGetStorage(key, fallback) {
    if (isSensitiveStorageKey(key)) return fallback;
    try {
      var val = localStorage.getItem(key);
      return val !== null && val !== undefined ? val : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function safeSetStorage(key, val) {
    if (isSensitiveStorageKey(key)) {
      YMSLogger.warn('StorageGuard', 'Blocked attempt to store sensitive key in localStorage: ' + key);
      return false;
    }
    try {
      localStorage.setItem(key, val);
      return true;
    } catch (e) {
      return false;
    }
  }

  function safeParseJson(raw, fallback) {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtTime(sec) {
    if (isNaN(sec) || sec < 0 || !isFinite(sec)) return '0:00';
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function sanitizeTitle(t) {
    return t
      ? String(t).replace(/\.(mp3|flac|wav|m4a|mp4|aac|ogg|opus|webm|wma)$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
      : 'Unknown';
  }

  function vibrate() {
    try { if (navigator.vibrate) navigator.vibrate(10); } catch (e) {}
  }

  var toastTimer = null;
  function showToast(msg) {
    var el = document.getElementById('android-toast');
    if (!el) return;
    el.innerText = String(msg || '');
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  var defaultSvgCover = (root.YMS_CONFIG && root.YMS_CONFIG.assets && root.YMS_CONFIG.assets.defaultCover)
    ? root.YMS_CONFIG.assets.defaultCover
    : './assets/images/default-cover.svg';

  function isDefaultCover(url) {
    if (!url) return true;
    var s = String(url);
    return s === defaultSvgCover || s.endsWith('/assets/images/default-cover.svg') || s.startsWith('data:image/svg');
  }

  var i18nDict = {
    vi: {
      player: 'Player', lyrics: 'Lời nhạc', library: 'Thư viện', settings: 'Cài đặt', youtube: 'YouTube',
      no_song: 'Chưa chọn bài hát', select_folder: 'Chọn nhạc từ Thư viện',
      ready: 'Sẵn sàng', playing: 'Đang phát', paused: 'Tạm dừng',
      songs: 'Bài hát', folders: 'Thư mục', artists: 'Nghệ sĩ', albums: 'Album',
      genres: 'Thể loại', playlists: 'Playlist',
      set_grp_appearance: 'Giao diện & Nền', set_grp_audio: 'Âm thanh & Sóng nhạc',
      set_grp_lyrics: 'Lời bài hát & PiP',
      set_grp_sources: 'Tài khoản & Nguồn nhạc', set_grp_system: 'Hệ thống & Sao lưu',
      set_quick_theme: 'Chủ đề', set_quick_dynart: 'Màu bìa', set_quick_navlabels: 'Nhãn tab',
      set_quick_layout: 'Kiểu Player', set_quick_eq: 'EQ', set_quick_viz: 'Visualizer',
      grp_player_ui: 'Giao diện & Trình phát', player_layout: 'Kiểu trình phát',
      cover_size: 'Kích thước ảnh cover',
      vinyl_cover_rotate: 'Xoay ảnh cover theo đĩa',
      vinyl_cover_rotate_sub: 'Đồng bộ tốc độ xoay của ảnh bìa, đĩa than và chữ chạy vòng',
      waveform_height: 'Chiều cao sóng nhạc',
      waveform_height_sub: 'Điều chỉnh độ cao hiển thị thanh sóng nhạc (60%–150%)',
      waveform_height_reset: 'Đặt lại',
      theme_mode: 'Chủ đề màu', blur_intensity: 'Cường độ Blur nền',
      dynamic_art: 'Đổi màu nền theo ảnh bìa',
      nav_show_labels: 'Hiển thị nhãn thanh tab',
      nav_show_labels_sub: 'Khi tắt sẽ ẩn chữ và phóng to icon cho gọn mắt',
      grp_bg_settings: 'Kiểu nền',
      bg_collapsible_sub: 'Tùy chỉnh phong cách và hiệu ứng nền Player',
      bg_advanced_btn: 'Cài đặt nâng cao cho nền',
      bg_sub_mode: 'Xem trước & Chế độ',
      bg_sub_effects: 'Màu sắc & Hiệu ứng',
      bg_sub_scope: 'Phạm vi & Khôi phục',
      bg_preview_player: 'Player', bg_preview_lists: 'Danh sách',
      bg_amoled_notice: 'Chế độ AMOLED đang bật — nền thuần đen #000000 được giữ nguyên.',
      bg_amoled_notice_grad: 'Chế độ AMOLED đang bật — Gradient & Dynamic Art hiển thị trên nền đen #000000.',
      bg_amoled_gradient: 'Dùng nền Gradient & Dynamic Art trong AMOLED',
      bg_amoled_gradient_sub: 'Cho phép hiển thị nền Gradient hoặc Dynamic Art trên nền thuần đen #000000 khi bật AMOLED',
      bg_mode: 'Kiểu nền (Background Mode)',
      bg_mode_sub: 'Chọn nền ảnh tĩnh, gradient tùy chỉnh hoặc nền động từ ảnh bìa',
      bg_mode_static: 'Nền tĩnh',
      bg_mode_gradient: 'Gradient',
      bg_mode_dynamic: 'Dynamic Art',
      dyn_bg_enable: 'Dynamic Album Artwork Background',
      dyn_bg_enable_sub: 'Trích xuất 4 màu chủ đạo chuyển động hữu cơ & crossfade mượt khi đổi bài',
      dyn_bg_speed: 'Animation Speed (Tốc độ nền động)',
      dyn_bg_speed_sub: 'Tốc độ chuyển động quỹ đạo của các vùng màu nền',
      dyn_bg_beat_sync: 'Chuyển động nền theo nhịp nhạc',
      dyn_bg_beat_sync_sub: 'Nền động phản ứng nhẹ theo nhịp bass trên màn hình phát (hiệu năng cao); tự trôi êm khi xem lời',
      dyn_bg_beat_sync_sub_auto_low: 'Đang dùng chế độ trôi chậm êm để ưu tiên độ mượt (sẽ tự bật theo nhịp khi chuyển lên hiệu năng cao)',
      dyn_bg_visibility: 'Mức độ hiển thị nền động',
      dyn_bg_visibility_sub: 'Điều chỉnh độ nổi bật của các lớp màu động so với nội dung',
      bg_gradient: 'Background Gradient', bg_gradient_sub: 'Cường độ lớp phủ màu gradient từ Không đến Tối đa',
      bg_none: 'Không', bg_max: 'Tối đa',
      bg_grad_color: 'Background Gradient Color', bg_grad_color_sub: 'Theo màu ảnh bìa hoặc chọn màu tùy chỉnh',
      bg_color_auto: 'Theo bìa',
      bg_grad_lists: 'Background Gradient For Lists', bg_grad_lists_sub: 'Áp dụng lớp màu gradient lên danh sách thư viện & YouTube',
      bg_blur: 'Background Blur', bg_blur_sub: 'Độ mờ ảnh nền phía sau trình phát',
      bg_intensity: 'Background Intensity', bg_intensity_sub: 'Độ sáng và mức hiển thị của ảnh nền',
      bg_saturation: 'Background Saturation', bg_saturation_sub: 'Độ bão hòa màu của ảnh nền',
      bg_scope: 'Background Scope',
      bg_advanced_title: 'Tùy chỉnh nâng cao',
      bg_advanced_sub: 'Độ sáng, bão hòa màu, danh sách và phạm vi',
      bg_restore_defaults: 'Restore Defaults', bg_restore_defaults_sub: 'Khôi phục toàn bộ cài đặt nền về mặc định',
      bg_restore_btn: 'Khôi phục',
      viz_style: 'Sóng âm & Visualizer', grp_audio_eq: 'Equalizer 10 dải',
      eq_title: 'Tùy chỉnh 10 dải tần', grp_lyrics_sys: 'Lời nhạc & Hệ thống',
      grp_lrc_display: 'Hiển thị lời bài hát',
      lrc_fontsize: 'Cỡ chữ lời bài hát',
      lrc_fontsize_sub: 'Điều chỉnh kích thước chữ hiển thị trong màn hình lời',
      auto_trans: 'Dịch lời sang tiếng Việt',
      auto_trans_sub: 'Hiển thị dòng dịch song song bên dưới lời gốc cho bài hát ngoại',
      grp_lrc_motion: 'Hiệu ứng & Chuyển động',
      lyric_anim: 'Chế độ Spotify Lyric',
      lyric_anim_sub: 'Làm nổi dòng hiện tại, làm dịu ngữ cảnh và cuộn mượt theo nhịp',
      lyric_anim_speed: 'Tốc độ animation lời',
      lyric_anim_speed_sub: 'Điều chỉnh tốc độ chuyển dòng và độ mượt của hiệu ứng',
      word_sync: 'Đồng bộ từng từ (Word-by-Word)',
      word_sync_sub: 'Tô sáng từng từ theo thời gian thực khi lời có mốc chi tiết',
      grp_yt_player_lyrics: 'Lyric YouTube',
      yt_lrc_collapsible_sub: 'Tùy chỉnh cách hiển thị và hiệu ứng lời nhạc',
      yt_lrc_advanced_btn: 'Cài đặt nâng cao cho Lyric YouTube',
      yt_lrc_sub_display: 'Hiển thị & Kiểu chữ',
      yt_lrc_sub_position: 'Vị trí hiển thị',
      yt_lrc_align: 'Căn chỉnh nội dung',
      yt_lrc_align_sub: 'Căn lề khối lời hiện tại và câu tiếp theo bên dưới video',
      yt_lrc_offset: 'Vị trí theo chiều ngang (Ox)',
      yt_lrc_offset_sub: 'Dịch chuyển khối lời nhạc sang trái hoặc phải dưới video',
      yt_lrc_offset_y: 'Vị trí theo chiều dọc (Oy)',
      yt_lrc_offset_y_sub: 'Dịch chuyển khối lời nhạc lên hoặc xuống dưới video',
      yt_lrc_fontsize: 'Kích thước font chữ',
      yt_lrc_fontsize_sub: 'Cỡ chữ lời bài hát hiển thị bên dưới video YouTube',
      language: 'Ngôn ngữ', sleep_timer: 'Hẹn giờ tắt nhạc',
      perf_mode: 'Hiệu năng thích ứng',
      grp_floating_pip: 'System PiP', fpip_enable: 'Chế độ cửa sổ nổi',
      fpip_enable_sub: 'Bong bóng nổi kèm lời bài hát khi thoát khỏi ứng dụng',
      fpip_default_state: 'Trạng thái mặc định',
      fpip_default_state_sub: 'Kích thước hiển thị ban đầu khi bật cửa sổ nổi',
      fpip_show_lyrics: 'Hiển thị lời bài hát',
      fpip_show_lyrics_sub: 'Hiện 1 dòng lời chạy ngang trong cửa sổ PiP nhạc local',
      fpip_lyrics_anim: 'Hiệu ứng lời nổi',
      fpip_lyrics_anim_sub: 'Chuyển dòng mượt mà trên cửa sổ nổi',
      fpip_anim_style: 'Kiểu hiệu ứng chữ',
      fpip_anim_style_sub: 'Chọn kiểu chuyển tiếp khi đổi sang câu lời tiếp theo',
      fpip_auto_snap: 'Tự bám cạnh màn hình',
      fpip_auto_snap_sub: 'Tự hít vào mép màn hình khi thả bong bóng',
      fpip_restore_state: 'Khôi phục trạng thái phát',
      fpip_restore_state_sub: 'Giữ lại màn hình và tiến trình khi quay lại ứng dụng',
      fpip_system_pip: 'Thu nhỏ cửa sổ (PiP)',
      fpip_system_pip_sub: 'Tự thu nhỏ khi rời ứng dụng; dùng khung và nút gốc của Android',
      fpip_perm_setup_title: 'Quyền hệ thống',
      fpip_check_all: 'Kiểm tra', fpip_recheck: 'Làm mới',
      fpip_coloros_guide: 'Hướng dẫn',
      pm_favorite: 'Yêu thích', pm_add_playlist: 'Thêm Playlist', pm_queue: 'Hàng đợi',
      pm_repeat: 'Lặp lại', pm_shuffle: 'Trộn bài', pm_eq: 'Equalizer'
    },
    en: {
      player: 'Player', lyrics: 'Lyrics', library: 'Library', settings: 'Settings', youtube: 'YouTube',
      no_song: 'No song selected', select_folder: 'Select music from Library',
      ready: 'Ready', playing: 'Playing', paused: 'Paused',
      songs: 'Songs', folders: 'Folders', artists: 'Artists', albums: 'Albums',
      genres: 'Genres', playlists: 'Playlists',
      set_grp_appearance: 'Appearance & Backdrop', set_grp_audio: 'Audio & Visualizer',
      set_grp_lyrics: 'Lyrics & PiP',
      set_grp_sources: 'Accounts & Sources', set_grp_system: 'System & Backup',
      set_quick_theme: 'Theme', set_quick_dynart: 'Art Tint', set_quick_navlabels: 'Tab Labels',
      set_quick_layout: 'Player Style', set_quick_eq: 'EQ', set_quick_viz: 'Visualizer',
      grp_player_ui: 'Display & Appearance', player_layout: 'Player Layout',
      cover_size: 'Cover Art Size',
      vinyl_cover_rotate: 'Rotate Cover with Vinyl',
      vinyl_cover_rotate_sub: 'Sync rotation speed across album art, vinyl disc, and circular text',
      waveform_height: 'Waveform Height',
      waveform_height_sub: 'Adjust waveform bar height on the player (60%–150%)',
      waveform_height_reset: 'Reset',
      theme_mode: 'Theme Mode', blur_intensity: 'Backdrop Blur Intensity',
      dynamic_art: 'Dynamic cover backdrop',
      nav_show_labels: 'Show Tab Bar Labels',
      nav_show_labels_sub: 'Hides text and enlarges icons for a cleaner bar',
      grp_bg_settings: 'Background Style',
      bg_collapsible_sub: 'Customize player background style and effects',
      bg_advanced_btn: 'Advanced background settings',
      bg_sub_mode: 'Preview & Mode',
      bg_sub_effects: 'Color & Effects',
      bg_sub_scope: 'Scope & Reset',
      bg_preview_player: 'Player', bg_preview_lists: 'Lists',
      bg_amoled_notice: 'AMOLED Mode active — pure #000000 black background is preserved.',
      bg_amoled_notice_grad: 'AMOLED Mode active — Gradient & Dynamic Art are enabled over pure #000000 black.',
      bg_amoled_gradient: 'Gradient & Dynamic Art in AMOLED',
      bg_amoled_gradient_sub: 'Allow Gradient or Dynamic Art backgrounds over pure #000000 OLED black in AMOLED mode',
      bg_mode: 'Background Mode',
      bg_mode_sub: 'Choose static artwork, custom gradient, or animated dynamic artwork',
      bg_mode_static: 'Static',
      bg_mode_gradient: 'Gradient',
      bg_mode_dynamic: 'Dynamic Art',
      dyn_bg_enable: 'Dynamic Album Artwork Background',
      dyn_bg_enable_sub: 'Extracts 4 dominant artwork colors with organic drift & crossfade',
      dyn_bg_speed: 'Animation Speed',
      dyn_bg_speed_sub: 'Orbital motion speed of animated artwork color regions',
      dyn_bg_beat_sync: 'Beat-Reactive Background Motion',
      dyn_bg_beat_sync_sub: 'Gently pulses with bass on the Player screen (High performance); drifts calmly on Lyrics',
      dyn_bg_beat_sync_sub_auto_low: 'Using calm slow drift for smoothness (auto-enables beat pulse on High performance)',
      dyn_bg_visibility: 'Dynamic Background Visibility',
      dyn_bg_visibility_sub: 'Balance dynamic color presence without overpowering foreground UI',
      bg_gradient: 'Background Gradient', bg_gradient_sub: 'Overlay gradient strength from None to Max',
      bg_none: 'None', bg_max: 'Max',
      bg_grad_color: 'Background Gradient Color', bg_grad_color_sub: 'Follow cover artwork or pick a custom color',
      bg_color_auto: 'Auto',
      bg_grad_lists: 'Background Gradient For Lists', bg_grad_lists_sub: 'Apply gradient overlay to Library & YouTube lists',
      bg_blur: 'Background Blur', bg_blur_sub: 'Backdrop blur radius behind the player',
      bg_intensity: 'Background Intensity', bg_intensity_sub: 'Brightness and visibility of background artwork',
      bg_saturation: 'Background Saturation', bg_saturation_sub: 'Color saturation of background artwork',
      bg_scope: 'Background Scope',
      bg_advanced_title: 'Advanced Settings',
      bg_advanced_sub: 'Brightness, saturation, lists & scope',
      bg_restore_defaults: 'Restore Defaults', bg_restore_defaults_sub: 'Reset all background settings to defaults',
      bg_restore_btn: 'Restore',
      viz_style: 'Visualizer Style', grp_audio_eq: '10-Band Equalizer',
      eq_title: '10-Band Faders', grp_lyrics_sys: 'Lyrics & System',
      grp_lrc_display: 'Lyrics Display',
      lrc_fontsize: 'Lyrics Font Size',
      lrc_fontsize_sub: 'Adjust text size shown in the Lyrics screen',
      auto_trans: 'Translate lyrics to Vietnamese',
      auto_trans_sub: 'Show translated lines below original lyrics for foreign songs',
      grp_lrc_motion: 'Effects & Motion',
      lyric_anim: 'Spotify Lyric Mode',
      lyric_anim_sub: 'Highlight active line, soften context, and scroll smoothly',
      lyric_anim_speed: 'Lyrics Animation Speed',
      lyric_anim_speed_sub: 'Adjust line transition speed and animation smoothness',
      word_sync: 'Word-by-Word Sync',
      word_sync_sub: 'Highlight individual words in real time when timed lyrics exist',
      grp_yt_player_lyrics: 'YouTube Lyrics',
      yt_lrc_collapsible_sub: 'Customize lyric display and effects',
      yt_lrc_advanced_btn: 'Advanced YouTube Lyrics settings',
      yt_lrc_sub_display: 'Display & Typography',
      yt_lrc_sub_position: 'Display Position',
      yt_lrc_align: 'Content Alignment',
      yt_lrc_align_sub: 'Align current and next lyric lines directly beneath the video',
      yt_lrc_offset: 'Horizontal Position (X-Axis)',
      yt_lrc_offset_sub: 'Shift the lyrics block left or right below the video',
      yt_lrc_offset_y: 'Vertical Position (Y-Axis)',
      yt_lrc_offset_y_sub: 'Shift the lyrics block up or down below the video',
      yt_lrc_fontsize: 'Font Size',
      yt_lrc_fontsize_sub: 'Text size for lyrics shown directly beneath YouTube video',
      language: 'Language', sleep_timer: 'Sleep Timer',
      perf_mode: 'Adaptive Performance',
      grp_floating_pip: 'System PiP', fpip_enable: 'Floating Window Mode',
      fpip_enable_sub: 'Floating bubble with synchronized lyrics outside the app',
      fpip_default_state: 'Default State',
      fpip_default_state_sub: 'Initial window size when opening the floating bubble',
      fpip_show_lyrics: 'Show Lyrics',
      fpip_show_lyrics_sub: 'Show a single scrolling lyric line in local System PiP',
      fpip_lyrics_anim: 'Floating Lyrics Animation',
      fpip_lyrics_anim_sub: 'Smooth line transition inside the floating window',
      fpip_anim_style: 'Text Animation Style',
      fpip_anim_style_sub: 'Choose transition effect when advancing to the next line',
      fpip_auto_snap: 'Auto Snap to Edge',
      fpip_auto_snap_sub: 'Snap floating bubble neatly to screen edges on release',
      fpip_restore_state: 'Restore Playback State',
      fpip_restore_state_sub: 'Keep screen and playback progress when returning to the app',
      fpip_system_pip: 'Minimize Window (PiP)',
      fpip_system_pip_sub: 'Auto-minimize using native Android PiP frame and controls',
      fpip_perm_setup_title: 'System Permissions',
      fpip_check_all: 'Check', fpip_recheck: 'Refresh',
      fpip_coloros_guide: 'Guide',
      pm_favorite: 'Favorite', pm_add_playlist: 'Add Playlist', pm_queue: 'Queue',
      pm_repeat: 'Repeat', pm_shuffle: 'Shuffle', pm_eq: 'Equalizer'
    }
  };

  root.YMSLogger = YMSLogger;
  root.YMSSafeRun = YMSSafeRun;
  root.YMSBus = YMSBus;
  root.safeGetStorage = safeGetStorage;
  root.safeSetStorage = safeSetStorage;
  root.safeParseJson = safeParseJson;
  root.escapeHtml = escapeHtml;
  root.fmtTime = fmtTime;
  root.sanitizeTitle = sanitizeTitle;
  root.vibrate = vibrate;
  root.showToast = showToast;
  root.defaultSvgCover = defaultSvgCover;
  root.isDefaultCover = isDefaultCover;
  root.i18nDict = i18nDict;

  /* Purge any legacy cached lyrics from localStorage to keep prefs lightweight */
  try {
    localStorage.removeItem('yms_lrc_cache');
    localStorage.removeItem('yms_trans_cache');
  } catch (e) {}

  /* Shared mutable runtime state across modular scripts */
  root.currentLang = safeGetStorage('yms_lang', 'vi');
  root.allSongs = [];
  root.sessionFileMap = new Map();
  root.auxFilesMap = new Map();
  root.folderCoverMap = new Map();
  root.curIndex = -1;
  root.selectedSheetSongIdx = -1;
  root.lrcData = [];
  root.ymsLyricsLoadState = 'idle';
  root.ymsLyricsOwnerToken = 0;
  root.isImporting = false;
  root.isTranslationEnabled = safeGetStorage('yms_trans_enabled', 'true') !== 'false';
  root.currentLibCategory = 'songs';

  root.isShuffle = safeGetStorage('yms_shuffle', 'false') === 'true';
  var repParsed = parseInt(safeGetStorage('yms_repeat', '0'), 10);
  root.repeatMode = [0, 1, 2].includes(repParsed) ? repParsed : 0;
  root.playbackToken = 0;
  root.pendingLocalAutoSkipTimer = null;
  root.pendingYtAutoSkipTimer = null;
  root.isSeekScrubbing = false;
  root.pendingRestoreSeek = null;

  root.activeLyricsAbortCtrl = null;
  root.activeTranslateAbortCtrl = null;

  root.favorites = new Set(safeParseJson(safeGetStorage('yms_favs', '[]'), []));
  root.customMetaDb = safeParseJson(safeGetStorage('yms_custom_meta', '{}'), {});

  root.isDynamicArtEnabled = safeGetStorage('yms_dynamic_art', 'true') !== 'false';
  root.isVinylCoverRotateEnabled = safeGetStorage('yms_vinyl_cover_rotate', 'true') !== 'false';
  root.navShowLabels = safeGetStorage('yms_nav_show_labels', 'true') !== 'false';
  root.setNavShowLabels = function (enabled, skipPersist) {
    var show = !!enabled;
    root.navShowLabels = show;
    if (!skipPersist) safeSetStorage('yms_nav_show_labels', show ? 'true' : 'false');
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('nav-hide-labels', !show);
    }
    var tog = (typeof document !== 'undefined') ? document.getElementById('toggle-nav-labels') : null;
    if (tog && tog.checked !== show) tog.checked = show;
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshSummaries === 'function') {
      root.YMSSettings.refreshSummaries();
    }
  };
  root.isLyricAnimEnabled = safeGetStorage('yms_lyric_anim', 'true') !== 'false';
  var parsedAnimSpeed = parseFloat(safeGetStorage('yms_lrc_anim_speed', '1'));
  root.lyricAnimSpeed = isFinite(parsedAnimSpeed)
    ? Math.max(0.5, Math.min(2.0, Math.round(parsedAnimSpeed * 20) / 20))
    : 1.0;
  var savedYtAlign = safeGetStorage('yms_yt_lrc_align', 'center');
  root.ytLyricsAlign = (savedYtAlign === 'left' || savedYtAlign === 'right') ? savedYtAlign : 'center';
  var parsedYtOffsetX = parseInt(safeGetStorage('yms_yt_lrc_offset_x', '0'), 10);
  root.ytLyricsOffsetX = isFinite(parsedYtOffsetX) ? Math.max(-60, Math.min(60, parsedYtOffsetX)) : 0;
  var parsedYtOffsetY = parseInt(safeGetStorage('yms_yt_lrc_offset_y', '0'), 10);
  root.ytLyricsOffsetY = isFinite(parsedYtOffsetY) ? Math.max(-60, Math.min(60, parsedYtOffsetY)) : 0;
  var parsedYtFontSize = parseInt(safeGetStorage('yms_yt_lrc_fontsize', '16'), 10);
  root.ytLyricsFontSize = isFinite(parsedYtFontSize) ? Math.max(12, Math.min(24, parsedYtFontSize)) : 16;
  root.playerLayout = safeGetStorage('yms_player_layout', 'poweramp');
  root.savedLocalLayout = root.playerLayout;
  root.visualizerStyle = safeGetStorage('yms_viz_style', 'liquid');
  if (root.visualizerStyle === 'circular' || root.visualizerStyle === 'neon_pulse') {
    root.visualizerStyle = 'liquid';
    safeSetStorage('yms_viz_style', 'liquid');
  }
  var BG_SETTINGS_DEFAULTS = Object.freeze({
    bgMode: 'dynamic',
    dynBgSpeed: 1.0,
    dynBgBeatSync: true,
    dynBgVisibility: 56,
    bgGradIntensity: 32,
    bgGradColorMode: 'auto',
    bgGradColor: '#3c455c',
    bgGradForLists: false,
    amoledGradientEnabled: false,
    blurIntensity: 56,
    bgIntensity: 36,
    bgSaturation: 105,
    bgScope: 'all'
  });
  root.BG_SETTINGS_DEFAULTS = BG_SETTINGS_DEFAULTS;

  var parsedFontSize = parseInt(safeGetStorage('yms_lrc_fontsize', '20'), 10);
  root.currentFontSize = isFinite(parsedFontSize) ? parsedFontSize : 20;
  var savedBgMode = safeGetStorage('yms_bg_mode', BG_SETTINGS_DEFAULTS.bgMode);
  root.bgMode = ['static', 'gradient', 'dynamic'].indexOf(savedBgMode) !== -1
    ? savedBgMode
    : BG_SETTINGS_DEFAULTS.bgMode;
  var savedNonDynBgMode = safeGetStorage('yms_bg_non_dyn_mode', 'gradient');
  root.lastNonDynBgMode = (savedNonDynBgMode === 'static' || savedNonDynBgMode === 'gradient') ? savedNonDynBgMode : 'gradient';
  var parsedDynBgSpeed = parseFloat(safeGetStorage('yms_dyn_bg_speed', String(BG_SETTINGS_DEFAULTS.dynBgSpeed)));
  root.dynBgSpeed = isFinite(parsedDynBgSpeed)
    ? Math.max(0.4, Math.min(2.0, Math.round(parsedDynBgSpeed * 20) / 20))
    : BG_SETTINGS_DEFAULTS.dynBgSpeed;
  var savedDynBgBeatSync = safeGetStorage('yms_dyn_bg_beat_sync', BG_SETTINGS_DEFAULTS.dynBgBeatSync ? 'true' : 'false');
  root.dynBgBeatSync = savedDynBgBeatSync !== 'false';
  var parsedDynBgVis = parseInt(safeGetStorage('yms_dyn_bg_visibility', String(BG_SETTINGS_DEFAULTS.dynBgVisibility)), 10);
  root.dynBgVisibility = isFinite(parsedDynBgVis)
    ? Math.max(20, Math.min(100, parsedDynBgVis))
    : BG_SETTINGS_DEFAULTS.dynBgVisibility;
  var parsedBlur = parseInt(safeGetStorage('yms_blur_intensity', String(BG_SETTINGS_DEFAULTS.blurIntensity)), 10);
  root.blurIntensity = isFinite(parsedBlur) ? Math.max(0, Math.min(90, parsedBlur)) : BG_SETTINGS_DEFAULTS.blurIntensity;
  var parsedBgGrad = parseInt(safeGetStorage('yms_bg_grad_intensity', String(BG_SETTINGS_DEFAULTS.bgGradIntensity)), 10);
  root.bgGradIntensity = isFinite(parsedBgGrad) ? Math.max(0, Math.min(100, parsedBgGrad)) : BG_SETTINGS_DEFAULTS.bgGradIntensity;
  var savedBgColorMode = safeGetStorage('yms_bg_grad_color_mode', BG_SETTINGS_DEFAULTS.bgGradColorMode);
  root.bgGradColorMode = (savedBgColorMode === 'custom') ? 'custom' : 'auto';
  var savedBgColor = String(safeGetStorage('yms_bg_grad_color', BG_SETTINGS_DEFAULTS.bgGradColor) || '').trim();
  root.bgGradColor = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(savedBgColor) ? savedBgColor.toLowerCase() : BG_SETTINGS_DEFAULTS.bgGradColor;
  root.bgGradForLists = safeGetStorage('yms_bg_grad_lists', 'false') === 'true';
  root.amoledGradientEnabled = safeGetStorage('yms_amoled_gradient', 'false') === 'true';
  var parsedBgIntensity = parseInt(safeGetStorage('yms_bg_intensity', String(BG_SETTINGS_DEFAULTS.bgIntensity)), 10);
  root.bgIntensity = isFinite(parsedBgIntensity) ? Math.max(0, Math.min(100, parsedBgIntensity)) : BG_SETTINGS_DEFAULTS.bgIntensity;
  var parsedBgSat = parseInt(safeGetStorage('yms_bg_saturation', String(BG_SETTINGS_DEFAULTS.bgSaturation)), 10);
  root.bgSaturation = isFinite(parsedBgSat) ? Math.max(0, Math.min(250, parsedBgSat)) : BG_SETTINGS_DEFAULTS.bgSaturation;
  var savedBgScope = safeGetStorage('yms_bg_scope', BG_SETTINGS_DEFAULTS.bgScope);
  root.bgScope = ['player', 'player_lyrics', 'player_lists', 'all'].indexOf(savedBgScope) !== -1
    ? savedBgScope
    : BG_SETTINGS_DEFAULTS.bgScope;

  var parsedCoverSize = parseInt(safeGetStorage('yms_cover_size', '100'), 10);
  root.playerCoverSize = isFinite(parsedCoverSize) ? Math.max(70, Math.min(125, parsedCoverSize)) : 100;
  root.WAVEFORM_HEIGHT_DEFAULT = 100;
  var parsedWaveHeight = parseInt(safeGetStorage('yms_waveform_height', String(root.WAVEFORM_HEIGHT_DEFAULT)), 10);
  root.waveformHeight = isFinite(parsedWaveHeight)
    ? Math.max(60, Math.min(150, parsedWaveHeight))
    : root.WAVEFORM_HEIGHT_DEFAULT;
  root.sleepTimerId = null;
  root.sleepTimerType = 'off';
  var parsedOffset = parseFloat(safeGetStorage('yms_lrc_offset', '0'));
  root.lrcOffset = isFinite(parsedOffset) ? parsedOffset : 0;

  root.EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  root.EQ_LABELS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
  root.EQ_PRESETS = {
    flat:  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bass:  [7, 5.5, 4, 2, 0, 0, 0, 1, 2, 2.5],
    pop:   [-1, 1.5, 3, 4.5, 3.5, 1, -0.5, 1.5, 3, 3.5],
    rock:  [5, 4, 2.5, 0.5, -1.5, -1, 1.5, 3.5, 5, 5.5],
    vocal: [-2, -1.5, 0, 2, 4.5, 5, 4, 2.5, 1, 0]
  };
  var parsedGains = safeParseJson(safeGetStorage('yms_eq_gains_10', '[0,0,0,0,0,0,0,0,0,0]'), [0,0,0,0,0,0,0,0,0,0]);
  if (!Array.isArray(parsedGains) || parsedGains.length !== 10) parsedGains = [0,0,0,0,0,0,0,0,0,0];
  root.savedEqGains = parsedGains.map(function (v) {
    var n = Number(v);
    var safe = isFinite(n) ? n : 0;
    return Math.max(-12, Math.min(12, Math.round(safe * 2) / 2));
  });
  root.eqEnabled = safeGetStorage('yms_eq_enabled', 'true') !== 'false';
  root.savedEqPreset = safeGetStorage('yms_eq_preset', '');

  root.abortInFlightLyricsRequests = function () {
    if (root.activeLyricsAbortCtrl) {
      try { root.activeLyricsAbortCtrl.abort(); } catch (e) {}
      root.activeLyricsAbortCtrl = null;
    }
    if (root.activeTranslateAbortCtrl) {
      try { root.activeTranslateAbortCtrl.abort(); } catch (e) {}
      root.activeTranslateAbortCtrl = null;
    }
  };

  root.cancelPendingAutoSkipTimers = function () {
    if (root.pendingLocalAutoSkipTimer) { clearTimeout(root.pendingLocalAutoSkipTimer); root.pendingLocalAutoSkipTimer = null; }
    if (root.pendingYtAutoSkipTimer) { clearTimeout(root.pendingYtAutoSkipTimer); root.pendingYtAutoSkipTimer = null; }
  };

  root.getSongPrimaryKey = function (song) {
    if (!song || typeof song !== 'object') return '';
    return String(song.key || song.fileName || song.uri || '');
  };

  root.findLocalSongIndexByIdentity = function (songsList, criteria) {
    if (!Array.isArray(songsList) || !songsList.length || !criteria) return -1;
    var c = (typeof criteria === 'string') ? { key: criteria, fileName: criteria } : criteria;
    var key = c.key ? String(c.key) : '';
    var uri = c.uri ? String(c.uri) : '';
    var fileName = c.fileName ? String(c.fileName) : '';
    var allowMissing = !!c.allowMissing;
    var i, s;

    if (key) {
      for (i = 0; i < songsList.length; i++) {
        s = songsList[i];
        if (!s || (!allowMissing && s.missing)) continue;
        if (s.key && s.key === key) return i;
      }
    }
    if (uri) {
      for (i = 0; i < songsList.length; i++) {
        s = songsList[i];
        if (!s || (!allowMissing && s.missing)) continue;
        if (s.uri && s.uri === uri) return i;
      }
    }
    var targetFile = fileName || key;
    if (targetFile) {
      for (i = 0; i < songsList.length; i++) {
        s = songsList[i];
        if (!s || (!allowMissing && s.missing)) continue;
        if (s.fileName && s.fileName === targetFile) return i;
      }
    }
    return -1;
  };

  root.bumpPlaybackToken = function () {
    root.cancelPendingAutoSkipTimers();
    root.abortInFlightLyricsRequests();
    root.lrcData = [];
    root.ymsLyricsLoadState = 'loading';
    root.ymsLyricsTrackKey = '';
    var nextTok = ++root.playbackToken;
    root.ymsLyricsOwnerToken = nextTok;
    if (typeof root.YMSFloatingPiP !== 'undefined' && typeof root.YMSFloatingPiP.onTrackSwitched === 'function') {
      root.YMSFloatingPiP.onTrackSwitched();
    }
    return nextTok;
  };

  root._ymsActiveCoverState = { trackKey: '', src: '', quality: 0 };

  root.resetActivePlayerCoverState = function () {
    root._ymsActiveCoverState = { trackKey: '', src: '', quality: 0 };
  };

  root.applyActivePlayerCover = function (coverSrc, trackKey, opts) {
    var options = (opts && typeof opts === 'object') ? opts : {};
    var resolvedSrc = coverSrc ? String(coverSrc) : defaultSvgCover;
    var resolvedKey = trackKey ? String(trackKey) : '';
    var isDef = (typeof root.isDefaultCover === 'function') ? !!root.isDefaultCover(resolvedSrc) : (resolvedSrc === defaultSvgCover);
    var quality = typeof options.quality === 'number'
      ? options.quality
      : (isDef ? 0 : ((resolvedSrc.indexOf('data:image/') === 0 || resolvedSrc.indexOf('blob:') === 0) ? 2 : 1));
    var state = root._ymsActiveCoverState || (root._ymsActiveCoverState = { trackKey: '', src: '', quality: 0 });
    var sameTrack = !!(resolvedKey && state.trackKey && state.trackKey === resolvedKey);

    if (!options.force && sameTrack) {
      if (quality === 0 && state.quality > 0) return false;
      if (quality < state.quality && !options.allowDowngrade) return false;
      if (state.src === resolvedSrc) return false;
    }

    var artChanged = (state.src !== resolvedSrc) || (state.trackKey !== resolvedKey);
    state.trackKey = resolvedKey;
    state.src = resolvedSrc;
    state.quality = quality;

    var mainArt = root.artImg || (typeof document !== 'undefined' ? document.getElementById('art-img') : null);
    var miniArtEl = root.miniArt || (typeof document !== 'undefined' ? document.getElementById('mini-art') : null);
    var lrcArtEl = root.lrcHeaderArt || (typeof document !== 'undefined' ? document.getElementById('lrc-header-art') : null);

    if (mainArt && mainArt._ymsLastSrc !== resolvedSrc) {
      mainArt._ymsLastSrc = resolvedSrc;
      mainArt.src = resolvedSrc;
    }
    if (typeof root.setBackdropCover === 'function') {
      root.setBackdropCover(resolvedSrc);
    } else if (root.bgBlur && root.bgBlur._ymsLastSrc !== resolvedSrc) {
      root.bgBlur._ymsLastSrc = resolvedSrc;
      root.bgBlur.src = resolvedSrc;
    }
    if (miniArtEl && miniArtEl._ymsLastSrc !== resolvedSrc) {
      miniArtEl._ymsLastSrc = resolvedSrc;
      miniArtEl.src = resolvedSrc;
    }
    if (options.updateLyricsHeader !== false && lrcArtEl && lrcArtEl._ymsLastSrc !== resolvedSrc) {
      lrcArtEl._ymsLastSrc = resolvedSrc;
      lrcArtEl.src = resolvedSrc;
    }
    if (options.applyTheme !== false && artChanged && mainArt && typeof root.applyDynamicTheme === 'function') {
      root.applyDynamicTheme(mainArt, typeof options.token === 'number' ? options.token : root.playbackToken);
    }
    return artChanged;
  };

  root.updateLyricsHeaderInfo = function (titleText, artistText, coverSrc) {
    var tEl = document.getElementById('lrc-header-title');
    var aEl = document.getElementById('lrc-header-artist');
    var imgEl = document.getElementById('lrc-header-art');
    if (tEl && titleText !== undefined && tEl.textContent !== String(titleText)) {
      tEl.innerText = titleText;
    }
    if (aEl && artistText !== undefined && aEl.textContent !== String(artistText)) {
      aEl.innerText = artistText;
    }
    if (imgEl && coverSrc && imgEl._ymsLastSrc !== String(coverSrc)) {
      imgEl._ymsLastSrc = String(coverSrc);
      imgEl.src = coverSrc;
    }
  };

  function positionSegmentedThumb(box, instant) {
    if (!box) return;
    var activeBtn = box.querySelector('.seg-btn.active');
    var thumb = box.querySelector('.seg-active-thumb');
    if (!activeBtn) {
      if (thumb) {
        thumb.style.opacity = '0';
        thumb.classList.remove('is-ready');
      }
      box.classList.remove('has-sliding-thumb');
      return;
    }
    var boxRect = box.getBoundingClientRect();
    if (!boxRect.width || !activeBtn.offsetWidth) {
      return;
    }
    if (!thumb) {
      thumb = document.createElement('span');
      thumb.className = 'seg-active-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      box.insertBefore(thumb, box.firstChild);
    }
    var btnLeft = activeBtn.offsetLeft;
    var btnWidth = activeBtn.offsetWidth;
    if (instant || !thumb.classList.contains('is-ready')) {
      thumb.style.transition = 'none';
      thumb.style.width = btnWidth + 'px';
      thumb.style.transform = 'translate3d(' + btnLeft + 'px, 0, 0)';
      thumb.classList.add('is-ready');
      box.classList.add('has-sliding-thumb');
      thumb.offsetWidth;
      thumb.style.transition = '';
    } else {
      box.classList.add('has-sliding-thumb');
      thumb.style.width = btnWidth + 'px';
      thumb.style.transform = 'translate3d(' + btnLeft + 'px, 0, 0)';
    }
  }

  root.syncSegmentedThumbs = function (scopeEl, instant) {
    var host = scopeEl && scopeEl.querySelectorAll ? scopeEl : document;
    var groups = host.querySelectorAll('.segmented-group');
    for (var i = 0; i < groups.length; i++) {
      positionSegmentedThumb(groups[i], !!instant);
    }
  };

  root.setSegmentedActive = function (containerId, val) {
    var box = document.getElementById(containerId);
    if (!box) return;
    var valStr = String(val);
    var btns = box.querySelectorAll('.seg-btn');
    for (var i = 0; i < btns.length; i++) {
      var btn = btns[i];
      var want = String(btn.dataset.val) === valStr;
      if (btn.classList.contains('active') !== want) {
        btn.classList.toggle('active', want);
      }
    }
    positionSegmentedThumb(box, false);
  };

  var lastAppliedBlurKey = '';
  root.setBlurIntensity = function (val, skipPersist) {
    var clamped = Math.max(0, Math.min(90, parseInt(val, 10) || 0));
    root.blurIntensity = clamped;
    if (!skipPersist) safeSetStorage('yms_blur_intensity', String(clamped));

    var perfProf = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function') ? root.YMSPerf.getProfile() : null;
    var capPx = perfProf ? perfProf.backdropBlurCapPx : 90;
    var effectiveBlur = Math.min(clamped, capPx);
    var forceUiBlur = !!(root.userPrefs && root.userPrefs.forceUiBlur) && !(perfProf && perfProf.batterySaver);
    var uiBlurDisabled = effectiveBlur === 0 || (!forceUiBlur && !!(perfProf && perfProf.uiBackdropFilter === 'none'));
    var tierName = perfProf ? perfProf.tier : 'high';
    var batterySaver = !!(perfProf && perfProf.batterySaver);
    var blurKey = clamped + ':' + effectiveBlur + ':' + (uiBlurDisabled ? 1 : 0) + ':' + tierName + ':' + (forceUiBlur ? 1 : 0) + ':' + (batterySaver ? 1 : 0);

    var slider = document.getElementById('blur-intensity-slider');
    var badge = document.getElementById('blur-val-badge');
    if (slider && parseInt(slider.value, 10) !== clamped) slider.value = clamped;
    if (badge) {
      var nextBadge = clamped === 0
        ? '0px (Tắt)'
        : (effectiveBlur < clamped ? effectiveBlur + 'px (Tối ưu)' : clamped + 'px');
      if (badge.innerText !== nextBadge) badge.innerText = nextBadge;
    }

    if (lastAppliedBlurKey !== blurKey) {
      var prevBlurEffective = root._lastEffectiveBlurPx;
      root._lastEffectiveBlurPx = effectiveBlur;
      lastAppliedBlurKey = blurKey;
      var scale = (1 + (effectiveBlur / 90) * 0.34).toFixed(3);
      var isWebView = typeof document !== 'undefined' && document.body && document.body.classList.contains('is-android-webview');
      var glowBlur = (!isWebView && !batterySaver && tierName === 'high') ? Math.min(12, Math.round(effectiveBlur * 0.25)) : 0;
      var powerampGlowBlur = (!isWebView && !batterySaver && tierName === 'high')
        ? (effectiveBlur === 0 ? 0 : Math.max(26, Math.min(46, Math.round(22 + effectiveBlur * 0.42))))
        : 0;
      var uiGlassBlur = uiBlurDisabled ? 0 : 16;
      // Feathered multi-stop radial orbs don't need an expensive fullscreen Gaussian pass on mid/low Android GPUs
      var dynOrbBlur = (effectiveBlur === 0 || batterySaver || isWebView || tierName !== 'high')
        ? 0
        : Math.max(10, Math.min(36, Math.round(effectiveBlur * 0.56)));

      var docRoot = document.documentElement;
      setRootCssVarIfChanged(docRoot, '--backdrop-blur', effectiveBlur + 'px');
      setRootCssVarIfChanged(docRoot, '--backdrop-scale', scale);
      setRootCssVarIfChanged(docRoot, '--art-glow-blur', glowBlur + 'px');
      setRootCssVarIfChanged(docRoot, '--poweramp-glow-blur', powerampGlowBlur + 'px');
      setRootCssVarIfChanged(docRoot, '--glass-ui-blur', uiGlassBlur + 'px');
      setRootCssVarIfChanged(docRoot, '--dyn-bg-blur', dynOrbBlur + 'px');

      var bgBlurEl = document.getElementById('bg-blur');
      if (bgBlurEl && bgBlurEl.classList.contains('no-blur') !== (effectiveBlur === 0)) {
        bgBlurEl.classList.toggle('no-blur', effectiveBlur === 0);
      }
      if (document.body && document.body.classList.contains('no-ui-blur') !== !!uiBlurDisabled) {
        document.body.classList.toggle('no-ui-blur', !!uiBlurDisabled);
      }
      if (prevBlurEffective !== effectiveBlur && root._lastRawBackdropCover && typeof root.setBackdropCover === 'function') {
        root.setBackdropCover(root._lastRawBackdropCover);
      }
    }
    root.setSegmentedActive('seg-blur-presets', clamped);
    if (typeof root.applyBackgroundSettingsToDOM === 'function') {
      root.applyBackgroundSettingsToDOM();
    }
  };

  function normalizeHexColor(val) {
    var raw = String(val || '').trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
    var shortMatch = raw.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
    if (shortMatch) {
      return '#' + shortMatch[1] + shortMatch[1] + shortMatch[2] + shortMatch[2] + shortMatch[3] + shortMatch[3];
    }
    return BG_SETTINGS_DEFAULTS.bgGradColor;
  }

  function hexToRgbTuple(hex) {
    var clean = normalizeHexColor(hex).slice(1);
    var r = parseInt(clean.slice(0, 2), 16);
    var g = parseInt(clean.slice(2, 4), 16);
    var b = parseInt(clean.slice(4, 6), 16);
    return r + ', ' + g + ', ' + b;
  }

  root.isTabInBackgroundScope = function (tabName, scopeOverride) {
    var scope = scopeOverride || root.bgScope || 'all';
    if (scope === 'all') return true;
    if (scope === 'player') return tabName === 'player';
    if (scope === 'player_lyrics') return tabName === 'player' || tabName === 'lyrics';
    if (scope === 'player_lists') return tabName === 'player' || tabName === 'folders' || tabName === 'youtube';
    return true;
  };

  root.getActiveTabName = function () {
    if (typeof document === 'undefined') return 'player';
    var b = document.body;
    if (b) {
      if (b.classList.contains('on-lyrics-tab')) return 'lyrics';
      if (b.classList.contains('on-folders-tab')) return 'folders';
      if (b.classList.contains('on-youtube-tab')) return 'youtube';
      if (b.classList.contains('on-settings-tab')) return 'settings';
      if (b.classList.contains('on-player-tab')) return 'player';
    }
    var active = document.querySelector('.tab-content.active');
    return active && active.id ? active.id.replace('tab-', '') : 'player';
  };

  var _dynBeatSmoothBass = 0;
  var _dynBeatSmoothMid = 0;
  var _dynBeatLastScale = 1;
  var _dynBeatLastBoost = 0;
  var _dynBeatStageEl = null;

  function getDynBeatStageEl() {
    if (_dynBeatStageEl && _dynBeatStageEl.isConnected) return _dynBeatStageEl;
    _dynBeatStageEl = (typeof document !== 'undefined') ? document.getElementById('dyn-bg-stage') : null;
    return _dynBeatStageEl;
  }

  function isDynBgBeatEligible() {
    if (typeof document === 'undefined' || !document.body) return false;
    var body = document.body;
    if ((root.bgMode || 'dynamic') !== 'dynamic') return false;
    if (!root.dynBgBeatSync) return false;
    if (document.hidden || body.classList.contains('yms-in-pip')) return false;
    var isAmoled = body.classList.contains('theme-amoled');
    if (isAmoled && !root.amoledGradientEnabled) return false;
    var tab = root.getActiveTabName();
    if (tab !== 'player') return false;
    var perfProf = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function') ? root.YMSPerf.getProfile() : null;
    if (perfProf) {
      if (perfProf.tier !== 'high' || perfProf.batterySaver || perfProf.reducedMotion) return false;
    } else if (body.classList.contains('yms-battery-saver') || body.classList.contains('yms-reduced-motion') || !body.classList.contains('perf-tier-high')) {
      return false;
    }
    return true;
  }

  function resetDynBgBeatVars() {
    if (_dynBeatLastScale !== 1 || _dynBeatLastBoost !== 0) {
      _dynBeatLastScale = 1;
      _dynBeatLastBoost = 0;
      _dynBeatSmoothBass = 0;
      _dynBeatSmoothMid = 0;
      var stage = getDynBeatStageEl();
      if (stage && stage.style) {
        stage.style.setProperty('--dyn-bg-beat-scale', '1');
        stage.style.setProperty('--dyn-bg-beat-boost', '0');
      }
    }
  }

  root.applyDynamicBgBeatEnergy = function (bass, mid, kick, isPlaying) {
    if (!isDynBgBeatEligible()) {
      resetDynBgBeatVars();
      return;
    }
    var b = isPlaying ? Math.max(0, Math.min(1, Number(bass) || 0)) : 0;
    var m = isPlaying ? Math.max(0, Math.min(1, Number(mid) || 0)) : 0;
    var k = isPlaying ? Math.max(0, Math.min(1, Number(kick) || 0)) : 0;
    var targetScale = 1 + Math.min(0.065, b * 0.045 + k * 0.025 + m * 0.012);
    var targetBoost = Math.min(0.14, b * 0.10 + k * 0.05);
    var ease = isPlaying ? 0.22 : 0.08;
    _dynBeatSmoothBass += (targetScale - _dynBeatSmoothBass - 1) * ease;
    var nextScale = 1 + _dynBeatSmoothBass;
    if (Math.abs(nextScale - 1) < 0.001) nextScale = 1;
    _dynBeatSmoothMid += (targetBoost - _dynBeatSmoothMid) * ease;
    var nextBoost = _dynBeatSmoothMid < 0.002 ? 0 : _dynBeatSmoothMid;
    if (Math.abs(nextScale - _dynBeatLastScale) > 0.002 || Math.abs(nextBoost - _dynBeatLastBoost) > 0.004 || (nextScale === 1 && _dynBeatLastScale !== 1)) {
      _dynBeatLastScale = nextScale;
      _dynBeatLastBoost = nextBoost;
      var stage = getDynBeatStageEl();
      if (stage && stage.style) {
        stage.style.setProperty('--dyn-bg-beat-scale', nextScale.toFixed(4));
        stage.style.setProperty('--dyn-bg-beat-boost', nextBoost.toFixed(3));
      }
    }
  };

  root.syncDynamicBgMotion = function (explicitPlaying) {
    if (typeof document === 'undefined') return;
    var body = document.body;
    var stage = getDynBeatStageEl();
    var speed = Math.max(0.4, Math.min(2.0, Number(root.dynBgSpeed) || 1.0));
    var isDynMode = (root.bgMode || 'dynamic') === 'dynamic';
    var isAmoled = !!(body && body.classList.contains('theme-amoled'));
    var amoledBlocked = isAmoled && !root.amoledGradientEnabled;
    var activeTab = root.getActiveTabName();
    var alwaysMoveTab = (activeTab === 'player' || activeTab === 'lyrics');
    var outOfScope = !!(body && body.classList.contains('bg-out-of-scope')) && !alwaysMoveTab;
    var docHidden = !!(document.hidden);
    var inPip = !!(body && body.classList.contains('yms-in-pip'));
    var perfProf = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function') ? root.YMSPerf.getProfile() : null;
    var reducedMotion = !!(perfProf ? perfProf.reducedMotion : (body && body.classList.contains('yms-reduced-motion')));
    var batterySaver = !!(perfProf ? perfProf.batterySaver : (body && body.classList.contains('yms-battery-saver')));
    var isPlayingNow = false;
    if (typeof explicitPlaying === 'boolean') {
      isPlayingNow = explicitPlaying;
    } else {
      var btnPrimary = document.getElementById('btn-play-primary');
      if (btnPrimary && btnPrimary.classList) {
        isPlayingNow = btnPrimary.classList.contains('is-playing');
      } else if (typeof root.sampleVisualizerBeatSource === 'function') {
        var beatSnap = root.sampleVisualizerBeatSource();
        isPlayingNow = !!(beatSnap && beatSnap.playing);
      }
    }
    // Battery saver intentionally keeps a calm slow drift alive instead of freezing the background.
    // When music is paused, halve the effective drift rate for a serene resting atmosphere.
    var shouldAnimate = isDynMode && !amoledBlocked && !outOfScope && !docHidden && !inPip && !reducedMotion;
    var beatActive = isDynBgBeatEligible();
    var baseSpeed = batterySaver ? Math.min(speed, 0.75) : speed;
    var effectiveSpeed = isPlayingNow ? baseSpeed : (baseSpeed * 0.5);

    if (body) {
      if (body.classList.contains('dyn-bg-paused') !== !shouldAnimate) {
        body.classList.toggle('dyn-bg-paused', !shouldAnimate);
      }
      if (body.classList.contains('dyn-bg-beat-active') !== beatActive) {
        body.classList.toggle('dyn-bg-beat-active', beatActive);
      }
    }
    if (!beatActive) {
      resetDynBgBeatVars();
    }
    if (!stage || typeof stage.querySelectorAll !== 'function') return;
    var meshes = stage.querySelectorAll('.dyn-mesh');
    for (var i = 0; i < meshes.length; i++) {
      var orb = meshes[i];
      if (typeof orb.getAnimations === 'function') {
        var anims = orb.getAnimations();
        for (var j = 0; j < anims.length; j++) {
          var anim = anims[j];
          if (Math.abs((anim.playbackRate || 1) - effectiveSpeed) > 0.01) {
            try { anim.playbackRate = effectiveSpeed; } catch (e) {}
          }
          if (shouldAnimate && anim.playState === 'paused') {
            try { anim.play(); } catch (e) {}
          } else if (!shouldAnimate && anim.playState === 'running') {
            try { anim.pause(); } catch (e) {}
          }
        }
      }
    }
  };

  var _rootCssVarCache = Object.create(null);
  function setRootCssVarIfChanged(docRoot, propName, nextVal) {
    if (!docRoot || !docRoot.style || !propName) return false;
    var valStr = String(nextVal);
    if (_rootCssVarCache[propName] === valStr) return false;
    _rootCssVarCache[propName] = valStr;
    docRoot.style.setProperty(propName, valStr);
    return true;
  }
  root.setRootCssVarIfChanged = setRootCssVarIfChanged;

  root.applyBackgroundSettingsToDOM = function () {
    if (typeof document === 'undefined') return;
    var docRoot = document.documentElement;
    var body = document.body;
    var mode = ['static', 'gradient', 'dynamic'].indexOf(root.bgMode) !== -1 ? root.bgMode : 'dynamic';
    var dynSpeed = Math.max(0.4, Math.min(2.0, Number(root.dynBgSpeed) || 1.0));
    var dynVis = Math.max(20, Math.min(100, parseInt(root.dynBgVisibility, 10) || 56));
    var gradInt = Math.max(0, Math.min(100, parseInt(root.bgGradIntensity, 10) || 0));
    var bgInt = Math.max(0, Math.min(100, parseInt(root.bgIntensity, 10) || 0));
    var bgSat = Math.max(0, Math.min(250, parseInt(root.bgSaturation, 10) || 0));
    var gradMode = root.bgGradColorMode === 'custom' ? 'custom' : 'auto';
    var gradHex = normalizeHexColor(root.bgGradColor);
    var scope = root.bgScope || 'all';
    var listsAllowedInScope = (scope === 'player_lists' || scope === 'all');
    var listsGradActive = !!(root.bgGradForLists && listsAllowedInScope);
    var activeTab = root.getActiveTabName();
    var inScope = root.isTabInBackgroundScope(activeTab, scope);

    var isAmoled = !!(body && body.classList.contains('theme-amoled'));
    var wantAmoledGrad = !!root.amoledGradientEnabled;

    if (docRoot && docRoot.style) {
      setRootCssVarIfChanged(docRoot, '--bg-grad-strength', (gradInt / 100).toFixed(3));
      if (gradMode === 'custom') {
        var rgbStr = hexToRgbTuple(gradHex);
        setRootCssVarIfChanged(docRoot, '--bg-grad-rgb', rgbStr);
        setRootCssVarIfChanged(docRoot, '--bg-grad-secondary-rgb', rgbStr);
      } else {
        var useArtworkGrad = !!(root.artworkPalette && Array.isArray(root.artworkPalette.primary) && (root.isDynamicArtEnabled || (isAmoled && wantAmoledGrad)));
        var autoPrimary = useArtworkGrad
          ? root.artworkPalette.primary.join(', ')
          : 'var(--primary-rgb)';
        var autoSecondary = (useArtworkGrad && Array.isArray(root.artworkPalette.secondary))
          ? root.artworkPalette.secondary.join(', ')
          : 'var(--cover-secondary-rgb, var(--primary-rgb))';
        setRootCssVarIfChanged(docRoot, '--bg-grad-rgb', autoPrimary);
        setRootCssVarIfChanged(docRoot, '--bg-grad-secondary-rgb', autoSecondary);
      }
      var intRatio = bgInt / 100;
      var imgOpacity = bgInt <= 0 ? '0' : Math.min(1, 0.25 + intRatio * 0.78).toFixed(3);
      var imgBrightness = (0.22 + intRatio * 0.56).toFixed(3);
      var dynVisRatio = dynVis / 100;
      var dynStageOpacity = bgInt <= 0
        ? '0'
        : Math.min(0.92, (0.26 + dynVisRatio * 0.62) * (0.48 + intRatio * 0.52)).toFixed(3);
      setRootCssVarIfChanged(docRoot, '--bg-intensity-ratio', intRatio.toFixed(3));
      setRootCssVarIfChanged(docRoot, '--bg-img-opacity', imgOpacity);
      setRootCssVarIfChanged(docRoot, '--bg-img-brightness', imgBrightness);
      setRootCssVarIfChanged(docRoot, '--bg-saturation', (bgSat / 100).toFixed(2));
      setRootCssVarIfChanged(docRoot, '--dyn-bg-speed', dynSpeed.toFixed(2));
      setRootCssVarIfChanged(docRoot, '--dyn-bg-visibility', dynVisRatio.toFixed(3));
      setRootCssVarIfChanged(docRoot, '--dyn-bg-opacity', dynStageOpacity);
    }

    if (body) {
      var modeClasses = ['static', 'gradient', 'dynamic'];
      for (var m = 0; m < modeClasses.length; m++) {
        var mCls = 'bg-mode-' + modeClasses[m];
        var wantMode = modeClasses[m] === mode;
        if (body.classList.contains(mCls) !== wantMode) {
          body.classList.toggle(mCls, wantMode);
        }
      }
      if (body.classList.contains('bg-grad-lists-enabled') !== listsGradActive) {
        body.classList.toggle('bg-grad-lists-enabled', listsGradActive);
      }
      if (body.classList.contains('amoled-gradient-enabled') !== wantAmoledGrad) {
        body.classList.toggle('amoled-gradient-enabled', wantAmoledGrad);
      }
      if (body.classList.contains('bg-out-of-scope') !== !inScope) {
        body.classList.toggle('bg-out-of-scope', !inScope);
      }
    }

    if (mode === 'dynamic' && typeof root.refreshDynamicBgSaturation === 'function') {
      root.refreshDynamicBgSaturation();
    }
    root.syncDynamicBgMotion();
    root.refreshBackgroundSettingsUI();
  };

  root.bgAdvancedExpanded = false;
  root.ytLyricsAdvancedExpanded = false;

  function setBgRowHidden(el, shouldHide) {
    if (!el) return;
    var hide = !!shouldHide;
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

  function syncCollapsibleCardState(cardId, bodyId, triggerId, expanded) {
    if (typeof document === 'undefined') return;
    var open = !!expanded;
    var card = document.getElementById(cardId);
    var body = document.getElementById(bodyId);
    var btn = document.getElementById(triggerId);
    if (card && card.classList.contains('is-expanded') !== open) {
      card.classList.toggle('is-expanded', open);
    }
    if (btn) {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (btn.classList.contains('is-expanded') !== open) {
        btn.classList.toggle('is-expanded', open);
      }
    }
    if (body) {
      body.setAttribute('aria-hidden', open ? 'false' : 'true');
      if (open) {
        body.removeAttribute('inert');
      } else {
        body.setAttribute('inert', '');
      }
    }
  }

  root.syncYtLyricsCollapsibleUI = function () {
    syncCollapsibleCardState(
      'yt-lrc-collapsible-card',
      'yt-lrc-advanced-group',
      'btn-yt-lrc-advanced-toggle',
      !!root.ytLyricsAdvancedExpanded
    );
  };

  root.toggleYtLyricsAdvanced = function (forceState) {
    var next = typeof forceState === 'boolean' ? forceState : !root.ytLyricsAdvancedExpanded;
    root.ytLyricsAdvancedExpanded = !!next;
    root.syncYtLyricsCollapsibleUI();
    if (next && typeof root.syncSegmentedThumbs === 'function') {
      setTimeout(function () {
        root.syncSegmentedThumbs(document.getElementById('yt-lrc-advanced-group'), true);
      }, 60);
    }
    if (typeof forceState !== 'boolean') vibrate();
  };

  root.toggleBgAdvanced = function (forceState) {
    var next = typeof forceState === 'boolean' ? forceState : !root.bgAdvancedExpanded;
    root.bgAdvancedExpanded = !!next;
    root.refreshBackgroundSettingsUI();
    if (next && typeof root.syncSegmentedThumbs === 'function') {
      setTimeout(function () {
        root.syncSegmentedThumbs(document.getElementById('bg-advanced-group'), true);
      }, 60);
    }
    if (typeof forceState !== 'boolean') vibrate();
  };

  root.refreshBackgroundSettingsUI = function () {
    if (typeof document === 'undefined') return;
    var lang = root.currentLang === 'en' ? 'en' : 'vi';
    var mode = ['static', 'gradient', 'dynamic'].indexOf(root.bgMode) !== -1 ? root.bgMode : 'dynamic';
    var isDynMode = (mode === 'dynamic');
    var isGradMode = (mode === 'gradient');
    var dynSpeed = Math.max(0.4, Math.min(2.0, Number(root.dynBgSpeed) || 1.0));
    var dynVis = Math.max(20, Math.min(100, parseInt(root.dynBgVisibility, 10) || 56));
    var gradInt = Math.max(0, Math.min(100, parseInt(root.bgGradIntensity, 10) || 0));
    var bgInt = Math.max(0, Math.min(100, parseInt(root.bgIntensity, 10) || 0));
    var bgSat = Math.max(0, Math.min(250, parseInt(root.bgSaturation, 10) || 0));
    var gradMode = root.bgGradColorMode === 'custom' ? 'custom' : 'auto';
    var gradHex = normalizeHexColor(root.bgGradColor);
    var scope = root.bgScope || 'all';
    var isAmoled = !!(document.body && document.body.classList.contains('theme-amoled'));
    var wantAmoledGrad = !!root.amoledGradientEnabled;
    var effectsActive = !isAmoled || wantAmoledGrad;

    root.setSegmentedActive('seg-bg-mode', mode);
    var dynBgToggle = document.getElementById('toggle-dynamic-bg');
    if (dynBgToggle && dynBgToggle.checked !== isDynMode) {
      dynBgToggle.checked = isDynMode;
    }

    var speedSlider = document.getElementById('dyn-bg-speed-slider');
    var speedBadge = document.getElementById('dyn-bg-speed-val-badge');
    if (speedSlider && Math.abs(parseFloat(speedSlider.value) - dynSpeed) > 0.01) {
      speedSlider.value = dynSpeed;
    }
    var speedLabel = (Math.round(dynSpeed * 100) % 10 === 0 ? dynSpeed.toFixed(1) : dynSpeed.toFixed(2)) + 'x';
    if (speedBadge && speedBadge.innerText !== speedLabel) speedBadge.innerText = speedLabel;
    root.setSegmentedActive('seg-dyn-bg-speed', dynSpeed === 1 ? '1' : (dynSpeed === 2 ? '2' : String(dynSpeed)));

    var beatToggle = document.getElementById('toggle-dyn-bg-beat-sync');
    if (beatToggle && beatToggle.checked !== !!root.dynBgBeatSync) {
      beatToggle.checked = !!root.dynBgBeatSync;
    }
    var beatSub = document.getElementById('dyn-bg-beat-sync-sub');
    if (beatSub) {
      var perfProfUi = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function') ? root.YMSPerf.getProfile() : null;
      var isHighReady = perfProfUi ? (perfProfUi.tier === 'high' && !perfProfUi.batterySaver && !perfProfUi.reducedMotion) : true;
      var subKey = (root.dynBgBeatSync && !isHighReady) ? 'dyn_bg_beat_sync_sub_auto_low' : 'dyn_bg_beat_sync_sub';
      var uiDict = (i18nDict && i18nDict[lang]) ? i18nDict[lang] : null;
      if (uiDict && uiDict[subKey] && beatSub.innerText !== uiDict[subKey]) {
        beatSub.innerText = uiDict[subKey];
      }
    }

    var visSlider = document.getElementById('dyn-bg-vis-slider');
    var visBadge = document.getElementById('dyn-bg-vis-val-badge');
    if (visSlider && parseInt(visSlider.value, 10) !== dynVis) visSlider.value = dynVis;
    if (visBadge && visBadge.innerText !== (dynVis + '%')) visBadge.innerText = dynVis + '%';

    var gradSlider = document.getElementById('bg-grad-slider');
    var gradBadge = document.getElementById('bg-grad-val-badge');
    if (gradSlider && parseInt(gradSlider.value, 10) !== gradInt) gradSlider.value = gradInt;
    if (gradBadge) {
      var gradTxt = gradInt === 0
        ? (lang === 'en' ? 'None (0%)' : 'Không (0%)')
        : (gradInt === 100 ? (lang === 'en' ? 'Max (100%)' : 'Tối đa (100%)') : gradInt + '%');
      if (gradBadge.innerText !== gradTxt) gradBadge.innerText = gradTxt;
    }
    root.setSegmentedActive('seg-bg-grad-presets', gradInt);

    var autoBtn = document.getElementById('btn-bg-grad-auto');
    if (autoBtn && autoBtn.classList.contains('active') !== (gradMode === 'auto')) {
      autoBtn.classList.toggle('active', gradMode === 'auto');
    }
    var colorPicker = document.getElementById('bg-grad-color-picker');
    var colorDot = document.getElementById('bg-grad-color-dot');
    var colorBadge = document.getElementById('bg-grad-color-badge');
    if (colorPicker && colorPicker.value.toLowerCase() !== gradHex) colorPicker.value = gradHex;
    if (colorDot && colorDot.style.backgroundColor !== gradHex) colorDot.style.backgroundColor = gradHex;
    if (colorBadge) {
      var colTxt = gradMode === 'auto' ? (lang === 'en' ? 'Auto' : 'Tự động') : gradHex.toUpperCase();
      if (colorBadge.innerText !== colTxt) colorBadge.innerText = colTxt;
    }
    document.querySelectorAll('#bg-grad-color-swatches .bg-swatch-btn').forEach(function (btn) {
      var sw = normalizeHexColor(btn.getAttribute('data-color') || '');
      var active = (gradMode === 'custom' && sw === gradHex);
      if (btn.classList.contains('active') !== active) btn.classList.toggle('active', active);
    });

    var listsToggle = document.getElementById('toggle-bg-grad-lists');
    if (listsToggle && listsToggle.checked !== !!root.bgGradForLists) {
      listsToggle.checked = !!root.bgGradForLists;
    }

    var intSlider = document.getElementById('bg-intensity-slider');
    var intBadge = document.getElementById('bg-intensity-val-badge');
    if (intSlider && parseInt(intSlider.value, 10) !== bgInt) intSlider.value = bgInt;
    if (intBadge && intBadge.innerText !== (bgInt + '%')) intBadge.innerText = bgInt + '%';

    var satSlider = document.getElementById('bg-saturation-slider');
    var satBadge = document.getElementById('bg-saturation-val-badge');
    if (satSlider && parseInt(satSlider.value, 10) !== bgSat) satSlider.value = bgSat;
    if (satBadge && satBadge.innerText !== (bgSat + '%')) satBadge.innerText = bgSat + '%';

    root.setSegmentedActive('seg-bg-scope', scope);
    var scopeSub = document.getElementById('set-bg-scope-sub');
    if (scopeSub) {
      var scopeDescMap = lang === 'en'
        ? {
            player: 'Applied on Player screen only',
            player_lyrics: 'Applied on Player and Lyrics screens',
            player_lists: 'Applied on Player and Library/YouTube lists',
            all: 'Applied across all screens'
          }
        : {
            player: 'Chỉ áp dụng trên màn hình Player (ẩn ở Lời nhạc & Danh sách)',
            player_lyrics: 'Áp dụng cho Player và tab Lời nhạc',
            player_lists: 'Áp dụng cho Player và danh sách Thư viện / YouTube',
            all: 'Áp dụng cho toàn bộ các tab trong ứng dụng'
          };
      var nextScopeTxt = scopeDescMap[scope] || scopeDescMap.all;
      if (scopeSub.innerText !== nextScopeTxt) scopeSub.innerText = nextScopeTxt;
    }

    var previewListPane = document.getElementById('bg-preview-list-pane');
    var listsInScope = (scope === 'player_lists' || scope === 'all');
    if (previewListPane && previewListPane.classList.contains('is-disabled') !== !listsInScope) {
      previewListPane.classList.toggle('is-disabled', !listsInScope);
    }

    var amoledGradToggle = document.getElementById('toggle-amoled-gradient');
    if (amoledGradToggle && amoledGradToggle.checked !== wantAmoledGrad) {
      amoledGradToggle.checked = wantAmoledGrad;
    }

    var amoledNotice = document.getElementById('bg-amoled-notice');
    if (amoledNotice) {
      if (amoledNotice.hidden !== !isAmoled) {
        amoledNotice.hidden = !isAmoled;
      }
      var noticeKey = wantAmoledGrad ? 'bg_amoled_notice_grad' : 'bg_amoled_notice';
      if (amoledNotice.getAttribute('data-i18n') !== noticeKey) {
        amoledNotice.setAttribute('data-i18n', noticeKey);
      }
      var dict = (i18nDict && i18nDict[lang]) ? i18nDict[lang] : null;
      var nextNoticeTxt = (dict && dict[noticeKey]) ? dict[noticeKey] : amoledNotice.innerText;
      if (amoledNotice.innerText !== nextNoticeTxt) {
        amoledNotice.innerText = nextNoticeTxt;
      }
    }

    /* Context-aware visibility filtering inside unified collapsible Background section */
    var amoledGradRow = document.getElementById('set-row-amoled-gradient');
    var bgModeRow = document.getElementById('set-row-bg-mode');
    var dynVisRow = document.getElementById('set-row-dyn-bg-visibility');
    var dynSpeedRow = document.getElementById('set-row-dyn-bg-speed');
    var dynBeatRow = document.getElementById('set-row-dyn-bg-beat-sync');
    var bgGradRow = document.getElementById('set-row-bg-gradient');
    var bgGradColorRow = document.getElementById('set-row-bg-grad-color');
    var blurRow = document.getElementById('set-row-blur');
    var bgIntRow = document.getElementById('set-row-bg-intensity');
    var bgSatRow = document.getElementById('set-row-bg-saturation');
    var bgListsRow = document.getElementById('set-row-bg-grad-lists');
    var bgScopeRow = document.getElementById('set-row-bg-scope');
    var effectsSubhead = document.getElementById('bg-subhead-effects');
    var scopeSubhead = document.getElementById('bg-subhead-scope');

    setBgRowHidden(amoledGradRow, !isAmoled);
    setBgRowHidden(bgModeRow, !effectsActive);
    setBgRowHidden(dynVisRow, !effectsActive || !isDynMode);
    setBgRowHidden(dynSpeedRow, !effectsActive || !isDynMode);
    setBgRowHidden(dynBeatRow, !effectsActive || !isDynMode);
    setBgRowHidden(bgGradRow, !effectsActive || !isGradMode);
    setBgRowHidden(bgGradColorRow, !effectsActive || !isGradMode);
    setBgRowHidden(blurRow, !effectsActive || isAmoled);

    var showIntensity = effectsActive && (!isAmoled || isDynMode);
    var showSaturation = effectsActive && (!isAmoled || isDynMode);
    var showGradLists = effectsActive && mode !== 'static';
    var showScope = effectsActive;
    var showAnyEffect = effectsActive && (
      (!isAmoled) || isDynMode || isGradMode || showIntensity || showSaturation
    );

    setBgRowHidden(bgIntRow, !showIntensity);
    setBgRowHidden(bgSatRow, !showSaturation);
    setBgRowHidden(bgListsRow, !showGradLists);
    setBgRowHidden(bgScopeRow, !showScope);
    setBgRowHidden(effectsSubhead, !showAnyEffect);
    setBgRowHidden(scopeSubhead, !showScope && !isAmoled);

    syncCollapsibleCardState(
      'bg-collapsible-card',
      'bg-advanced-group',
      'btn-bg-advanced-toggle',
      !!root.bgAdvancedExpanded
    );
  };

  root.setBgMode = function (mode, skipPersist) {
    var nextMode = ['static', 'gradient', 'dynamic'].indexOf(mode) !== -1 ? mode : BG_SETTINGS_DEFAULTS.bgMode;
    root.bgMode = nextMode;
    if (nextMode === 'static' || nextMode === 'gradient') {
      root.lastNonDynBgMode = nextMode;
      if (!skipPersist) safeSetStorage('yms_bg_non_dyn_mode', nextMode);
    }
    if (!skipPersist) safeSetStorage('yms_bg_mode', nextMode);
    root.applyBackgroundSettingsToDOM();
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshSummaries === 'function') {
      root.YMSSettings.refreshSummaries();
    }
    if (!skipPersist) vibrate();
  };

  root.toggleDynamicBg = function (enabled, skipPersist) {
    if (enabled) {
      root.setBgMode('dynamic', skipPersist);
    } else {
      var fallbackMode = (root.lastNonDynBgMode === 'static' || root.lastNonDynBgMode === 'gradient')
        ? root.lastNonDynBgMode
        : (root.bgGradIntensity > 0 ? 'gradient' : 'static');
      root.setBgMode(fallbackMode, skipPersist);
    }
  };

  root.setDynBgSpeed = function (val, skipPersist) {
    var parsed = parseFloat(val);
    var clamped = isFinite(parsed) ? Math.max(0.4, Math.min(2.0, Math.round(parsed * 20) / 20)) : BG_SETTINGS_DEFAULTS.dynBgSpeed;
    root.dynBgSpeed = clamped;
    if (!skipPersist) safeSetStorage('yms_dyn_bg_speed', String(clamped));
    root.applyBackgroundSettingsToDOM();
  };

  root.setDynBgBeatSync = function (enabled, skipPersist) {
    root.dynBgBeatSync = !!enabled;
    if (!skipPersist) safeSetStorage('yms_dyn_bg_beat_sync', root.dynBgBeatSync ? 'true' : 'false');
    root.applyBackgroundSettingsToDOM();
    if (!skipPersist) vibrate();
  };

  root.setDynBgVisibility = function (val, skipPersist) {
    var parsed = parseInt(val, 10);
    var clamped = isFinite(parsed) ? Math.max(20, Math.min(100, parsed)) : BG_SETTINGS_DEFAULTS.dynBgVisibility;
    root.dynBgVisibility = clamped;
    if (!skipPersist) safeSetStorage('yms_dyn_bg_visibility', String(clamped));
    root.applyBackgroundSettingsToDOM();
  };

  root.setBgGradientIntensity = function (val, skipPersist) {
    var clamped = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
    root.bgGradIntensity = clamped;
    if (!skipPersist) safeSetStorage('yms_bg_grad_intensity', String(clamped));
    root.applyBackgroundSettingsToDOM();
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshSummaries === 'function') {
      root.YMSSettings.refreshSummaries();
    }
  };

  root.setBgGradientColorMode = function (mode, skipPersist) {
    var normalized = (mode === 'custom') ? 'custom' : 'auto';
    root.bgGradColorMode = normalized;
    if (!skipPersist) safeSetStorage('yms_bg_grad_color_mode', normalized);
    root.applyBackgroundSettingsToDOM();
    if (!skipPersist) vibrate();
  };

  root.setBgGradientCustomColor = function (hexVal, skipPersist) {
    var hex = normalizeHexColor(hexVal);
    root.bgGradColor = hex;
    root.bgGradColorMode = 'custom';
    if (!skipPersist) {
      safeSetStorage('yms_bg_grad_color', hex);
      safeSetStorage('yms_bg_grad_color_mode', 'custom');
    }
    root.applyBackgroundSettingsToDOM();
  };

  root.toggleBgGradForLists = function (enabled, skipPersist) {
    root.bgGradForLists = !!enabled;
    if (!skipPersist) safeSetStorage('yms_bg_grad_lists', root.bgGradForLists ? 'true' : 'false');
    root.applyBackgroundSettingsToDOM();
    if (!skipPersist) vibrate();
  };

  root.toggleAmoledGradient = function (enabled, skipPersist) {
    root.amoledGradientEnabled = !!enabled;
    if (!skipPersist) safeSetStorage('yms_amoled_gradient', root.amoledGradientEnabled ? 'true' : 'false');
    if (root.amoledGradientEnabled && !skipPersist && root.bgMode === 'static') {
      root.bgMode = 'gradient';
      root.lastNonDynBgMode = 'gradient';
      safeSetStorage('yms_bg_mode', 'gradient');
      safeSetStorage('yms_bg_non_dyn_mode', 'gradient');
    }
    root.applyBackgroundSettingsToDOM();
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshSummaries === 'function') {
      root.YMSSettings.refreshSummaries();
    }
    if (!skipPersist) vibrate();
  };

  root.setBgIntensity = function (val, skipPersist) {
    var clamped = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
    root.bgIntensity = clamped;
    if (!skipPersist) safeSetStorage('yms_bg_intensity', String(clamped));
    root.applyBackgroundSettingsToDOM();
  };

  root.setBgSaturation = function (val, skipPersist) {
    var clamped = Math.max(0, Math.min(250, parseInt(val, 10) || 0));
    root.bgSaturation = clamped;
    if (!skipPersist) safeSetStorage('yms_bg_saturation', String(clamped));
    root.applyBackgroundSettingsToDOM();
  };

  root.setBgScope = function (scope, skipPersist) {
    var valid = ['player', 'player_lyrics', 'player_lists', 'all'];
    var nextScope = valid.indexOf(scope) !== -1 ? scope : BG_SETTINGS_DEFAULTS.bgScope;
    root.bgScope = nextScope;
    if (!skipPersist) safeSetStorage('yms_bg_scope', nextScope);
    root.applyBackgroundSettingsToDOM();
    if (!skipPersist) vibrate();
  };

  root.restoreBackgroundDefaults = function (skipToast) {
    root.bgMode = BG_SETTINGS_DEFAULTS.bgMode;
    root.lastNonDynBgMode = 'gradient';
    root.dynBgSpeed = BG_SETTINGS_DEFAULTS.dynBgSpeed;
    root.dynBgBeatSync = BG_SETTINGS_DEFAULTS.dynBgBeatSync;
    root.dynBgVisibility = BG_SETTINGS_DEFAULTS.dynBgVisibility;
    root.bgGradIntensity = BG_SETTINGS_DEFAULTS.bgGradIntensity;
    root.bgGradColorMode = BG_SETTINGS_DEFAULTS.bgGradColorMode;
    root.bgGradColor = BG_SETTINGS_DEFAULTS.bgGradColor;
    root.bgGradForLists = BG_SETTINGS_DEFAULTS.bgGradForLists;
    root.amoledGradientEnabled = BG_SETTINGS_DEFAULTS.amoledGradientEnabled;
    root.bgIntensity = BG_SETTINGS_DEFAULTS.bgIntensity;
    root.bgSaturation = BG_SETTINGS_DEFAULTS.bgSaturation;
    root.bgScope = BG_SETTINGS_DEFAULTS.bgScope;

    safeSetStorage('yms_bg_mode', BG_SETTINGS_DEFAULTS.bgMode);
    safeSetStorage('yms_bg_non_dyn_mode', 'gradient');
    safeSetStorage('yms_dyn_bg_speed', String(BG_SETTINGS_DEFAULTS.dynBgSpeed));
    safeSetStorage('yms_dyn_bg_beat_sync', BG_SETTINGS_DEFAULTS.dynBgBeatSync ? 'true' : 'false');
    safeSetStorage('yms_dyn_bg_visibility', String(BG_SETTINGS_DEFAULTS.dynBgVisibility));
    safeSetStorage('yms_bg_grad_intensity', String(BG_SETTINGS_DEFAULTS.bgGradIntensity));
    safeSetStorage('yms_bg_grad_color_mode', BG_SETTINGS_DEFAULTS.bgGradColorMode);
    safeSetStorage('yms_bg_grad_color', BG_SETTINGS_DEFAULTS.bgGradColor);
    safeSetStorage('yms_bg_grad_lists', BG_SETTINGS_DEFAULTS.bgGradForLists ? 'true' : 'false');
    safeSetStorage('yms_amoled_gradient', BG_SETTINGS_DEFAULTS.amoledGradientEnabled ? 'true' : 'false');
    safeSetStorage('yms_bg_intensity', String(BG_SETTINGS_DEFAULTS.bgIntensity));
    safeSetStorage('yms_bg_saturation', String(BG_SETTINGS_DEFAULTS.bgSaturation));
    safeSetStorage('yms_bg_scope', BG_SETTINGS_DEFAULTS.bgScope);

    root.setBlurIntensity(BG_SETTINGS_DEFAULTS.blurIntensity, false);
    root.applyBackgroundSettingsToDOM();
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshAll === 'function') {
      root.YMSSettings.refreshAll();
    }
    if (!skipToast) {
      root.showToast(root.currentLang === 'en' ? 'Background settings restored to defaults' : 'Đã khôi phục cài đặt nền mặc định');
      vibrate();
    }
  };

  var _backdropBakeCache = new Map();
  var _backdropBakeCanvas = null;
  var _backdropBakeCtx = null;
  var _backdropDownCanvas = null;
  var _backdropDownCtx = null;

  function compactBackdropSrcKey(rawSrc) {
    var s = String(rawSrc || '');
    if (s.length <= 200) return s;
    var h = 2166136261;
    var step = Math.max(1, Math.floor(s.length / 96));
    for (var i = 0; i < s.length; i += step) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'h:' + (h >>> 0).toString(36) + ':' + s.length;
  }

  function syncBackgroundPreviewImages(coverSrc) {
    var imgSrc = coverSrc || defaultSvgCover;
    var p1 = document.getElementById('bg-preview-img-player');
    var p2 = document.getElementById('bg-preview-img-list');
    if (p1 && p1.src !== imgSrc) p1.src = imgSrc;
    if (p2 && p2.src !== imgSrc) p2.src = imgSrc;
  }

  root.setBackdropCover = function (coverSrc) {
    var bgEl = root.bgBlur || document.getElementById('bg-blur');
    if (!bgEl) return;
    var rawSrc = coverSrc ? String(coverSrc) : '';

    var perfProf = (root.YMSPerf && typeof root.YMSPerf.getProfile === 'function') ? root.YMSPerf.getProfile() : null;
    var capPx = perfProf ? perfProf.backdropBlurCapPx : 90;
    var blurPx = Math.min(typeof root.blurIntensity === 'number' ? root.blurIntensity : 56, capPx);
    var cacheKey = rawSrc ? (compactBackdropSrcKey(rawSrc) + '|' + blurPx) : '';

    if (rawSrc &&
        root._lastRawBackdropCover === rawSrc &&
        bgEl._ymsRawCover === rawSrc &&
        root._lastBackdropBakeKey === cacheKey &&
        (bgEl.classList.contains('is-preblurred') || blurPx <= 0 || bgEl._ymsLoadingBakeKey === cacheKey || bgEl.classList.contains('blur-fallback-lite') || (typeof document !== 'undefined' && document.body && document.body.classList.contains('theme-amoled')))) {
      syncBackgroundPreviewImages(rawSrc);
      return;
    }

    root._lastRawBackdropCover = rawSrc;
    syncBackgroundPreviewImages(rawSrc);

    if (!rawSrc) {
      bgEl._ymsRawCover = '';
      bgEl._ymsLoadingBakeKey = '';
      root._lastBackdropBakeKey = '';
      bgEl.classList.remove('is-preblurred', 'blur-fallback-lite');
      bgEl.removeAttribute('src');
      return;
    }

    if (typeof document !== 'undefined' && document.body && document.body.classList.contains('theme-amoled')) {
      bgEl._ymsRawCover = rawSrc;
      bgEl._ymsLoadingBakeKey = '';
      root._lastBackdropBakeKey = cacheKey;
      return;
    }

    if (blurPx <= 0) {
      bgEl._ymsRawCover = rawSrc;
      bgEl._ymsLoadingBakeKey = '';
      root._lastBackdropBakeKey = cacheKey;
      bgEl.classList.remove('is-preblurred', 'blur-fallback-lite');
      if (bgEl.src !== rawSrc) bgEl.src = rawSrc;
      return;
    }

    root._lastBackdropBakeKey = cacheKey;
    if (_backdropBakeCache.has(cacheKey)) {
      var cachedUrl = _backdropBakeCache.get(cacheKey);
      _backdropBakeCache.delete(cacheKey);
      _backdropBakeCache.set(cacheKey, cachedUrl);
      bgEl._ymsRawCover = rawSrc;
      bgEl._ymsLoadingBakeKey = '';
      bgEl.classList.remove('blur-fallback-lite');
      bgEl.classList.add('is-preblurred');
      if (bgEl.src !== cachedUrl) bgEl.src = cachedUrl;
      return;
    }

    var hasPreblurredBackdrop = bgEl.classList.contains('is-preblurred') && !!bgEl.getAttribute('src');
    bgEl._ymsRawCover = rawSrc;
    bgEl._ymsLoadingBakeKey = cacheKey;
    if (!hasPreblurredBackdrop) {
      bgEl.classList.remove('is-preblurred');
      bgEl.classList.add('blur-fallback-lite');
      if (bgEl.src !== rawSrc) bgEl.src = rawSrc;
    }

    var loader = new Image();
    if (/^https?:\/\//i.test(rawSrc)) {
      loader.crossOrigin = 'anonymous';
    }
    loader.onerror = function () {
      loader.onload = null;
      loader.onerror = null;
      bgEl._ymsLoadingBakeKey = '';
      if (root._lastRawBackdropCover !== rawSrc || root._lastBackdropBakeKey !== cacheKey) return;
      var activeBg = root.bgBlur || document.getElementById('bg-blur');
      if (activeBg && !activeBg.classList.contains('is-preblurred')) {
        activeBg.classList.add('blur-fallback-lite');
      }
    };
    loader.onload = function () {
      loader.onload = null;
      loader.onerror = null;
      bgEl._ymsLoadingBakeKey = '';
      if (root._lastRawBackdropCover !== rawSrc || root._lastBackdropBakeKey !== cacheKey) return;
      try {
        if (!_backdropDownCanvas) {
          _backdropDownCanvas = document.createElement('canvas');
          _backdropDownCanvas.width = 32;
          _backdropDownCanvas.height = 32;
          _backdropDownCtx = _backdropDownCanvas.getContext('2d');
        }
        if (!_backdropBakeCanvas) {
          _backdropBakeCanvas = document.createElement('canvas');
          _backdropBakeCanvas.width = 96;
          _backdropBakeCanvas.height = 96;
          _backdropBakeCtx = _backdropBakeCanvas.getContext('2d');
        }
        var dCtx = _backdropDownCtx;
        var bCtx = _backdropBakeCtx;
        if (!dCtx || !bCtx) return;

        dCtx.clearRect(0, 0, 32, 32);
        dCtx.drawImage(loader, 0, 0, 32, 32);

        bCtx.save();
        bCtx.clearRect(0, 0, 96, 96);
        var canvasBlurR = Math.max(2.5, Math.min(18, blurPx * 0.28));
        if ('filter' in bCtx) {
          bCtx.filter = 'blur(' + canvasBlurR.toFixed(1) + 'px)';
        }
        bCtx.drawImage(_backdropDownCanvas, -18, -18, 132, 132);
        bCtx.restore();

        var bakedUrl = _backdropBakeCanvas.toDataURL('image/jpeg', 0.85);
        if (bakedUrl && bakedUrl.indexOf('data:image/') === 0) {
          if (_backdropBakeCache.size >= 32) {
            var firstKey = _backdropBakeCache.keys().next().value;
            if (firstKey !== undefined) _backdropBakeCache.delete(firstKey);
          }
          _backdropBakeCache.set(cacheKey, bakedUrl);
          if (root._lastRawBackdropCover === rawSrc && root._lastBackdropBakeKey === cacheKey) {
            var activeBg = root.bgBlur || document.getElementById('bg-blur');
            if (activeBg) {
              activeBg._ymsRawCover = rawSrc;
              activeBg.classList.remove('blur-fallback-lite');
              activeBg.classList.add('is-preblurred');
              if (activeBg.src !== bakedUrl) activeBg.src = bakedUrl;
            }
          }
        }
      } catch (e) {
        var activeBgErr = root.bgBlur || document.getElementById('bg-blur');
        if (activeBgErr && root._lastRawBackdropCover === rawSrc && root._lastBackdropBakeKey === cacheKey && !activeBgErr.classList.contains('is-preblurred')) {
          activeBgErr.classList.add('blur-fallback-lite');
        }
      }
    };
    loader.src = rawSrc;
  };

  var lastAppliedCoverScale = '';
  root.setPlayerCoverSize = function (val) {
    var parsed = parseInt(val, 10);
    var clamped = Math.max(70, Math.min(125, isFinite(parsed) ? parsed : 100));
    var changed = root.playerCoverSize !== clamped;
    root.playerCoverSize = clamped;
    safeSetStorage('yms_cover_size', String(clamped));

    var slider = document.getElementById('cover-size-slider');
    var badge = document.getElementById('cover-size-val-badge');
    if (slider && parseInt(slider.value, 10) !== clamped) slider.value = clamped;
    var badgeTxt = clamped + '%';
    if (badge && badge.innerText !== badgeTxt) badge.innerText = badgeTxt;

    var scaleStr = (clamped / 100).toFixed(2);
    if (lastAppliedCoverScale !== scaleStr) {
      lastAppliedCoverScale = scaleStr;
      document.documentElement.style.setProperty('--player-cover-scale', scaleStr);
    }
    root.setSegmentedActive('seg-cover-size-presets', clamped);
    if (changed && typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshSummaries === 'function') {
      root.YMSSettings.refreshSummaries();
    }
  };

  var lastAppliedWaveHeightScale = '';
  root.setWaveformHeight = function (val, skipPersist) {
    var parsed = parseInt(val, 10);
    var clamped = Math.max(60, Math.min(150, isFinite(parsed) ? parsed : root.WAVEFORM_HEIGHT_DEFAULT));
    var changed = root.waveformHeight !== clamped;
    root.waveformHeight = clamped;
    if (!skipPersist) safeSetStorage('yms_waveform_height', String(clamped));

    var slider = document.getElementById('waveform-height-slider');
    var badge = document.getElementById('waveform-height-val-badge');
    var resetBtn = document.getElementById('btn-waveform-height-reset');
    if (slider && parseInt(slider.value, 10) !== clamped) slider.value = String(clamped);
    var badgeTxt = clamped + '%';
    if (badge && badge.innerText !== badgeTxt) badge.innerText = badgeTxt;
    if (resetBtn) {
      var isDefault = clamped === root.WAVEFORM_HEIGHT_DEFAULT;
      resetBtn.disabled = isDefault;
      if (resetBtn.classList.contains('is-default') !== isDefault) {
        resetBtn.classList.toggle('is-default', isDefault);
      }
    }

    var scaleStr = (clamped / 100).toFixed(2);
    if (lastAppliedWaveHeightScale !== scaleStr) {
      lastAppliedWaveHeightScale = scaleStr;
      document.documentElement.style.setProperty('--waveform-height-scale', scaleStr);
      if (typeof root.updateYouTubeDockGeometry === 'function') {
        root.updateYouTubeDockGeometry();
      }
    }
    if (!skipPersist && changed && typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshSummaries === 'function') {
      root.YMSSettings.refreshSummaries();
    }
  };

  root.resetWaveformHeight = function (skipToast) {
    var wasDefault = root.waveformHeight === root.WAVEFORM_HEIGHT_DEFAULT;
    root.setWaveformHeight(root.WAVEFORM_HEIGHT_DEFAULT, false);
    if (!skipToast && !wasDefault) {
      root.showToast(root.currentLang === 'en' ? 'Waveform height reset to 100%' : 'Đã khôi phục chiều cao sóng nhạc mặc định (100%)');
    }
    if (!skipToast) vibrate();
  };

  root.updateNetworkBadge = function (overrideOnline) {
    var online = typeof overrideOnline === 'boolean'
      ? overrideOnline
      : (typeof navigator !== 'undefined' ? !!navigator.onLine : true);
    var badge = document.getElementById('net-status-badge');
    if (badge) {
      badge.innerText = online ? '● ONLINE' : '○ OFFLINE';
      badge.style.color = online ? 'var(--primary)' : 'var(--outline)';
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('yms-offline', !online);
    }
    YMSBus.emit('network:change', { online: online });
  };

  root.setLanguage = function (lang) {
    if (root.currentLang === lang) return;
    root.currentLang = lang;
    safeSetStorage('yms_lang', lang);
    root.applyLanguage(lang);
    vibrate();
  };

  root.applyLanguage = function (lang) {
    var dict = i18nDict[lang] || i18nDict.vi;
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      var key = el.getAttribute('data-i18n');
      if (dict[key] && el.innerText !== dict[key]) el.innerText = dict[key];
    });
    root.setSegmentedActive('seg-language', lang);
    var searchInput = document.getElementById('settings-search-input');
    if (searchInput) {
      var nextPh = lang === 'en'
        ? 'Search settings (theme, lyrics, equalizer, permissions...)'
        : 'Tìm nhanh cài đặt (theme, lyric, equalizer, quyền...)';
      if (searchInput.placeholder !== nextPh) searchInput.placeholder = nextPh;
    }
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshAll === 'function') {
      root.YMSSettings.refreshAll();
    }
    if (typeof root.syncPlayerMoreMenuState === 'function') {
      root.syncPlayerMoreMenuState();
    }
    if (typeof root.checkTitleMarquee === 'function') {
      root.checkTitleMarquee();
    }
  };

  root.openEqSettings = function () {
    var settingsNav = document.querySelector('.nav-item[data-tab="settings"]');
    if (typeof root.setTab === 'function') root.setTab('settings', settingsNav);
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.openGroup === 'function') {
      root.YMSSettings.openGroup('audio', { focusRowId: 'eq-settings-card' });
    } else {
      setTimeout(function () {
        var eqCard = document.getElementById('eq-settings-card');
        if (eqCard) eqCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    }
  };

  root.getUntransformedLayoutRect = function (el) {
    var left = 0;
    var top = 0;
    var cur = el;
    while (cur) {
      left += cur.offsetLeft || 0;
      top += cur.offsetTop || 0;
      cur = cur.offsetParent;
    }
    return {
      left: left,
      top: top,
      width: el ? el.offsetWidth || 0 : 0,
      height: el ? el.offsetHeight || 0 : 0
    };
  };

  var _ytDockHasMeasured = false;
  var _ytDockMeasuredKey = '';

  root.updateYouTubeDockGeometry = function () {
    var dock = document.getElementById('yt-player-dock');
    var tabPlayer = document.getElementById('tab-player');
    var stage = document.querySelector('#tab-player .art-container-outer');
    if (!dock) return;

    var vw = window.innerWidth || document.documentElement.clientWidth || 360;
    var vh = window.innerHeight || document.documentElement.clientHeight || 640;

    var isYtBelowLyrics = (typeof document !== 'undefined' && document.body && document.body.classList.contains('source-youtube'))
      && root.playerLayout !== 'half-vinyl';
    var ytFz = (typeof root.ytLyricsFontSize === 'number' && isFinite(root.ytLyricsFontSize))
      ? Math.max(12, Math.min(24, root.ytLyricsFontSize))
      : 16;

    var playerVisible = !!(stage && tabPlayer && tabPlayer.offsetHeight > 0);
    if (!playerVisible && _ytDockHasMeasured) {
      var curViewportKey = vw + 'x' + vh + ':' + (isYtBelowLyrics ? '1' : '0') + ':' + ytFz;
      if (_ytDockMeasuredKey === curViewportKey || !_ytDockMeasuredKey.startsWith('0x0')) {
        return;
      }
    }

    var sideInset = vw >= 768 ? 32 : 18;
    var centerY = vh * 0.36;
    var availW = Math.max(160, vw - sideInset * 2);
    var availH = Math.max(90, vh * 0.34);

    var stageBox = null;
    if (playerVisible) {
      var box = root.getUntransformedLayoutRect(stage);
      if (box.width > 40 && box.height > 40) {
        stageBox = box;
        availW = Math.max(160, Math.min(box.width, vw - sideInset * 2));
        if (isYtBelowLyrics) {
          var desiredLrcH = Math.round(Math.max(36, Math.min(64, ytFz * 2.35 + 10)));
          var minVideoH = Math.min(132, box.height * 0.60);
          var lrcReserveH = Math.min(desiredLrcH, Math.max(34, box.height - minVideoH - 10));
          var topPad = Math.max(4, Math.min(12, box.height * 0.03));
          var midGap = Math.max(6, Math.min(12, box.height * 0.036));
          availH = Math.max(84, box.height - topPad - midGap - lrcReserveH);
        } else {
          var verticalGap = Math.max(8, Math.min(20, box.height * 0.05));
          centerY = box.top + box.height * 0.5;
          availH = Math.max(92, box.height - verticalGap * 2);
        }
      }
    }

    var maxWidthByStage = Math.min(availW, 640);
    var maxWidthByHeight = availH * (16 / 9);
    var rawW = Math.min(maxWidthByStage, maxWidthByHeight);
    var videoW = Math.round(Math.max(Math.min(120, rawW), rawW));
    var videoH = Math.round(videoW * (9 / 16));

    var docRoot = document.documentElement;
    if (isYtBelowLyrics && stageBox) {
      var lrcDesired = Math.round(Math.max(36, Math.min(64, ytFz * 2.35 + 10)));
      var lrcGap = Math.max(6, Math.min(12, stageBox.height * 0.036));
      var totalBlockH = videoH + lrcGap + Math.min(lrcDesired, Math.max(34, stageBox.height - videoH - lrcGap));
      var topInStage = Math.max(4, Math.round((stageBox.height - totalBlockH) * 0.45));
      centerY = stageBox.top + topInStage + videoH * 0.5;
      var lrcRelTop = Math.round(topInStage + videoH + lrcGap);
      var lrcMaxH = Math.max(34, Math.round(stageBox.height - lrcRelTop - 2));
      setRootCssVarIfChanged(docRoot, '--yt-lrc-rel-top', lrcRelTop + 'px');
      setRootCssVarIfChanged(docRoot, '--yt-lrc-max-h', lrcMaxH + 'px');
    } else if (isYtBelowLyrics) {
      centerY = vh * 0.30;
      setRootCssVarIfChanged(docRoot, '--yt-lrc-rel-top', Math.round(videoH + 14) + 'px');
      setRootCssVarIfChanged(docRoot, '--yt-lrc-max-h', '64px');
    }

    setRootCssVarIfChanged(docRoot, '--yt-dock-top', centerY.toFixed(1) + 'px');
    setRootCssVarIfChanged(docRoot, '--yt-dock-w', videoW + 'px');
    setRootCssVarIfChanged(docRoot, '--yt-dock-h', videoH + 'px');

    if (stageBox) {
      _ytDockHasMeasured = true;
      _ytDockMeasuredKey = vw + 'x' + vh + ':' + (isYtBelowLyrics ? '1' : '0') + ':' + ytFz;
    }
  };

  root.setPlayerLayout = function (layout, silent) {
    if (silent === undefined) silent = false;
    if (!silent && root.playerLayout === layout) return;
    root.playerLayout = layout;
    root.savedLocalLayout = layout;
    safeSetStorage('yms_player_layout', layout);
    root.applyPlayerLayoutUI(layout, !silent);
    root.setSegmentedActive('seg-player-layout', layout);
    if (typeof root.YMSSettings !== 'undefined' && typeof root.YMSSettings.refreshAll === 'function') {
      root.YMSSettings.refreshAll();
    }
    if (!silent) vibrate();
  };

  root.applyPlayerLayoutUI = function (layout, animate) {
    if (animate === undefined) animate = false;
    var tabPlayer = document.getElementById('tab-player');
    var artZone = document.getElementById('art-touch-zone');
    if (animate && tabPlayer) {
      tabPlayer.classList.add('layout-transitioning');
      clearTimeout(tabPlayer._layoutAnimTimer);
      tabPlayer._layoutAnimTimer = setTimeout(function () {
        tabPlayer.classList.remove('layout-transitioning');
      }, 360);
    }
    var modes = ['poweramp', 'half-vinyl', 'vinyl'];
    for (var i = 0; i < modes.length; i++) {
      var cls = 'player-mode-' + modes[i];
      var want = modes[i] === layout;
      if (document.body.classList.contains(cls) !== want) {
        document.body.classList.toggle(cls, want);
      }
    }
    if (tabPlayer && tabPlayer.classList.contains('layout-half-vinyl') !== (layout === 'half-vinyl')) {
      tabPlayer.classList.toggle('layout-half-vinyl', layout === 'half-vinyl');
    }
    if (artZone && artZone.classList.contains('is-vinyl') !== (layout === 'vinyl')) {
      artZone.classList.toggle('is-vinyl', layout === 'vinyl');
    }
    root.updateYouTubeDockGeometry();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () {
        root.updateYouTubeDockGeometry();
        if (typeof root.refreshPeekLyricMarquee === 'function') root.refreshPeekLyricMarquee();
        if (root.YMSVinylRotation && typeof root.YMSVinylRotation.sync === 'function') {
          root.YMSVinylRotation.sync();
        }
      });
    }
    if (root.YMSVinylRotation && typeof root.YMSVinylRotation.sync === 'function') {
      root.YMSVinylRotation.sync();
    }
    if (typeof root.refreshYouTubePlayerLyrics === 'function') {
      root.refreshYouTubePlayerLyrics(true);
    }
  };

  root.initCoreDOMRefs = function () {
    root.audio = document.getElementById('audio-engine');
    root.svgPlayIcon = document.getElementById('svg-play-icon');
    root.btnMiniPlay = document.getElementById('btn-mini-play');
    root.btnPlayPrimary = document.getElementById('btn-play-primary');
    root.artGlow = document.getElementById('art-glow');
    root.artImg = document.getElementById('art-img');
    root.bgBlur = document.getElementById('bg-blur');
    root.miniArt = document.getElementById('mini-art');
    root.btnShuffle = document.getElementById('btn-shuffle');
    root.btnRepeat = document.getElementById('btn-repeat');
    root.btnFav = document.getElementById('btn-fav');
    root.hvBtnFav = document.getElementById('hv-btn-fav');
    root.statusBadge = document.getElementById('playing-status-badge');
    root.miniPlayer = document.getElementById('mini-player');
    root.lrcHeaderArt = document.getElementById('lrc-header-art');

    if (root.btnShuffle) root.btnShuffle.classList.toggle('active', root.isShuffle);
    if (root.btnRepeat) root.btnRepeat.classList.toggle('active', root.repeatMode > 0);
    if (typeof root.syncPlayerMoreMenuState === 'function') root.syncPlayerMoreMenuState();

    var hasNativeAudioCap = !!(root.YMSNativeBridge && typeof root.YMSNativeBridge.isAvailable === 'function' && root.YMSNativeBridge.isAvailable());
    [root.artImg, root.miniArt, root.lrcHeaderArt].filter(Boolean).forEach(function (img) {
      if (!hasNativeAudioCap && (!img.getAttribute('src') || img.getAttribute('src') === '')) {
        img.src = defaultSvgCover;
      }
      img.onerror = function () { this.onerror = null; this.src = defaultSvgCover; };
    });
    if (root.bgBlur) {
      root.bgBlur.onerror = function () {
        this.onerror = null;
        if (typeof root.setBackdropCover === 'function') root.setBackdropCover(defaultSvgCover);
        else this.src = defaultSvgCover;
      };
      if (!hasNativeAudioCap && (!root.bgBlur.getAttribute('src') || root.bgBlur.getAttribute('src') === '')) {
        root.setBackdropCover(defaultSvgCover);
      }
    }

    var dynArtEl = document.getElementById('toggle-dynamic-art');
    var vinylCoverRotEl = document.getElementById('toggle-vinyl-cover-rotate');
    var lrcAnimEl = document.getElementById('toggle-lyric-anim');
    var autoTransEl = document.getElementById('toggle-auto-trans');
    if (dynArtEl) dynArtEl.checked = root.isDynamicArtEnabled;
    if (vinylCoverRotEl) vinylCoverRotEl.checked = root.isVinylCoverRotateEnabled;
    if (lrcAnimEl) lrcAnimEl.checked = root.isLyricAnimEnabled;
    if (autoTransEl) autoTransEl.checked = root.isTranslationEnabled;
    if (typeof root.updateTranslationButtonsUI === 'function') root.updateTranslationButtonsUI();

    if (typeof window !== 'undefined' && !window.showDirectoryPicker) {
      var btnDirApi = document.getElementById('btn-dir-api');
      if (btnDirApi) btnDirApi.style.display = 'none';
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', function () { root.updateNetworkBadge(true); });
      window.addEventListener('offline', function () { root.updateNetworkBadge(false); });
    }
    root.updateNetworkBadge();
  };

  root.writeBlobToChosenLocation = async function (blob, fileName, mimeType) {
    if (typeof window !== 'undefined' && window.showSaveFilePicker) {
      try {
        var ext = String(fileName || '').split('.').pop() || 'json';
        var acceptObj = {};
        acceptObj[mimeType] = ['.' + ext];
        var fh = await window.showSaveFilePicker({
          suggestedName: fileName,
          types: [{ description: ext.toUpperCase() + ' File', accept: acceptObj }]
        });
        var writable = await fh.createWritable();
        await writable.write(blob);
        await writable.close();
        return { savedToFolder: true, fileHandle: fh };
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
      }
    }

    var bridge = (typeof root.getAndroidBridge === 'function')
      ? root.getAndroidBridge()
      : ((typeof getAndroidBridge === 'function') ? getAndroidBridge() : null);
    if (bridge && typeof bridge.saveBase64File === 'function' && blob.size <= 25 * 1024 * 1024) {
      try {
        var dataUrl = await new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function () { resolve(String(reader.result || '')); };
          reader.onerror = function () { reject(new Error('FileReader error')); };
          reader.readAsDataURL(blob);
        });
        var commaIdx = dataUrl.indexOf(',');
        var b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        bridge.saveBase64File(fileName, mimeType || blob.type || 'application/octet-stream', b64);
        return { savedToFolder: true, fileHandle: null };
      } catch (e) {}
    }

    var isWebViewEnv = /; wv\)|Android.*Version\/[0-9.]+/i.test(navigator.userAgent || '') || !!bridge;
    if (isWebViewEnv && blob.size <= 12 * 1024 * 1024) {
      try {
        var wvDataUrl = await new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function () { resolve(String(reader.result || '')); };
          reader.onerror = function () { reject(new Error('FileReader error')); };
          reader.readAsDataURL(blob);
        });
        var aWv = document.createElement('a');
        aWv.href = wvDataUrl;
        aWv.download = fileName;
        aWv.style.display = 'none';
        document.body.appendChild(aWv);
        aWv.click();
        setTimeout(function () { if (aWv.parentNode) document.body.removeChild(aWv); }, 2500);
        return { savedToFolder: false, fileHandle: null };
      } catch (e) {}
    }

    var objUrl = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = objUrl;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) document.body.removeChild(a);
      URL.revokeObjectURL(objUrl);
    }, 4000);
    return { savedToFolder: false, fileHandle: null };
  };

  /* ==========================================================================
     YMSDiag — Toggleable Background/Resume State Diagnostic Logger
     - OFF by default in Release mode (zero logging/allocation overhead when off)
     - Tracks correlationId-tagged Step A->B->C->D resume cycles, listener counts,
       engine init counts, dropped stale callbacks, and native ring-buffer logs
     ========================================================================== */
  var DIAG_STORAGE_KEY = 'yms_diag_enabled';
  var DIAG_MAX_ENTRIES = 200;
  var DIAG_MAX_CYCLES = 40;
  var diagSeq = 0;
  var diagEntries = [];
  var diagCycles = [];
  var diagListeners = Object.create(null);
  var diagMetrics = {
    engineInitCount: 0,
    resumesAttempted: 0,
    resumesCoalesced: 0,
    resumesCompleted: 0,
    droppedStaleCount: 0,
    localRestoreBlockedCount: 0
  };
  var diagEnabledCached = null;

  function readDiagEnabled() {
    if (diagEnabledCached !== null) return diagEnabledCached;
    try {
      diagEnabledCached = (root.safeGetStorage(DIAG_STORAGE_KEY, 'false') === 'true');
    } catch (_e) {
      diagEnabledCached = false;
    }
    return diagEnabledCached;
  }

  function trimRing(arr, maxLen) {
    while (arr.length > maxLen) arr.shift();
  }

  function getActiveDiagContext() {
    var nb = root.NativeAudioBridgeState || null;
    var upc = root.UnifiedPlaybackController || null;
    var q = (upc && typeof upc.getQueueState === 'function') ? upc.getQueueState() : null;
    var curSong = (typeof root.curIndex === 'number' && root.curIndex >= 0 && Array.isArray(root.allSongs))
      ? root.allSongs[root.curIndex]
      : null;
    var ytTrack = (root.YouTubeEngine && typeof root.YouTubeEngine.getCurrentTrack === 'function')
      ? root.YouTubeEngine.getCurrentTrack()
      : null;
    var activeSource = (upc && typeof upc.getActiveSource === 'function') ? upc.getActiveSource() : 'unknown';
    var trackId = (activeSource === 'youtube')
      ? (ytTrack && ytTrack.videoId ? ('yt:' + ytTrack.videoId) : '')
      : (nb && nb.usingNative && nb.trackKey ? nb.trackKey : (curSong ? (curSong.key || curSong.fileName || '') : ''));
    return {
      source: activeSource,
      trackId: String(trackId || ''),
      queueIndex: q && typeof q.index === 'number' ? q.index : -1,
      trackGeneration: nb ? Number(nb.trackGeneration || 0) : 0,
      usingNative: !!(nb && nb.usingNative)
    };
  }

  function syncNativeDiagState(enabled) {
    var bridge = root.YMSNativeBridge;
    if (bridge && typeof bridge.setDiagnosticsEnabled === 'function') {
      Promise.resolve(bridge.setDiagnosticsEnabled(!!enabled)).catch(function () {});
    }
  }

  root.YMSDiag = {
    isEnabled: function () {
      return readDiagEnabled();
    },
    setEnabled: function (enabled, opts) {
      var next = !!enabled;
      diagEnabledCached = next;
      try { root.safeSetStorage(DIAG_STORAGE_KEY, next ? 'true' : 'false'); } catch (_e) {}
      if (!next && !(opts && opts.keepLogs)) {
        diagEntries.length = 0;
        diagCycles.length = 0;
      }
      syncNativeDiagState(next);
      return next;
    },
    syncNativeSetting: function () {
      syncNativeDiagState(readDiagEnabled());
    },
    registerListener: function (listenerId) {
      if (!listenerId) return;
      diagListeners[String(listenerId)] = (diagListeners[String(listenerId)] || 0) + 1;
    },
    unregisterListener: function (listenerId) {
      if (!listenerId || !diagListeners[String(listenerId)]) return;
      diagListeners[String(listenerId)] = Math.max(0, diagListeners[String(listenerId)] - 1);
      if (diagListeners[String(listenerId)] === 0) delete diagListeners[String(listenerId)];
    },
    getListenerCount: function () {
      var total = 0;
      var keys = Object.keys(diagListeners);
      for (var i = 0; i < keys.length; i++) total += diagListeners[keys[i]];
      return total;
    },
    recordEngineInit: function (engineName) {
      diagMetrics.engineInitCount += 1;
      if (!readDiagEnabled()) return;
      this.log('', 'engine_init', { engine: String(engineName || 'audio'), engineInitCount: diagMetrics.engineInitCount });
    },
    bumpMetric: function (name, delta) {
      var d = typeof delta === 'number' ? delta : 1;
      diagMetrics[name] = (diagMetrics[name] || 0) + d;
    },
    beginResumeCycle: function (source) {
      diagMetrics.resumesAttempted += 1;
      if (!readDiagEnabled()) return '';
      diagSeq += 1;
      var cid = 'r' + Date.now().toString(36) + '_' + diagSeq;
      var snapCtx = getActiveDiagContext();
      var cycle = {
        correlationId: cid,
        source: String(source || 'unknown'),
        startedAt: Date.now(),
        finishedAt: 0,
        durationMs: 0,
        coalescedSources: [],
        trackIdBefore: snapCtx.trackId,
        trackIdAfter: snapCtx.trackId,
        queueIndexBefore: snapCtx.queueIndex,
        queueIndexAfter: snapCtx.queueIndex,
        trackGenerationBefore: snapCtx.trackGeneration,
        trackGenerationAfter: snapCtx.trackGeneration,
        listenerCount: this.getListenerCount(),
        engineInitCount: diagMetrics.engineInitCount,
        droppedStale: 0
      };
      diagCycles.push(cycle);
      trimRing(diagCycles, DIAG_MAX_CYCLES);
      this.log(cid, 'step_a_begin', {
        source: cycle.source,
        trackIdBefore: cycle.trackIdBefore,
        queueIndex: cycle.queueIndexBefore,
        trackGeneration: cycle.trackGenerationBefore,
        listenerCount: cycle.listenerCount,
        engineInitCount: cycle.engineInitCount
      });
      return cid;
    },
    noteCoalescedTrigger: function (correlationId, extraSource) {
      diagMetrics.resumesCoalesced += 1;
      if (!readDiagEnabled()) return;
      if (correlationId) {
        for (var i = diagCycles.length - 1; i >= 0; i--) {
          if (diagCycles[i].correlationId === correlationId) {
            diagCycles[i].coalescedSources.push(String(extraSource || 'unknown'));
            break;
          }
        }
      }
      this.log(correlationId || '', 'step_a_coalesced', { source: String(extraSource || 'unknown') });
    },
    log: function (correlationId, phase, data) {
      if (!readDiagEnabled()) return;
      var entry = {
        ts: Date.now(),
        iso: new Date().toISOString(),
        correlationId: String(correlationId || ''),
        phase: String(phase || 'info'),
        data: data || null
      };
      diagEntries.push(entry);
      trimRing(diagEntries, DIAG_MAX_ENTRIES);
    },
    recordDrop: function (correlationId, reason, detail) {
      diagMetrics.droppedStaleCount += 1;
      if (!readDiagEnabled()) return;
      if (correlationId) {
        for (var i = diagCycles.length - 1; i >= 0; i--) {
          if (diagCycles[i].correlationId === correlationId) {
            diagCycles[i].droppedStale += 1;
            break;
          }
        }
      }
      this.log(correlationId || '', 'drop_stale', {
        reason: String(reason || 'stale'),
        detail: detail || null,
        droppedStaleCount: diagMetrics.droppedStaleCount
      });
    },
    finishResumeCycle: function (correlationId, summary) {
      diagMetrics.resumesCompleted += 1;
      if (!readDiagEnabled()) return;
      var ctxNow = getActiveDiagContext();
      var now = Date.now();
      var sum = summary || {};
      var cycle = null;
      for (var i = diagCycles.length - 1; i >= 0; i--) {
        if (diagCycles[i].correlationId === correlationId) {
          cycle = diagCycles[i];
          break;
        }
      }
      if (cycle) {
        cycle.finishedAt = now;
        cycle.durationMs = Math.max(0, now - cycle.startedAt);
        cycle.trackIdAfter = sum.trackIdAfter !== undefined ? String(sum.trackIdAfter) : ctxNow.trackId;
        cycle.queueIndexAfter = typeof sum.queueIndex === 'number' ? sum.queueIndex : ctxNow.queueIndex;
        cycle.trackGenerationAfter = typeof sum.trackGeneration === 'number' ? sum.trackGeneration : ctxNow.trackGeneration;
      }
      this.log(correlationId || '', 'step_d_complete', {
        durationMs: cycle ? cycle.durationMs : 0,
        trackIdAfter: cycle ? cycle.trackIdAfter : ctxNow.trackId,
        queueIndex: cycle ? cycle.queueIndexAfter : ctxNow.queueIndex,
        trackGeneration: cycle ? cycle.trackGenerationAfter : ctxNow.trackGeneration,
        listenerCount: this.getListenerCount(),
        droppedStaleCount: diagMetrics.droppedStaleCount
      });
    },
    getReport: function () {
      return {
        enabled: readDiagEnabled(),
        metrics: Object.assign({}, diagMetrics, {
          listenerCount: this.getListenerCount(),
          listeners: Object.assign({}, diagListeners)
        }),
        cycles: diagCycles.slice(),
        entries: diagEntries.slice()
      };
    },
    exportCombinedReport: async function () {
      var report = this.getReport();
      var nativeLogs = [];
      var bridge = root.YMSNativeBridge;
      if (bridge && typeof bridge.isAvailable === 'function' && bridge.isAvailable() && typeof bridge.getDiagnosticLogs === 'function') {
        try {
          var res = await bridge.getDiagnosticLogs();
          if (res && res.available && Array.isArray(res.logs)) nativeLogs = res.logs;
        } catch (_e) {}
      }
      report.nativeLogs = nativeLogs;
      return report;
    },
    exportText: function () {
      return JSON.stringify(this.getReport(), null, 2);
    },
    clear: function () {
      diagEntries.length = 0;
      diagCycles.length = 0;
      diagMetrics.droppedStaleCount = 0;
      diagMetrics.localRestoreBlockedCount = 0;
      var bridge = root.YMSNativeBridge;
      if (bridge && typeof bridge.clearDiagnosticLogs === 'function') {
        Promise.resolve(bridge.clearDiagnosticLogs()).catch(function () {});
      }
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
