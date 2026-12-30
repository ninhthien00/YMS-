/* ==========================================================================
   YMS Floating PiP, System Picture-in-Picture & ColorOS Permission Manager
   - Custom Floating Overlay (SYSTEM_ALERT_WINDOW via YMSNative / Bridge)
   - Android System PiP & Unified Native MediaService State Synchronization
   - Document PiP Fallback for Supported Browsers
   ========================================================================== */
"use strict";

    var YMSFloatingPiP = (() => {
      const SETTINGS_KEY = 'yms_floating_pip_settings_v2';
      const SYS_PIP_KEY = 'yms_system_pip_v1';
      const STATE_KEY = 'yms_fpip_last_app_state';
      const LONG_PRESS_MS = 1500;
      const HOLD_HINT_DELAY_MS = 160;
      const SYNC_INTERVAL_MS = 260;

      const DEFAULT_SETTINGS = {
        enabled: false,
        defaultState: 'bubble',       // 'bubble' | 'expanded'
        showLyrics: true,
        lyricsAnimation: true,
        animationStyle: 'fade',       // 'fade' | 'slide' | 'highlight'
        autoSnap: true,
        restorePlaybackState: true,
        side: 'left',
        yRatio: 0.22
      };

      const PERM_STATE = {
        GRANTED: 'granted',
        NOT_GRANTED: 'not_granted',
        UNSUPPORTED: 'unsupported'
      };

      let settings = loadSettings();
      let systemPipEnabled = loadSystemPipEnabled();
      let isActive = false;
      let activeBackend = 'none'; // 'native-overlay' | 'native-system-pip' | 'document-pip' | 'none'
      let isExpanded = settings.defaultState === 'expanded';
      let syncTimerId = null;
      let docPipWin = null;
      let docPipApi = null;
      let capturedAppState = null;
      let prePipAppSnapshot = null;
      let lastSystemPipSig = '';
      let lastSystemPipSyncAt = 0;
      let lastMediaServiceSig = '';
      let lastMediaServiceSyncAt = 0;
      let lastUnifiedSig = '';
      let lastUnifiedSyncAt = 0;
      let unifiedSyncVersion = 0;
      let jsSyncSeq = 0;
      let lastAckCommandSeq = 0;
      const WV_SESSION_ID = 'wv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
      let notifPermissionPromptedThisSession = false;
      let mediaServiceStarted = false;
      let resumeRecheckTimer = null;
      let manualFallbackNotice = {}; // keyed by perm id
      let permissionReport = null;
      let pendingOverlayReturnWarning = false;
      let pendingEnableAfterOverlayGrant = false;
      let awaitingReturnFromOverlaySettings = false;
      let lastOverlayToastAt = 0;
      let nativeCheckCache = null;
      let nativeStatusCache = null;
      let overlayStepsForceVisible = null;
      let permDetailsExpanded = null;
      let nativeListenerInstalled = false;

      function loadSystemPipEnabled() {
        try {
          return safeGetStorage(SYS_PIP_KEY, '0') === '1';
        } catch (e) {
          return false;
        }
      }

      function saveSystemPipEnabled(val) {
        systemPipEnabled = !!val;
        safeSetStorage(SYS_PIP_KEY, systemPipEnabled ? '1' : '0');
      }

      // Differential push state so we never re-push unchanged lyrics/metadata
      let lastNativeMetaSig = '';
      let lastNativeLyricSig = '';
      let lastNativePosSec = -1;
      let lastNativeDurSec = -1;
      let lastNativePlaying = null;
      let lastNativePosSyncAt = 0;
      let pendingNativeDirty = false;

      function clamp(minVal, v, maxVal) {
        if (!isFinite(v)) return minVal;
        return Math.max(minVal, Math.min(maxVal, v));
      }

      function loadSettings() {
        try {
          const raw = JSON.parse(safeGetStorage(SETTINGS_KEY, 'null'));
          if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
          return {
            enabled: false,
            defaultState: raw.defaultState === 'expanded' ? 'expanded' : 'bubble',
            showLyrics: raw.showLyrics !== false,
            lyricsAnimation: raw.lyricsAnimation !== false,
            animationStyle: ['fade', 'slide', 'highlight'].includes(raw.animationStyle) ? raw.animationStyle : 'fade',
            autoSnap: raw.autoSnap !== false,
            restorePlaybackState: raw.restorePlaybackState !== false,
            side: raw.side === 'right' ? 'right' : 'left',
            yRatio: clamp(0, Number(raw.yRatio ?? DEFAULT_SETTINGS.yRatio), 1)
          };
        } catch (e) {
          return { ...DEFAULT_SETTINGS };
        }
      }

      function saveSettings() {
        safeSetStorage(SETTINGS_KEY, JSON.stringify(settings));
      }

      function getBridge() {
        return (typeof getAndroidBridge === 'function') ? getAndroidBridge() : null;
      }

      function parseBridgeValue(raw) {
        if (raw === undefined || raw === null) return null;
        if (typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'object') return raw;
        if (typeof raw === 'string') {
          const trimmed = raw.trim();
          if (trimmed === 'true') return true;
          if (trimmed === 'false') return false;
          if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try { return JSON.parse(trimmed); } catch (e) { return raw; }
          }
          return raw;
        }
        return null;
      }

      function callBridgeSafe(b, fnName, ...args) {
        if (!b || typeof b[fnName] !== 'function') return { available: false, value: null };
        try {
          return { available: true, value: parseBridgeValue(b[fnName](...args)) };
        } catch (e) {
          return { available: true, error: e, value: null };
        }
      }

      function getCapacitorNativePlugin() {
        try {
          if (typeof window !== 'undefined' && window.YMSNative && typeof window.YMSNative.isAvailable === 'function') {
            return window.YMSNative;
          }
        } catch (e) {}
        return null;
      }

      function hasCapacitorNativeAvailable() {
        const capPlugin = getCapacitorNativePlugin();
        return !!(capPlugin && capPlugin.isAvailable());
      }

      function normalizePermState(rawState, fallback = PERM_STATE.UNSUPPORTED) {
        if (rawState === true || rawState === 1) return PERM_STATE.GRANTED;
        if (rawState === false || rawState === 0) return PERM_STATE.NOT_GRANTED;
        if (typeof rawState === 'string') {
          const s = rawState.trim().toLowerCase();
          if (s === 'granted' || s === 'true' || s === 'allowed' || s === 'ok' || s === 'enabled') return PERM_STATE.GRANTED;
          if (s === 'not_granted' || s === 'not granted' || s === 'denied' || s === 'false' || s === 'restricted' || s === 'disabled') return PERM_STATE.NOT_GRANTED;
          if (s === 'unsupported' || s === 'unavailable' || s === 'unknown') return PERM_STATE.UNSUPPORTED;
        }
        return fallback;
      }

      function detectRuntimePlatform() {
        const ua = String(navigator.userAgent || '');
        const b = getBridge();
        const capNativeAvailable = hasCapacitorNativeAvailable();
        const isWebView = /; wv\)|Android.*Version\/[0-9.]+/i.test(ua) || !!b || capNativeAvailable;
        const isAndroid = /Android/i.test(ua) || !!b || capNativeAvailable || !!(nativeCheckCache && nativeCheckCache.androidSdk);
        const isColorOsUa = /ColorOS|OxygenOS|ONEPLUS|PJZ110|PJF110|CPH|PGP|PHB/i.test(ua) || !!(nativeCheckCache && nativeCheckCache.isColorOs);
        return {
          bridgePresent: !!b || capNativeAvailable,
          capacitorNativePresent: capNativeAvailable,
          legacyBridgePresent: !!b,
          isWebView,
          isAndroid,
          isColorOsUa,
          hasDocPip: !!(window.documentPictureInPicture && typeof window.documentPictureInPicture.requestWindow === 'function')
        };
      }

      function buildAggregateFromCapacitorCache() {
        if (!nativeCheckCache || !nativeCheckCache.available || !nativeCheckCache.permissions) return null;
        const p = nativeCheckCache.permissions;
        return {
          overlay: p.overlay,
          pip: p.pip,
          background: p.backgroundActivity,
          battery: p.batteryOptimization,
          deviceInfo: {
            model: nativeCheckCache.model || '',
            manufacturer: nativeCheckCache.manufacturer || '',
            brand: nativeCheckCache.brand || '',
            androidSdk: nativeCheckCache.androidSdk,
            androidRelease: nativeCheckCache.androidRelease,
            isColorOs: !!nativeCheckCache.isColorOs,
            colorOsVersion: nativeCheckCache.colorOsVersion || ''
          }
        };
      }

      function inspectAllPermissionsNative(b, aggregatePayload) {
        const env = detectRuntimePlatform();
        const capAgg = buildAggregateFromCapacitorCache();
        const agg = (aggregatePayload && typeof aggregatePayload === 'object') ? aggregatePayload : capAgg;

        // A. Picture-in-Picture (System PiP — NOT a runtime permission; checks SDK, feature & manifest)
        let pipItem = {
          id: 'pip',
          name: 'Picture-in-Picture (Android System PiP)',
          state: PERM_STATE.UNSUPPORTED,
          requiredFor: 'system-pip',
          purpose: 'Thu nhỏ toàn bộ trình phát YMS thành cửa sổ PiP hệ thống khi thoát ứng dụng (không cần quyền Overlay).',
          detail: '',
          actionType: 'guide',
          actionLabel: 'Hướng dẫn APK',
          fallbackSteps: 'FreeWebToApk không thể chỉnh AndroidManifest.xml để thêm android:supportsPictureInPicture="true" hoặc gọi enterPictureInPictureMode(). Cần build APK bằng Android Studio kèm Kotlin AndroidMusicBridge / YMSNative.'
        };

        const capPipPlugin = getCapacitorNativePlugin();
        const hasCapacitorPipFn = !!(capPipPlugin && capPipPlugin.isAvailable() && typeof capPipPlugin.enterPiP === 'function');
        const hasEnterPipFn = hasCapacitorPipFn || !!(b && typeof b.enterPictureInPicture === 'function');
        const pipCall = agg?.pip !== undefined ? { available: true, value: agg.pip } : callBridgeSafe(b, 'checkPipSupport');
        if (pipCall.available && pipCall.value !== null) {
          const pv = pipCall.value;
          if (typeof pv === 'object') {
            const isBridgeStubOnly = pv.implemented === false && !hasEnterPipFn;
            if (isBridgeStubOnly) {
              pipItem.state = PERM_STATE.UNSUPPORTED;
              pipItem.detail = pv.supported
                ? 'YMSNative bridge sẵn sàng kiểm tra PiP, nhưng Android System PiP chưa được bật trong giai đoạn cầu nối hiện tại.'
                : (pv.reason || 'Thiết bị không hỗ trợ Android System PiP.');
              pipItem.actionType = 'open_app_settings';
              pipItem.actionLabel = 'Open App Info';
            } else {
              const devOk = pv.deviceSupported !== false && pv.supported !== false;
              const manifestOk = pv.manifestDeclared !== false;
              const canEnter = pv.canEnterPip !== false && (hasEnterPipFn || pv.apiAvailable === true);
              const sdkTxt = pv.sdkInt ? `Android API ${pv.sdkInt}` : 'Android 8.0+';
              if (devOk && manifestOk && canEnter) {
                pipItem.state = PERM_STATE.GRANTED;
                pipItem.detail = `${sdkTxt}: Thiết bị hỗ trợ PiP, đã khai báo android:supportsPictureInPicture="true" và sẵn sàng enterPictureInPictureMode().`;
                pipItem.actionType = 'open_app_settings';
                pipItem.actionLabel = 'Open Settings';
              } else if (!devOk || !manifestOk) {
                pipItem.state = PERM_STATE.UNSUPPORTED;
                pipItem.detail = !devOk
                  ? `Thiết bị / ROM (${sdkTxt}) không hỗ trợ FEATURE_PICTURE_IN_PICTURE.`
                  : 'APK chưa khai báo android:supportsPictureInPicture="true" trong AndroidManifest.xml.';
              } else {
                pipItem.state = PERM_STATE.NOT_GRANTED;
                pipItem.detail = pv.reason || 'Picture-in-Picture đang bị tắt trong Cài đặt hệ thống (App Info → Picture-in-picture).';
                pipItem.actionType = 'open_app_settings';
                pipItem.actionLabel = 'Open Settings';
                pipItem.fallbackSteps = 'Mở App Info → Picture-in-picture (Ảnh trong ảnh) → Bật cho YMS.';
              }
            }
          } else {
            const st = normalizePermState(pv, PERM_STATE.UNSUPPORTED);
            pipItem.state = st;
            pipItem.detail = st === PERM_STATE.GRANTED
              ? 'Native Bridge xác nhận thiết bị & manifest APK hỗ trợ Android System PiP.'
              : (st === PERM_STATE.NOT_GRANTED
                ? 'Cần bật "Ảnh trong ảnh (Picture-in-picture)" trong App Info của YMS.'
                : 'APK hoặc thiết bị không hỗ trợ Android System PiP.');
            if (st !== PERM_STATE.UNSUPPORTED) {
              pipItem.actionType = 'open_app_settings';
              pipItem.actionLabel = 'Open Settings';
            }
          }
        } else if (hasEnterPipFn) {
          pipItem.state = PERM_STATE.UNSUPPORTED;
          pipItem.detail = 'Bridge có enterPictureInPicture() nhưng thiếu checkPipSupport() để xác minh android:supportsPictureInPicture="true" và trạng thái hệ thống.';
        } else if (env.hasDocPip) {
          pipItem.state = PERM_STATE.GRANTED;
          pipItem.detail = 'Trình duyệt hiện tại hỗ trợ Document Picture-in-Picture ngoài trang web (không dùng Android System PiP).';
          pipItem.actionType = 'doc_pip';
          pipItem.actionLabel = 'Mở Document PiP';
        } else {
          pipItem.state = PERM_STATE.UNSUPPORTED;
          pipItem.detail = env.isWebView
            ? 'WebView hiện tại chưa khai báo android:supportsPictureInPicture="true" và chưa kích hoạt System PiP.'
            : 'Trình duyệt hiện tại không có Native Android PiP bridge hay Document PiP API.';
        }

        // B. Display over other apps (SYSTEM_ALERT_WINDOW)
        let overlayItem = {
          id: 'overlay',
          name: 'Display over other apps (SYSTEM_ALERT_WINDOW)',
          state: PERM_STATE.UNSUPPORTED,
          requiredFor: 'custom-overlay',
          purpose: 'Cho phép YMS hiển thị trên ứng dụng khác khi tính năng cửa sổ nổi được kích hoạt ở bước sau.',
          detail: '',
          actionType: 'guide',
          actionLabel: 'Hướng dẫn ColorOS',
          fallbackSteps: 'OnePlus Ace 3V / ColorOS: Mở Cài đặt → Ứng dụng → Truy cập ứng dụng đặc biệt → Hiển thị trên ứng dụng khác → chọn YMS → Bật. Hoặc mở App Info → Quyền → Cửa sổ nổi.'
        };

        const overlayCall = agg?.overlay !== undefined
          ? { available: true, value: agg.overlay }
          : (callBridgeSafe(b, 'checkOverlayPermission').available ? callBridgeSafe(b, 'checkOverlayPermission') : callBridgeSafe(b, 'canDrawOverlays'));

        const canRequestViaNative = env.capacitorNativePresent || !!(b && (typeof b.requestOverlayPermission === 'function' || typeof b.openAppSettings === 'function'));

        if (overlayCall.available && overlayCall.value !== null) {
          const ovVal = overlayCall.value;
          const explicitState = (typeof ovVal === 'object' && ovVal.state) ? ovVal.state : ((typeof ovVal === 'object') ? (ovVal.granted ?? ovVal.status) : ovVal);
          const isExplicitUnavailable = (typeof ovVal === 'object' && (ovVal.supported === false || String(ovVal.state || '').toLowerCase() === 'unavailable'));
          const st = isExplicitUnavailable
            ? PERM_STATE.UNSUPPORTED
            : normalizePermState(explicitState, PERM_STATE.UNSUPPORTED);
          overlayItem.state = st;
          if (st === PERM_STATE.GRANTED) {
            overlayItem.detail = (typeof ovVal === 'object' && ovVal.reason)
              ? ovVal.reason
              : 'Settings.canDrawOverlays() trả về true: quyền Hiển thị trên ứng dụng khác đã được cấp.';
            overlayItem.actionType = 'request_overlay';
            overlayItem.actionLabel = 'Mở cài đặt';
          } else if (st === PERM_STATE.NOT_GRANTED) {
            overlayItem.detail = (typeof ovVal === 'object' && ovVal.reason)
              ? ovVal.reason
              : 'Settings.canDrawOverlays() trả về false: cần cấp quyền "Hiển thị trên ứng dụng khác".';
            overlayItem.actionType = canRequestViaNative ? 'request_overlay' : 'guide';
            overlayItem.actionLabel = 'Cấp quyền ngay';
          } else {
            overlayItem.detail = (typeof ovVal === 'object' && ovVal.reason) ? ovVal.reason : 'Thiết bị hoặc môi trường hiện tại không khả dụng cho SYSTEM_ALERT_WINDOW.';
          }
        } else {
          overlayItem.state = PERM_STATE.UNSUPPORTED;
          overlayItem.detail = env.capacitorNativePresent
            ? 'Đang chờ kết quả kiểm tra Settings.canDrawOverlays() từ YMSNative Kotlin Plugin...'
            : (b
              ? 'Native Bridge hiện tại chưa triển khai checkOverlayPermission() / Settings.canDrawOverlays().'
              : 'Đang chạy trên trình duyệt Web / WebView không có Native Plugin nên không thể kiểm tra Settings.canDrawOverlays() (Không khả dụng).');
        }

        // C. ColorOS Background Activity
        let bgItem = {
          id: 'background',
          name: 'ColorOS Background Activity',
          state: PERM_STATE.UNSUPPORTED,
          requiredFor: 'stability',
          purpose: 'Giữ YMS được phép chạy nền, mở cửa sổ bật lên trong nền & không bị ColorOS 14/15/16 tắt nhạc khi chuyển app.',
          detail: '',
          actionType: 'guide',
          actionLabel: 'Hướng dẫn ColorOS',
          fallbackSteps: 'OnePlus Ace 3V (ColorOS 15/16): App Info → Mức sử dụng pin (Battery usage) → Bật "Cho phép hoạt động nền" (Allow background activity). Nếu có mục "Khởi chạy tự động" (Auto launch) hoặc "Cửa sổ bật lên trong nền", hãy bật cho YMS.'
        };

        const bgCall = agg?.background !== undefined ? { available: true, value: agg.background } : callBridgeSafe(b, 'checkBackgroundPermission');
        if (bgCall.available && bgCall.value !== null) {
          const bv = bgCall.value;
          const rawState = (typeof bv === 'object') ? (bv.state ?? bv.status ?? bv.granted) : bv;
          const st = normalizePermState(rawState, PERM_STATE.UNSUPPORTED);
          bgItem.state = st;
          bgItem.detail = (typeof bv === 'object' && bv.reason)
            ? bv.reason
            : (st === PERM_STATE.GRANTED
              ? 'Hệ thống không hạn chế hoạt động nền của YMS (isBackgroundRestricted = false).'
              : (st === PERM_STATE.NOT_GRANTED
                ? 'ColorOS đang hạn chế hoạt động nền hoặc background pop-up cho YMS.'
                : 'ROM / Bridge không đọc được trạng thái ColorOS Background Activity; vui lòng kiểm tra thủ công trong App Info.'));
          if (env.capacitorNativePresent || (b && (typeof b.openBackgroundSettings === 'function' || typeof b.openAppSettings === 'function'))) {
            bgItem.actionType = 'open_background';
            bgItem.actionLabel = st === PERM_STATE.GRANTED ? 'Mở App Info' : 'Cấp quyền ngay';
          }
        } else {
          bgItem.state = PERM_STATE.UNSUPPORTED;
          bgItem.detail = env.bridgePresent
            ? 'Native Bridge chưa đọc được chính sách chạy nền ColorOS.'
            : 'Trình duyệt Web / WebView chuẩn không truy cập được thiết lập ColorOS Background Activity.';
          if (b && typeof b.openAppSettings === 'function') {
            bgItem.actionType = 'open_background';
            bgItem.actionLabel = 'Open App Info';
          }
        }

        // D. Battery Optimization
        let batItem = {
          id: 'battery',
          name: 'Battery Optimization',
          state: PERM_STATE.UNSUPPORTED,
          requiredFor: 'stability',
          purpose: 'Đưa YMS vào nhóm "Không tối ưu hóa" (Unrestricted) để tránh hệ thống tạm ngưng luồng nhạc khi tắt màn hình.',
          detail: '',
          actionType: 'guide',
          actionLabel: 'Hướng dẫn Pin',
          fallbackSteps: 'OnePlus / ColorOS: Cài đặt → Pin → Tối ưu hóa pin (hoặc App Info → Battery usage) → YMS → Chọn "Không tối ưu hóa" (Don\'t optimize / Unrestricted).'
        };

        const batCall = agg?.battery !== undefined
          ? { available: true, value: agg.battery }
          : (callBridgeSafe(b, 'checkBatteryOptimization').available ? callBridgeSafe(b, 'checkBatteryOptimization') : callBridgeSafe(b, 'isIgnoringBatteryOptimizations'));
        if (batCall.available && batCall.value !== null) {
          const btv = batCall.value;
          const rawState = (typeof btv === 'object') ? (btv.state ?? btv.status ?? btv.ignored ?? btv.granted) : btv;
          const st = normalizePermState(rawState, PERM_STATE.UNSUPPORTED);
          batItem.state = st;
          batItem.detail = (typeof btv === 'object' && btv.reason)
            ? btv.reason
            : (st === PERM_STATE.GRANTED
              ? 'PowerManager.isIgnoringBatteryOptimizations() = true: YMS đã được loại khỏi tối ưu hóa pin.'
              : (st === PERM_STATE.NOT_GRANTED
                ? 'YMS vẫn đang bị tối ưu hóa pin (có thể bị ColorOS ngủ đông khi phát nền).'
                : 'Không xác minh được trạng thái tối ưu hóa pin trên ROM này.'));
          if (env.capacitorNativePresent || (b && (typeof b.openBatterySettings === 'function' || typeof b.openAppSettings === 'function'))) {
            batItem.actionType = 'open_battery';
            batItem.actionLabel = 'Mở App Info';
          }
        } else {
          batItem.state = PERM_STATE.UNSUPPORTED;
          batItem.detail = env.bridgePresent
            ? 'Native Bridge chưa đọc được PowerManager.isIgnoringBatteryOptimizations().'
            : 'Trình duyệt Web / WebView chuẩn không đọc được PowerManager.isIgnoringBatteryOptimizations().';
          if (b && typeof b.openAppSettings === 'function') {
            batItem.actionType = 'open_battery';
            batItem.actionLabel = 'Open App Info';
          }
        }

        const hasNativeOverlayBridge = !!(b && typeof b.showFloatingPip === 'function');
        const hasNativeSystemPipBridge = !!(b && typeof b.enterPictureInPicture === 'function');
        const deviceInfo = (agg && agg.deviceInfo && typeof agg.deviceInfo === 'object') ? agg.deviceInfo : {};

        return {
          checkedAt: Date.now(),
          env,
          deviceInfo,
          hasNativeOverlayBridge,
          hasNativeSystemPipBridge,
          items: {
            pip: pipItem,
            overlay: overlayItem,
            background: bgItem,
            battery: batItem
          }
        };
      }

      function showOverlayToastOnce(msg) {
        if (!msg || typeof showToast !== 'function') return;
        const now = Date.now();
        if (now - lastOverlayToastAt < 1200) return;
        lastOverlayToastAt = now;
        showToast(msg);
      }

      function closeOverlayPermissionModal(keepPending = false) {
        const modalEl = document.getElementById('fpip-overlay-permission-modal');
        if (!modalEl) return;
        const wasActive = modalEl.classList.contains('active');
        modalEl.classList.remove('active');
        if (!keepPending) {
          pendingEnableAfterOverlayGrant = false;
        }
        if (wasActive) {
          const anyOtherModal = ['queue-sheet', 'webview-bridge-modal', 'coloros-pip-guide-modal', 'playlist-context-sheet', 'playlist-editor-modal', 'playlist-batch-add-modal', 'yt-playlist-add-modal', 'lib-options-sheet', 'pl-track-context-sheet']
            .some(id => document.getElementById(id)?.classList.contains('active'));
          if (!anyOtherModal) {
            document.getElementById('sheet-backdrop')?.classList.remove('active');
          }
        }
      }

      function renderOverlayPermissionModal(report) {
        const modalEl = document.getElementById('fpip-overlay-permission-modal');
        if (!modalEl || !report) return;
        const badgeEl = document.getElementById('fpip-modal-overlay-badge');
        const descEl = document.getElementById('fpip-modal-overlay-desc');
        const subEl = document.getElementById('fpip-modal-overlay-subpath');
        const stepsEl = document.getElementById('fpip-modal-overlay-steps');
        const openBtn = document.getElementById('btn-fpip-modal-open-settings');
        const appInfoBtn = document.getElementById('btn-fpip-modal-appinfo');
        const declineBtn = document.getElementById('btn-fpip-modal-decline');

        const ov = report.items.overlay;
        const isGranted = ov.state === PERM_STATE.GRANTED;
        const isNotGranted = ov.state === PERM_STATE.NOT_GRANTED;
        const isUnavailable = ov.state === PERM_STATE.UNSUPPORTED;

        if (subEl) {
          const model = report.deviceInfo?.model || (report.env.isColorOsUa ? 'OnePlus · ColorOS' : 'Android');
          subEl.innerText = `YMS · Floating Mode · ${model}`;
        }

        if (badgeEl) {
          badgeEl.className = 'fpip-state-badge ' + (
            isGranted ? 'state-granted' : (isNotGranted ? 'state-not-granted' : 'state-unsupported')
          );
          badgeEl.innerText = isGranted ? '✓ Đã cấp' : (isNotGranted ? '! Chưa cấp' : '⊘ Không khả dụng');
        }

        if (descEl) {
          descEl.classList.remove('is-warn', 'is-ok');
          if (isGranted) {
            descEl.classList.add('is-ok');
            descEl.innerText = 'Quyền Hiển thị trên ứng dụng khác (Settings.canDrawOverlays = true) đã sẵn sàng. Bạn có thể kích hoạt Floating Mode ngay.';
          } else if (isNotGranted) {
            descEl.classList.add('is-warn');
            descEl.innerText = 'Floating Mode cần quyền Hiển thị trên ứng dụng khác (SYSTEM_ALERT_WINDOW). Nếu không cấp quyền, Floating Mode giữ nguyên trạng thái chưa kích hoạt và việc nghe nhạc vẫn hoạt động bình thường.';
          } else {
            descEl.classList.add('is-warn');
            descEl.innerText = ov.detail || 'Thiết bị hoặc môi trường Web/WebView hiện tại không hỗ trợ quyền Overlay. Floating Mode giữ trạng thái chưa kích hoạt và mọi tính năng nghe nhạc vẫn bình thường.';
          }
        }

        if (stepsEl) {
          stepsEl.style.display = isGranted ? 'none' : 'flex';
        }
        if (openBtn) {
          openBtn.style.display = isNotGranted ? 'inline-flex' : 'none';
        }
        if (appInfoBtn) {
          appInfoBtn.style.display = report.env.bridgePresent ? 'inline-flex' : 'none';
        }
        if (declineBtn) {
          declineBtn.innerText = isUnavailable ? 'Đóng' : 'Để sau';
        }
      }

      function openOverlayPermissionModal(report) {
        const modalEl = document.getElementById('fpip-overlay-permission-modal');
        if (!modalEl) return;
        const r = report || permissionReport || checkAllPermissions({ interactive: false, source: 'modal', skipNativeAsync: true });
        renderOverlayPermissionModal(r);
        if (modalEl.classList.contains('active')) return;
        if (typeof pushOverlayState === 'function') pushOverlayState('modal');
        document.getElementById('sheet-backdrop')?.classList.add('active');
        modalEl.classList.add('active');
        if (typeof vibrate === 'function') vibrate();
      }

      async function refreshNativePermissionsAsync(opts = {}) {
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable()) {
          return checkAllPermissions(opts);
        }
        try {
          const prevOverlayGranted = permissionReport?.items?.overlay?.state === PERM_STATE.GRANTED;
          const res = await capPlugin.checkPermissions();
          if (res && res.available) {
            nativeCheckCache = res;
          }
          const report = checkAllPermissions({
            ...opts,
            skipNativeAsync: true
          });

          const overlayNowGranted = report.items.overlay.state === PERM_STATE.GRANTED;
          if (settings.enabled) {
            settings.enabled = false;
            saveSettings();
          }
          pendingEnableAfterOverlayGrant = false;
          awaitingReturnFromOverlaySettings = false;
          pendingOverlayReturnWarning = false;

          if (!opts.suppressUiSync) syncSettingsUI({ skipPermissionCheck: true });
          return report;
        } catch (e) {
          return checkAllPermissions({ ...opts, skipNativeAsync: true });
        }
      }

      function checkAllPermissions(opts = {}) {
        const b = getBridge();
        const aggCall = callBridgeSafe(b, 'checkAllPermissions');
        const report = inspectAllPermissionsNative(b, aggCall.available ? aggCall.value : null);
        permissionReport = report;
        if (!opts.suppressUiSync) {
          renderPermissionSetup(report);
          refreshCapabilityStatus(report);
        }

        if (!opts.skipNativeAsync && hasCapacitorNativeAvailable()) {
          refreshNativePermissionsAsync({ ...opts, skipNativeAsync: true });
        }

        if (opts.interactive) {
          const states = Object.values(report.items).map(i => i.state);
          const grantedCount = states.filter(s => s === PERM_STATE.GRANTED).length;
          const missingCount = states.filter(s => s === PERM_STATE.NOT_GRANTED).length;
          if (typeof showToast === 'function') {
            if (!report.env.bridgePresent) {
              showToast('Chưa có Native Plugin trên Web: quyền Hiển thị trên ứng dụng khác ở trạng thái Không khả dụng');
            } else if (missingCount > 0) {
              showToast(`Đã kiểm tra: ${grantedCount}/4 đã cấp, còn ${missingCount} quyền cần cấp`);
            } else {
              showToast(`Đã kiểm tra: ${grantedCount}/4 mục sẵn sàng`);
            }
          }
        }
        return report;
      }

      function recheckPermissions(source = 'manual') {
        if (hasCapacitorNativeAvailable()) {
          return refreshNativePermissionsAsync({
            interactive: source === 'manual' || source === 'guide-modal',
            fromResume: source !== 'manual' && source !== 'guide-modal',
            source
          });
        }
        return checkAllPermissions({ interactive: source === 'manual' || source === 'guide-modal', source });
      }

      function detectCapabilities(existingReport = null) {
        const b = getBridge();
        const capPlugin = getCapacitorNativePlugin();
        const hasCapacitorOverlay = !!(capPlugin && capPlugin.isAvailable() && typeof capPlugin.startFloating === 'function');
        const hasCapacitorSystemPip = !!(capPlugin && capPlugin.isAvailable() && typeof capPlugin.enterPiP === 'function');
        const report = existingReport || permissionReport || checkAllPermissions({ interactive: false, source: 'detect', skipNativeAsync: true });
        const hasNativeOverlay = hasCapacitorOverlay || !!(b && typeof b.showFloatingPip === 'function');
        const hasNativeSystemPip = hasCapacitorSystemPip || !!(b && typeof b.enterPictureInPicture === 'function');
        const hasDocPip = !!(window.documentPictureInPicture && typeof window.documentPictureInPicture.requestWindow === 'function');

        const overlayCheckExposed = !!(hasCapacitorNativeAvailable() || (b && (typeof b.canDrawOverlays === 'function' || typeof b.checkOverlayPermission === 'function' || typeof b.checkAllPermissions === 'function')));
        const overlayGranted = report.items.overlay.state === PERM_STATE.GRANTED && overlayCheckExposed;

        const pipSupported = report.items.pip.state === PERM_STATE.GRANTED;

        return {
          hasCapacitorOverlay,
          hasCapacitorSystemPip,
          hasNativeOverlay,
          hasNativeSystemPip,
          hasDocPip,
          canRequestOverlayPerm: !!(hasCapacitorNativeAvailable() || (b && (typeof b.requestOverlayPermission === 'function' || typeof b.openAppSettings === 'function'))),
          overlayGranted,
          pipSupported,
          bridgePresent: !!b || hasCapacitorNativeAvailable(),
          permissionReport: report
        };
      }

      function hasAnyTrackLoaded() {
        try {
          if (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.hasActiveTrack()) return true;
        } catch (e) {}
        return typeof curIndex === 'number' && curIndex !== -1;
      }

      function getTrackSnapshotSafe() {
        try {
          if (typeof getCurrentUnifiedTrackSnapshot === 'function') {
            const snap = getCurrentUnifiedTrackSnapshot();
            if (snap) return snap;
          }
        } catch (e) {}
        const fallbackTitle = (document.getElementById('title')?.innerText || '').trim() || 'YMS Music';
        const fallbackArtist = (document.getElementById('artist')?.innerText || '').trim() || 'YMS';
        const liveArt = (typeof artImg !== 'undefined' && artImg && artImg.src)
          ? artImg.src
          : (typeof defaultSvgCover !== 'undefined' ? defaultSvgCover : '');
        const isYt = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube');
        return {
          key: 'yms-default',
          source: isYt ? 'youtube' : 'local',
          title: fallbackTitle,
          artist: fallbackArtist,
          coverUrl: liveArt,
          duration: typeof getActivePlaybackDuration === 'function' ? Number(getActivePlaybackDuration() || 0) : 0,
          position: typeof getActivePlaybackCurrentTime === 'function' ? Number(getActivePlaybackCurrentTime() || 0) : 0
        };
      }

      // Compute ONLY the current active lyric cue + up to 2 upcoming cues (no full lrcData cloning)
      function getSyncedLyricWindow(currTime, trackIdOverride = '') {
        const snapId = trackIdOverride || (getTrackSnapshotSafe()?.key || '');
        if (!settings.showLyrics) {
          return { status: 'hidden', hasLyrics: false, activeIndex: -1, trackId: snapId, current: '', next: [], nextLine: '' };
        }
        const tokenMismatch = (typeof ymsLyricsOwnerToken === 'number' && typeof playbackToken === 'number' && ymsLyricsOwnerToken !== playbackToken);
        const isLoading = tokenMismatch || (typeof ymsLyricsLoadState === 'string' && ymsLyricsLoadState === 'loading');
        if (isLoading) {
          return { status: 'loading', hasLyrics: false, activeIndex: -1, trackId: snapId, current: '', next: [], nextLine: '' };
        }
        if (typeof lrcData === 'undefined' || !Array.isArray(lrcData) || lrcData.length === 0) {
          const emptyStatus = (typeof ymsLyricsLoadState === 'string' && ymsLyricsLoadState === 'idle') ? 'loading' : 'empty';
          return { status: emptyStatus, hasLyrics: false, activeIndex: -1, trackId: snapId, current: '', next: [], nextLine: '' };
        }
        const offset = (typeof lrcOffset === 'number' && isFinite(lrcOffset)) ? lrcOffset : 0;
        const adj = (Number(currTime) || 0) + offset;
        let idx = -1;
        if (typeof findActiveLyricIndex === 'function') {
          idx = findActiveLyricIndex(adj);
        } else {
          for (let i = 0; i < lrcData.length; i++) {
            if (adj >= lrcData[i].time) idx = i;
            else break;
          }
        }
        if (idx < 0 || idx >= lrcData.length) idx = 0;

        const cleanLines = [];
        for (let k = idx; k < lrcData.length && cleanLines.length < 3; k++) {
          const lineTxt = String(lrcData[k]?.text || '').trim();
          if (lineTxt) cleanLines.push(lineTxt);
        }
        if (cleanLines.length === 0) {
          return { status: 'empty', hasLyrics: false, activeIndex: -1, trackId: snapId, current: '', next: [], nextLine: '' };
        }
        const nextList = cleanLines.slice(1, 3);
        return {
          status: 'ready',
          hasLyrics: true,
          activeIndex: idx,
          trackId: snapId,
          current: cleanLines[0],
          next: nextList,
          nextLine: nextList[0] || ''
        };
      }

      function getCurrentAppLayoutSnapshot() {
        const activeTabEl = document.querySelector('.tab-content.active');
        const activeTab = activeTabEl ? activeTabEl.id.replace('tab-', '') : 'player';
        const ytSubBtn = document.querySelector('#yt-subnav-bar .yt-subtab-btn.active');
        const ytSubTab = ytSubBtn ? (ytSubBtn.getAttribute('data-ytsub') || '') : '';
        const snap = getTrackSnapshotSafe();
        const playing = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        const pos = (typeof getActivePlaybackCurrentTime === 'function') ? Number(getActivePlaybackCurrentTime() || 0) : 0;
        return {
          tab: activeTab || 'player',
          ytSubTab,
          playerLayout: (typeof playerLayout === 'string' && playerLayout) ? playerLayout : 'poweramp',
          source: snap.source,
          trackKey: snap.key,
          isPlaying: playing,
          position: isFinite(pos) ? pos : 0,
          capturedAt: Date.now()
        };
      }

      function persistAppStateSnapshot(snapObj) {
        capturedAppState = snapObj;
        safeSetStorage(STATE_KEY, JSON.stringify(snapObj));
      }

      function loadSavedAppStateSnapshot() {
        if (capturedAppState) return capturedAppState;
        try {
          const parsed = JSON.parse(safeGetStorage(STATE_KEY, 'null'));
          return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (e) {
          return null;
        }
      }

      function buildNativePayload(forceMeta = true) {
        const snap = getTrackSnapshotSafe();
        const curr = (typeof getActivePlaybackCurrentTime === 'function') ? Number(getActivePlaybackCurrentTime() || 0) : 0;
        const dur = (typeof getActivePlaybackDuration === 'function') ? Number(getActivePlaybackDuration() || 0) : 0;
        const playing = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        const lyricWin = getSyncedLyricWindow(curr, snap.key || '');
        const album = snap.album || 'YMS Music';
        const rawArt = snap.nativeCoverUrl || snap.coverUrl || '';
        const artUrl = (rawArt && !String(rawArt).startsWith('data:image/svg') && !String(rawArt).startsWith('blob:')) ? String(rawArt) : '';
        const artSig = snap.artworkSig || (artUrl.length > 96 ? `${artUrl.length}:${artUrl.slice(0, 24)}` : artUrl);
        lastNativeMetaSig = `${snap.key}|${snap.title}|${snap.artist}|${album}|${artSig}|${snap.source}`;
        lastNativeLyricSig = `${lyricWin.status}|${lyricWin.hasLyrics}|${lyricWin.activeIndex}|${lyricWin.current}|${lyricWin.next.join('\n')}`;
        lastNativePlaying = playing;
        lastNativePosSec = Math.floor(curr);
        lastNativeDurSec = Math.floor(dur);
        lastNativePosSyncAt = Date.now();

        const payload = {
          trackId: snap.key || '',
          album,
          artworkUrl: artUrl,
          state: isExpanded ? 'expanded' : 'bubble',
          isPlaying: playing,
          position: Math.max(0, Math.round(curr * 10) / 10),
          positionMs: Math.max(0, Math.round(curr * 1000)),
          duration: Math.max(0, Math.round(dur * 10) / 10),
          durationMs: Math.max(0, Math.round(dur * 1000)),
          lyricCue: lyricWin,
          config: {
            defaultState: settings.defaultState,
            showLyrics: settings.showLyrics,
            lyricsAnimation: settings.lyricsAnimation,
            animationStyle: settings.animationStyle,
            autoSnap: settings.autoSnap,
            restorePlaybackState: settings.restorePlaybackState,
            side: settings.side,
            yRatio: settings.yRatio,
            longPressRestoreMs: LONG_PRESS_MS,
            dragDropCloseOnly: true
          }
        };

        if (forceMeta) {
          payload.track = {
            id: snap.key || '',
            key: snap.key || '',
            source: snap.source,
            title: snap.title || 'YMS Music',
            artist: snap.artist || 'YMS',
            album,
            artworkUrl: artUrl,
            coverUrl: artUrl
          };
        }
        return payload;
      }

      let nativeUpdateInFlight = false;

      function pushNativeIncrementalUpdate(forceAll = false) {
        const b = getBridge();
        const capPlugin = getCapacitorNativePlugin();
        const useCapacitor = !!(capPlugin && capPlugin.isAvailable() && typeof capPlugin.updateFloating === 'function');
        if ((!b && !useCapacitor) || activeBackend !== 'native-overlay') return;
        const snap = getTrackSnapshotSafe();
        const curr = (typeof getActivePlaybackCurrentTime === 'function') ? Number(getActivePlaybackCurrentTime() || 0) : 0;
        const dur = (typeof getActivePlaybackDuration === 'function') ? Number(getActivePlaybackDuration() || 0) : 0;
        const playing = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        const lyricWin = getSyncedLyricWindow(curr, snap.key || '');

        const album = snap.album || 'YMS Music';
        const rawArt = snap.nativeCoverUrl || snap.coverUrl || '';
        const artUrl = (rawArt && !String(rawArt).startsWith('data:image/svg') && !String(rawArt).startsWith('blob:')) ? String(rawArt) : '';
        const artSig = snap.artworkSig || (artUrl.length > 96 ? `${artUrl.length}:${artUrl.slice(0, 24)}` : artUrl);
        const metaSig = `${snap.key}|${snap.title}|${snap.artist}|${album}|${artSig}|${snap.source}`;
        const lyricSig = `${lyricWin.status}|${lyricWin.hasLyrics}|${lyricWin.activeIndex}|${lyricWin.current}|${lyricWin.next.join('\n')}`;
        const secPos = Math.floor(curr);
        const secDur = Math.floor(dur);

        const metaChanged = forceAll || metaSig !== lastNativeMetaSig;
        const lyricChanged = forceAll || metaChanged || lyricSig !== lastNativeLyricSig;
        const playChanged = forceAll || playing !== lastNativePlaying;

        const nowMs = Date.now();
        const minPosIntervalMs = isExpanded ? 2000 : 5000;
        const durChanged = secDur !== lastNativeDurSec;
        const posWindowElapsed = (nowMs - lastNativePosSyncAt) >= minPosIntervalMs;
        const posMovedEnough = Math.abs(secPos - lastNativePosSec) >= (isExpanded ? 2 : 5);
        const timeChanged = forceAll || durChanged || (playing && posWindowElapsed && posMovedEnough);

        if (!metaChanged && !lyricChanged && !playChanged && !timeChanged) return;

        if (useCapacitor && nativeUpdateInFlight && !forceAll) {
          if (metaChanged || lyricChanged || playChanged) {
            pendingNativeDirty = true;
          }
          return;
        }

        lastNativeMetaSig = metaSig;
        lastNativeLyricSig = lyricSig;
        lastNativePlaying = playing;
        lastNativePosSec = secPos;
        lastNativeDurSec = secDur;
        lastNativePosSyncAt = nowMs;

        const diff = {
          trackId: snap.key || '',
          state: isExpanded ? 'expanded' : 'bubble',
          isPlaying: playing,
          position: Math.max(0, Math.round(curr * 10) / 10),
          positionMs: Math.max(0, Math.round(curr * 1000)),
          duration: Math.max(0, Math.round(dur * 10) / 10),
          durationMs: Math.max(0, Math.round(dur * 1000))
        };
        if (metaChanged) {
          diff.artworkUrl = artUrl;
          diff.track = {
            id: snap.key || '',
            key: snap.key || '',
            source: snap.source,
            title: snap.title || 'YMS Music',
            artist: snap.artist || 'YMS',
            album,
            artworkUrl: artUrl,
            coverUrl: artUrl
          };
        }
        if (lyricChanged) {
          diff.lyricCue = lyricWin;
        }
        if (forceAll) {
          diff.config = {
            showLyrics: settings.showLyrics,
            lyricsAnimation: settings.lyricsAnimation,
            animationStyle: settings.animationStyle,
            autoSnap: settings.autoSnap
          };
        }
        if (useCapacitor) {
          nativeUpdateInFlight = true;
          pendingNativeDirty = false;
          Promise.resolve(capPlugin.updateFloating(diff))
            .then((res) => {
              nativeUpdateInFlight = false;
              if (res && (res.code === 'PERMISSION_DENIED' || res.code === 'OVERLAY_NOT_ACTIVE') && activeBackend === 'native-overlay') {
                isActive = false;
                activeBackend = 'none';
                pendingNativeDirty = false;
                stopSyncLoop();
              } else {
                if (res && res.state && typeof res.state === 'object') {
                  if (res.state.side === 'left' || res.state.side === 'right') settings.side = res.state.side;
                  if (typeof res.state.yRatio === 'number' && isFinite(res.state.yRatio)) {
                    settings.yRatio = clamp(0, res.state.yRatio, 1);
                  }
                }
                if (pendingNativeDirty && isActive && activeBackend === 'native-overlay') {
                  pendingNativeDirty = false;
                  setTimeout(() => pushNativeIncrementalUpdate(false), 0);
                }
              }
            })
            .catch(() => {
              nativeUpdateInFlight = false;
              pendingNativeDirty = false;
            });
          return;
        }
        try {
          if (b && typeof b.updateFloatingPip === 'function') {
            b.updateFloatingPip(JSON.stringify(diff));
          }
        } catch (e) {}
      }

      function onTrackSwitched() {
        lastNativeMetaSig = '';
        lastNativeLyricSig = '';
        lastNativePosSyncAt = 0;
        lastSystemPipSig = '';
        lastUnifiedSig = '';
        syncAllPlaybackSurfaces(true, { reason: 'track_switched', startIfNeeded: isAppPlayingNow() });
        if (isActive && activeBackend === 'native-overlay') {
          pushNativeIncrementalUpdate(false);
        } else if (isActive && activeBackend === 'document-pip' && docPipApi) {
          docPipApi.render(true);
        }
      }

      function needsLiveLyricNativeSync() {
        if (isActive && (activeBackend === 'native-overlay' || activeBackend === 'native-system-pip')) {
          return true;
        }
        if (typeof document !== 'undefined') {
          if (document.hidden) return true;
          if (document.body && document.body.classList.contains('yms-in-pip')) return true;
        }
        return false;
      }

      function notifyLyricsStateChanged() {
        const liveNative = needsLiveLyricNativeSync();
        const liveDocPip = !!(isActive && activeBackend === 'document-pip' && docPipApi);
        if (!liveNative && !liveDocPip) return;

        lastNativeLyricSig = '';
        if (isActive && activeBackend === 'native-overlay') {
          pushNativeIncrementalUpdate(false);
        } else if (liveDocPip) {
          docPipApi.render(true);
        }
        if (liveNative) {
          lastUnifiedSig = '';
          syncAllPlaybackSurfaces(false, { reason: 'lyrics_changed' });
        }
      }

      function notifyPositionSeek() {
        lastNativeLyricSig = '';
        lastNativePosSyncAt = 0;
        lastUnifiedSig = '';
        if (isActive && activeBackend === 'native-overlay') {
          pushNativeIncrementalUpdate(false);
        } else if (isActive && activeBackend === 'document-pip' && docPipApi) {
          docPipApi.render(true);
        }
        syncAllPlaybackSurfaces(true, { reason: 'position_seek', startIfNeeded: isAppPlayingNow() });
      }

      // Mount full interactive Bubble <-> Expanded Lyrics UI inside an external Document PiP Window (or test surface)
      function mountExternalPipUI(pipWin) {
        if (!pipWin || !pipWin.document) return null;
        const doc = pipWin.document;
        doc.title = 'YMS Floating PiP';
        doc.head.innerHTML = '';
        doc.body.innerHTML = '';

        const accentHex = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim() || '#d0bcff';
        const styleEl = doc.createElement('style');
        styleEl.textContent = `
          :root {
            --fpip-accent: ${accentHex};
            --fpip-bg: rgba(20, 17, 29, 0.94);
            --fpip-border: rgba(208, 188, 255, 0.24);
            --fpip-text: #f5f2fa;
            --fpip-muted: #aba4bd;
          }
          * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            height: 100%;
            overflow: hidden;
            background: radial-gradient(circle at 20% 20%, rgba(208, 188, 255, 0.16), rgba(14, 12, 21, 0.98));
            color: var(--fpip-text);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            user-select: none;
            -webkit-user-select: none;
            touch-action: none;
          }
          .stage {
            position: relative;
            width: 100%;
            height: 100%;
          }
          .pip-card {
            position: absolute;
            left: 0;
            top: 0;
            transform: translate3d(10px, 12px, 0);
            will-change: transform, width, height;
            transition: transform 0.36s cubic-bezier(0.16, 1, 0.3, 1);
            touch-action: none;
          }
          .pip-card.is-dragging {
            transition: none !important;
          }
          .pip-shell {
            position: relative;
            display: flex;
            align-items: center;
            overflow: hidden;
            border-radius: 999px;
            background: var(--fpip-bg);
            backdrop-filter: blur(22px) saturate(160%);
            -webkit-backdrop-filter: blur(22px) saturate(160%);
            border: 1px solid var(--fpip-border);
            box-shadow: 0 12px 30px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.12);
            transition:
              width 0.34s cubic-bezier(0.16, 1, 0.3, 1),
              height 0.34s cubic-bezier(0.16, 1, 0.3, 1),
              border-radius 0.28s ease,
              padding 0.26s ease,
              border-color 0.24s ease,
              box-shadow 0.24s ease;
          }
          .pip-card.is-playing .pip-shell {
            border-color: rgba(208, 188, 255, 0.44);
          }
          .pip-card[data-state="bubble"] .pip-shell {
            width: 60px;
            height: 60px;
            padding: 0;
            justify-content: center;
            border-radius: 50%;
            cursor: grab;
          }
          .pip-card[data-state="expanded"] .pip-shell {
            width: min(352px, calc(100vw - 16px));
            height: auto;
            min-height: 98px;
            padding: 10px 12px 10px 10px;
            gap: 10px;
            border-radius: 24px;
            align-items: flex-start;
          }
          .pip-card[data-state="expanded"][data-has-lyrics="false"] .pip-shell {
            min-height: 70px;
            padding: 8px 12px;
            align-items: center;
            border-radius: 24px;
          }
          .pip-card[data-state="expanded"][data-side="right"] .pip-shell {
            flex-direction: row-reverse;
            padding: 10px 10px 10px 12px;
          }
          .pip-card.is-dragging .pip-shell {
            width: 60px !important;
            height: 60px !important;
            padding: 0 !important;
            border-radius: 50% !important;
            justify-content: center;
            cursor: grabbing;
            box-shadow: 0 16px 38px rgba(0, 0, 0, 0.68);
          }
          .pip-card.is-dragging .pip-expanded-body {
            display: none !important;
          }

          .bubble-orb {
            position: relative;
            width: 60px;
            height: 60px;
            min-width: 60px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            transition: width 0.24s ease, height 0.24s ease, transform 0.22s ease;
          }
          .pip-card[data-state="expanded"] .bubble-orb {
            width: 50px;
            height: 50px;
            min-width: 50px;
          }
          .pip-card.is-dragging .bubble-orb {
            width: 60px;
            height: 60px;
            min-width: 60px;
            transform: scale(1.06);
          }
          .pip-card[data-state="bubble"].is-playing .bubble-orb {
            animation: fpipBubbleBreath 3.2s ease-in-out infinite;
          }
          @keyframes fpipBubbleBreath {
            0%, 100% { transform: scale(1); }
            50% { transform: scale(1.038); }
          }

          .hold-ring {
            position: absolute;
            inset: -2px;
            width: calc(100% + 4px);
            height: calc(100% + 4px);
            transform: rotate(-90deg);
            pointer-events: none;
            z-index: 4;
          }
          .hold-ring-track {
            fill: none;
            stroke: rgba(255, 255, 255, 0.14);
            stroke-width: 2.2;
          }
          .hold-ring-fill {
            fill: none;
            stroke: var(--fpip-accent);
            stroke-width: 3;
            stroke-linecap: round;
            stroke-dasharray: 163.36;
            stroke-dashoffset: 163.36;
            opacity: 0;
            transition: opacity 0.12s ease;
          }
          .pip-card.is-holding .hold-ring-fill {
            opacity: 1;
          }
          .hold-hint-badge {
            position: absolute;
            left: 50%;
            top: -22px;
            transform: translate3d(-50%, 4px, 0);
            padding: 2px 8px;
            border-radius: 99px;
            background: rgba(22, 20, 32, 0.94);
            border: 1px solid rgba(255, 255, 255, 0.18);
            color: var(--fpip-accent);
            font-size: 9.5px;
            font-weight: 800;
            white-space: nowrap;
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.14s ease, transform 0.14s ease;
            z-index: 10;
          }
          .pip-card.is-holding .hold-hint-badge {
            opacity: 1;
            transform: translate3d(-50%, 0, 0);
          }

          .cover-art {
            width: 50px;
            height: 50px;
            border-radius: 50%;
            object-fit: cover;
            background: #0a090f;
            border: 1px solid rgba(255, 255, 255, 0.18);
            pointer-events: none;
            transition: width 0.22s ease, height 0.22s ease, border-radius 0.22s ease;
          }
          .pip-card[data-state="expanded"] .cover-art {
            width: 44px;
            height: 44px;
            border-radius: 14px;
          }

          /* Completely hidden in Bubble state */
          .pip-expanded-body {
            display: none;
            flex: 1;
            min-width: 0;
            flex-direction: column;
            justify-content: center;
            gap: 4px;
          }
          .pip-card[data-state="expanded"] .pip-expanded-body {
            display: flex;
          }

          .pip-head-row {
            display: flex;
            align-items: center;
            gap: 8px;
            min-width: 0;
          }
          .pip-card[data-state="expanded"][data-side="right"] .pip-head-row {
            flex-direction: row-reverse;
          }
          .pip-meta {
            flex: 1;
            min-width: 0;
            cursor: pointer;
          }
          .pip-title {
            font-size: 12.5px;
            font-weight: 800;
            line-height: 1.2;
            color: var(--fpip-text);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
          }
          .pip-artist {
            font-size: 10.5px;
            font-weight: 600;
            line-height: 1.2;
            color: var(--fpip-muted);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            margin-top: 1px;
          }

          .pip-play-btn {
            width: 32px;
            height: 32px;
            min-width: 32px;
            border-radius: 50%;
            border: 0;
            background: var(--fpip-accent);
            color: #16131f;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            flex-shrink: 0;
            transition: transform 0.14s ease;
          }
          .pip-play-btn:active { transform: scale(0.88); }

          .pip-lyrics-box {
            display: flex;
            flex-direction: column;
            gap: 3px;
            padding: 6px 9px;
            border-radius: 12px;
            background: rgba(208, 188, 255, 0.10);
            border: 1px solid rgba(208, 188, 255, 0.20);
            justify-content: center;
          }
          .pip-card[data-has-lyrics="false"] .pip-lyrics-box {
            display: none;
          }
          .pip-lyric-curr {
            font-size: 11.8px;
            font-weight: 800;
            line-height: 1.32;
            color: #f4eeff;
            white-space: normal;
            word-break: break-word;
            overflow-wrap: anywhere;
          }
          .pip-lyric-next {
            font-size: 10.2px;
            font-weight: 600;
            line-height: 1.28;
            color: rgba(214, 206, 234, 0.70);
            white-space: normal;
            word-break: break-word;
            overflow-wrap: anywhere;
          }

          /* Lyric Cue Animations (slower, natural glide + subtle follow-along lag on next line) */
          .pip-lyrics-box.anim-fade.cue-enter .pip-lyric-curr {
            animation: cueFade 0.42s ease-out both;
          }
          .pip-lyrics-box.anim-fade.cue-enter .pip-lyric-next {
            animation: cueFade 0.44s ease-out 0.06s both;
          }
          .pip-lyrics-box.anim-slide.cue-enter .pip-lyric-curr {
            animation: cueSlideUp 0.46s cubic-bezier(0.16, 1, 0.3, 1) both;
          }
          .pip-lyrics-box.anim-slide.cue-enter .pip-lyric-next {
            animation: cueFade 0.42s ease-out 0.07s both;
          }
          .pip-lyrics-box.anim-highlight .pip-lyric-curr {
            color: var(--fpip-accent);
            text-shadow: 0 0 12px rgba(208, 188, 255, 0.38);
          }
          .pip-lyrics-box.anim-highlight.cue-enter .pip-lyric-curr {
            animation: cueHighlightPulse 0.48s cubic-bezier(0.16, 1, 0.3, 1) both;
          }
          .pip-lyrics-box.anim-highlight.cue-enter .pip-lyric-next {
            animation: cueFade 0.44s ease-out 0.07s both;
          }
          @keyframes cueFade {
            from { opacity: 0.25; }
            to { opacity: 1; }
          }
          @keyframes cueSlideUp {
            from { opacity: 0; transform: translate3d(0, 7px, 0); }
            to { opacity: 1; transform: translate3d(0, 0, 0); }
          }
          @keyframes cueHighlightPulse {
            0% { opacity: 0.65; transform: translate3d(0, 3px, 0) scale(0.985); }
            55% { opacity: 1; transform: translate3d(0, 0, 0) scale(1.012); }
            100% { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
          }

          .pip-progress-wrap {
            width: 100%;
            padding: 3px 0 1px;
            cursor: pointer;
          }
          .pip-progress-track {
            width: 100%;
            height: 3px;
            border-radius: 99px;
            background: rgba(255, 255, 255, 0.16);
            overflow: hidden;
          }
          .pip-progress-fill {
            width: 100%;
            height: 100%;
            border-radius: 99px;
            background: var(--fpip-accent);
            transform-origin: left center;
            transform: scaleX(0);
            will-change: transform;
          }

          /* Bottom Center Close Drop Zone — strictly visible ONLY while dragging */
          .pip-close-zone {
            position: fixed;
            left: 50%;
            bottom: 12px;
            transform: translate3d(-50%, 24px, 0);
            height: 38px;
            padding: 0 16px;
            border-radius: 999px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            background: rgba(24, 21, 32, 0.90);
            border: 1px solid rgba(255, 255, 255, 0.20);
            color: #f5f2fa;
            font-size: 12px;
            font-weight: 700;
            box-shadow: 0 10px 24px rgba(0, 0, 0, 0.5);
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.18s ease, transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
            z-index: 20;
          }
          .pip-close-zone.visible {
            opacity: 1;
            transform: translate3d(-50%, 0, 0);
          }
          .pip-close-zone.is-hot {
            transform: translate3d(-50%, 0, 0) scale(1.08);
            background: rgba(235, 68, 82, 0.32);
            border-color: rgba(255, 110, 122, 0.85);
            color: #ffe2e4;
          }

          @media (prefers-reduced-motion: reduce) {
            .pip-card, .pip-shell, .bubble-orb, .pip-close-zone, .pip-lyric-curr, .pip-lyric-next {
              transition: none !important;
              animation: none !important;
            }
          }
        `;
        doc.head.appendChild(styleEl);

        doc.body.innerHTML = `
          <div id="fpip-stage" class="stage">
            <div id="fpip-card" class="pip-card" data-state="${isExpanded ? 'expanded' : 'bubble'}" data-side="${settings.side}" data-has-lyrics="false">
              <div id="fpip-hold-badge" class="hold-hint-badge">Giữ 1.5s để về YMS</div>
              <div id="fpip-shell" class="pip-shell">
                <div id="fpip-orb" class="bubble-orb">
                  <svg class="hold-ring" viewBox="0 0 60 60" aria-hidden="true">
                    <circle class="hold-ring-track" cx="30" cy="30" r="26"></circle>
                    <circle id="fpip-hold-ring" class="hold-ring-fill" cx="30" cy="30" r="26"></circle>
                  </svg>
                  <img id="fpip-art" class="cover-art" alt="Cover Art">
                </div>
                <div class="pip-expanded-body">
                  <div class="pip-head-row">
                    <div id="fpip-meta" class="pip-meta">
                      <div id="fpip-title" class="pip-title">YMS Music</div>
                      <div id="fpip-artist" class="pip-artist">YMS</div>
                    </div>
                    <button id="fpip-play" class="pip-play-btn" type="button" aria-label="Phát hoặc tạm dừng">
                      <svg id="fpip-play-svg" width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"></path></svg>
                    </button>
                  </div>
                  <div id="fpip-lyrics-box" class="pip-lyrics-box">
                    <div id="fpip-lyric-curr" class="pip-lyric-curr"></div>
                    <div id="fpip-lyric-next" class="pip-lyric-next"></div>
                  </div>
                  <div id="fpip-progress-wrap" class="pip-progress-wrap">
                    <div class="pip-progress-track">
                      <div id="fpip-progress-fill" class="pip-progress-fill"></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div id="fpip-close-zone" class="pip-close-zone" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
              <span>Đóng</span>
            </div>
          </div>
        `;

        const cardEl = doc.getElementById('fpip-card');
        const holdRingEl = doc.getElementById('fpip-hold-ring');
        const artEl = doc.getElementById('fpip-art');
        const titleEl = doc.getElementById('fpip-title');
        const artistEl = doc.getElementById('fpip-artist');
        const playBtnEl = doc.getElementById('fpip-play');
        const playSvgEl = doc.getElementById('fpip-play-svg');
        const lyricsBoxEl = doc.getElementById('fpip-lyrics-box');
        const lyricCurrEl = doc.getElementById('fpip-lyric-curr');
        const lyricNextEl = doc.getElementById('fpip-lyric-next');
        const progressWrapEl = doc.getElementById('fpip-progress-wrap');
        const progressFillEl = doc.getElementById('fpip-progress-fill');
        const closeZoneEl = doc.getElementById('fpip-close-zone');

        const PLAY_PATH = '<path d="M8 5v14l11-7z"/>';
        const PAUSE_PATH = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
        const HOLD_CIRC = 163.36;

        let lastUiTrackSig = '';
        let lastUiCueSig = '';
        let lastUiPlaying = null;
        let lastUiRatioQ = -1;
        let currentPos = { x: 10, y: 12 };
        let isCardDragging = false;
        let suppressNextTap = false;

        function computeSnapPosition(sideOverride, yOverride) {
          const vw = Math.max(120, pipWin.innerWidth || 368);
          const vh = Math.max(96, pipWin.innerHeight || 196);
          const cardW = isExpanded ? Math.min(352, vw - 16) : 60;
          const measuredH = cardEl.offsetHeight || 0;
          const cardH = isExpanded ? (measuredH > 40 ? measuredH : (cardEl.getAttribute('data-has-lyrics') === 'true' ? 116 : 70)) : 60;
          const side = sideOverride || settings.side || 'left';
          const maxX = Math.max(8, vw - cardW - 8);
          const maxY = Math.max(8, vh - cardH - 12);
          const x = settings.autoSnap
            ? (side === 'right' ? maxX : 8)
            : clamp(8, currentPos.x, maxX);
          const yRaw = typeof yOverride === 'number' ? yOverride : (8 + settings.yRatio * Math.max(1, maxY - 8));
          const y = Math.round(clamp(8, yRaw, maxY));
          return { x, y, side, maxY };
        }

        function applyCardCoords(x, y) {
          currentPos.x = Math.round(x);
          currentPos.y = Math.round(y);
          cardEl.style.transform = `translate3d(${currentPos.x}px, ${currentPos.y}px, 0)`;
        }

        function snapCard(sideOverride = null, yOverride = null) {
          if (isCardDragging) return;
          const res = computeSnapPosition(sideOverride, yOverride);
          settings.side = res.side;
          settings.yRatio = clamp(0, (res.y - 8) / Math.max(1, res.maxY - 8), 1);
          cardEl.setAttribute('data-side', settings.side);
          applyCardCoords(res.x, res.y);
          saveSettings();
        }

        function applyAnimationClass(animateCue) {
          const enabled = !!settings.lyricsAnimation;
          const style = settings.animationStyle || 'fade';
          lyricsBoxEl.className = 'pip-lyrics-box' + (enabled ? ` anim-${style}` : '');
          if (enabled && animateCue) {
            void lyricsBoxEl.offsetWidth;
            lyricsBoxEl.classList.add('cue-enter');
          }
        }

        function syncLayoutSizeToWindow() {
          if (typeof pipWin.resizeTo !== 'function') return;
          try {
            const hasLyr = cardEl.getAttribute('data-has-lyrics') === 'true';
            const measuredH = isExpanded ? Math.max(104, (cardEl.offsetHeight || 116) + 52) : 136;
            const targetW = isExpanded ? 368 : 112;
            const targetH = isExpanded ? (hasLyr ? Math.max(182, Math.min(280, measuredH)) : 148) : 136;
            if (Math.abs((pipWin.outerWidth || 0) - targetW) > 12 || Math.abs((pipWin.outerHeight || 0) - targetH) > 12) {
              pipWin.resizeTo(targetW, targetH);
            }
          } catch (e) {}
        }

        function setCardExpanded(nextExpanded, resizeWin = true) {
          isExpanded = !!nextExpanded;
          cardEl.setAttribute('data-state', isExpanded ? 'expanded' : 'bubble');
          render(true);
          if (resizeWin) syncLayoutSizeToWindow();
          if (pipWin.requestAnimationFrame) {
            pipWin.requestAnimationFrame(() => snapCard());
          } else {
            snapCard();
          }
        }

        function render(force = false) {
          const snap = getTrackSnapshotSafe();
          const playing = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
          const curr = (typeof getActivePlaybackCurrentTime === 'function') ? Number(getActivePlaybackCurrentTime() || 0) : 0;
          const dur = (typeof getActivePlaybackDuration === 'function') ? Number(getActivePlaybackDuration() || 0) : 0;
          const lyricWin = getSyncedLyricWindow(curr);

          const trackSig = `${snap.key}|${snap.title}|${snap.artist}|${snap.coverUrl}`;
          if (force || trackSig !== lastUiTrackSig) {
            lastUiTrackSig = trackSig;
            if (snap.coverUrl && artEl.src !== snap.coverUrl) artEl.src = snap.coverUrl;
            titleEl.innerText = snap.title || 'YMS Music';
            artistEl.innerText = snap.artist || 'YMS';
          }

          if (force || playing !== lastUiPlaying) {
            lastUiPlaying = playing;
            playSvgEl.innerHTML = playing ? PAUSE_PATH : PLAY_PATH;
            cardEl.classList.toggle('is-playing', playing);
          }

          const hasLyrStr = (lyricWin.hasLyrics || lyricWin.status === 'loading') ? 'true' : 'false';
          if (cardEl.getAttribute('data-has-lyrics') !== hasLyrStr) {
            cardEl.setAttribute('data-has-lyrics', hasLyrStr);
          }

          const cueSig = `${lyricWin.status}|${lyricWin.hasLyrics}|${lyricWin.activeIndex}|${lyricWin.current}|${lyricWin.next.join('\n')}`;
          if (force || cueSig !== lastUiCueSig) {
            const cueChanged = lastUiCueSig !== '' && cueSig !== lastUiCueSig;
            lastUiCueSig = cueSig;
            if (lyricWin.status === 'loading') {
              lyricCurrEl.innerText = 'Đang tải lời bài hát...';
              lyricNextEl.innerText = '';
              lyricNextEl.style.display = 'none';
            } else if (lyricWin.hasLyrics) {
              lyricCurrEl.innerText = lyricWin.current;
              lyricNextEl.innerText = lyricWin.nextLine || '';
              lyricNextEl.style.display = lyricWin.nextLine ? 'block' : 'none';
            } else {
              lyricCurrEl.innerText = '';
              lyricNextEl.innerText = '';
              lyricNextEl.style.display = 'none';
            }
            applyAnimationClass(cueChanged);
            if (isExpanded) {
              if (pipWin.requestAnimationFrame) {
                pipWin.requestAnimationFrame(() => {
                  syncLayoutSizeToWindow();
                  snapCard();
                });
              }
            }
          }

          const ratio = dur > 0 ? clamp(0, curr / dur, 1) : 0;
          const ratioQ = Math.round(ratio * 360);
          if (force || ratioQ !== lastUiRatioQ) {
            lastUiRatioQ = ratioQ;
            progressFillEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
          }
        }

        // Unified Pointer Handling: Drag + Auto Snap + Drag-Only Close Drop Zone + 1.5s Long-Press Restore + Single Tap Expand/Collapse
        let activePointerId = null;
        let downX = 0;
        let downY = 0;
        let downCardX = 0;
        let downCardY = 0;
        let dragActivated = false;
        let overCloseZone = false;
        let startedOnInteractiveBtn = false;
        let holdRafId = null;
        let holdStartMs = 0;
        let holdSucceeded = false;

        function resetHoldVisual() {
          if (holdRafId) {
            cancelAnimationFrame(holdRafId);
            holdRafId = null;
          }
          cardEl.classList.remove('is-holding');
          holdRingEl.style.strokeDashoffset = HOLD_CIRC.toFixed(2);
        }

        function tickHold(now) {
          if (activePointerId === null || dragActivated || holdSucceeded) {
            resetHoldVisual();
            return;
          }
          const elapsed = now - holdStartMs;
          if (elapsed >= HOLD_HINT_DELAY_MS) {
            cardEl.classList.add('is-holding');
            const pct = clamp(0, (elapsed - HOLD_HINT_DELAY_MS) / (LONG_PRESS_MS - HOLD_HINT_DELAY_MS), 1);
            holdRingEl.style.strokeDashoffset = (HOLD_CIRC * (1 - pct)).toFixed(2);
          }
          if (elapsed >= LONG_PRESS_MS) {
            holdSucceeded = true;
            suppressNextTap = true;
            resetHoldVisual();
            activePointerId = null;
            handlePipRestoreAction('long-press');
            return;
          }
          holdRafId = requestAnimationFrame(tickHold);
        }

        function checkCloseZoneHit(clientX, clientY) {
          const r = closeZoneEl.getBoundingClientRect();
          const pad = 16;
          return clientX >= r.left - pad && clientX <= r.right + pad && clientY >= r.top - pad && clientY <= r.bottom + pad;
        }

        cardEl.addEventListener('pointerdown', (e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          if (progressWrapEl.contains(e.target) && isExpanded) return;
          startedOnInteractiveBtn = !!e.target.closest('#fpip-play');
          activePointerId = e.pointerId;
          downX = e.clientX;
          downY = e.clientY;
          downCardX = currentPos.x;
          downCardY = currentPos.y;
          dragActivated = false;
          overCloseZone = false;
          holdSucceeded = false;
          suppressNextTap = false;

          if (!startedOnInteractiveBtn) {
            holdStartMs = performance.now();
            holdRafId = requestAnimationFrame(tickHold);
          }
        });

        cardEl.addEventListener('pointermove', (e) => {
          if (activePointerId === null || e.pointerId !== activePointerId) return;
          const dx = e.clientX - downX;
          const dy = e.clientY - downY;
          if (!dragActivated && Math.hypot(dx, dy) > 8) {
            if (startedOnInteractiveBtn && Math.hypot(dx, dy) < 14) return;
            dragActivated = true;
            isCardDragging = true;
            suppressNextTap = true;
            resetHoldVisual();
            try { cardEl.setPointerCapture(e.pointerId); } catch (err) {}
            cardEl.classList.add('is-dragging');
            closeZoneEl.classList.add('visible');
          }
          if (dragActivated) {
            const vw = Math.max(120, pipWin.innerWidth || 368);
            const vh = Math.max(96, pipWin.innerHeight || 168);
            const nextX = clamp(4, downCardX + dx, vw - 64);
            const nextY = clamp(4, downCardY + dy, vh - 64);
            applyCardCoords(nextX, nextY);
            overCloseZone = checkCloseZoneHit(nextX + 30, nextY + 30) || checkCloseZoneHit(e.clientX, e.clientY);
            closeZoneEl.classList.toggle('is-hot', overCloseZone);
          }
        });

        function finishPointer(e, cancelled = false) {
          if (activePointerId === null || (e && e.pointerId !== activePointerId)) return;
          try {
            if (cardEl.hasPointerCapture && cardEl.hasPointerCapture(activePointerId)) {
              cardEl.releasePointerCapture(activePointerId);
            }
          } catch (err) {}
          activePointerId = null;
          resetHoldVisual();

          if (dragActivated) {
            isCardDragging = false;
            dragActivated = false;
            cardEl.classList.remove('is-dragging');
            closeZoneEl.classList.remove('visible', 'is-hot');
            if (!cancelled && overCloseZone) {
              closeExternalPip('drop-close');
              return;
            }
            const vw = Math.max(120, pipWin.innerWidth || 368);
            const releaseCenter = currentPos.x + 30;
            const side = releaseCenter >= vw * 0.5 ? 'right' : 'left';
            snapCard(side, currentPos.y);
            return;
          }

          if (!cancelled && !holdSucceeded && !suppressNextTap && !startedOnInteractiveBtn) {
            if (!progressWrapEl.contains(e.target) || !isExpanded) {
              setCardExpanded(!isExpanded);
            }
          }
          holdSucceeded = false;
        }

        cardEl.addEventListener('pointerup', (e) => finishPointer(e, false));
        cardEl.addEventListener('pointercancel', (e) => finishPointer(e, true));

        playBtnEl.addEventListener('click', (e) => {
          e.stopPropagation();
          if (suppressNextTap) return;
          if (typeof togglePlay === 'function') togglePlay();
          setTimeout(() => render(true), 60);
        });

        progressWrapEl.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!isExpanded || suppressNextTap) return;
          const rect = progressWrapEl.getBoundingClientRect();
          if (!rect || rect.width <= 0) return;
          const dur = (typeof getActivePlaybackDuration === 'function') ? Number(getActivePlaybackDuration() || 0) : 0;
          if (dur <= 0) return;
          const ratio = clamp(0, (e.clientX - rect.left) / rect.width, 1);
          if (typeof seekActivePlayback === 'function') {
            seekActivePlayback(ratio * dur);
            render(true);
          }
        });

        render(true);
        snapCard();

        return {
          render,
          setCardExpanded,
          triggerLongPressTest: () => handlePipRestoreAction('long-press'),
          close: () => closeExternalPip('api')
        };
      }

      function buildPipPayload() {
        const snap = getTrackSnapshotSafe();
        const curr = (typeof getActivePlaybackCurrentTime === 'function') ? Number(getActivePlaybackCurrentTime() || 0) : 0;
        const dur = (typeof getActivePlaybackDuration === 'function') ? Number(getActivePlaybackDuration() || 0) : 0;
        const playing = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        const lyricWin = getSyncedLyricWindow(curr, snap.key || '');
        const hasTrack = hasAnyTrackLoaded();
        const isYt = snap.source === 'youtube';
        const aspectRatio = isYt ? { width: 16, height: 9 } : { width: 3, height: 2 };
        const autoEnter = !!(systemPipEnabled && hasTrack);
        const artUrl = (snap.coverUrl && !String(snap.coverUrl).startsWith('data:image/svg')) ? String(snap.coverUrl) : '';

        return {
          trackId: snap.key || '',
          title: snap.title || 'YMS Music',
          artist: snap.artist || 'YMS',
          album: snap.album || 'YMS Music',
          artworkUrl: artUrl,
          coverUrl: artUrl,
          source: isYt ? 'youtube' : 'local',
          isPlaying: playing,
          position: Math.max(0, Math.round(curr * 10) / 10),
          positionMs: Math.max(0, Math.round(curr * 1000)),
          duration: Math.max(0, Math.round(dur * 10) / 10),
          durationMs: Math.max(0, Math.round(dur * 1000)),
          lyricCue: lyricWin,
          lyricCurrent: lyricWin.current || '',
          lyricNext: lyricWin.nextLine || '',
          lyricStatus: lyricWin.status || 'empty',
          hasTrack,
          autoEnter,
          aspectRatio
        };
      }

      function syncSystemPipParams(force = false) {
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable() || typeof capPlugin.updatePiP !== 'function') {
          return Promise.resolve(false);
        }
        const payload = buildPipPayload();
        const sig = `${payload.trackId}|${payload.title}|${payload.artist}|${payload.album}|${payload.source}|${payload.isPlaying}|${payload.lyricStatus}|${payload.lyricCurrent}|${payload.lyricNext}|${payload.autoEnter}|${payload.hasTrack}|${payload.aspectRatio.width}x${payload.aspectRatio.height}`;
        const now = Date.now();
        if (!force && sig === lastSystemPipSig && (now - lastSystemPipSyncAt) < 1200) {
          return Promise.resolve(true);
        }
        lastSystemPipSig = sig;
        lastSystemPipSyncAt = now;
        try {
          return Promise.resolve(capPlugin.updatePiP(payload))
            .then((res) => !!(res && res.success))
            .catch(() => false);
        } catch (e) {
          return Promise.resolve(false);
        }
      }

      function buildUnifiedPlaybackPayload(opts = {}) {
        const snap = getTrackSnapshotSafe();
        const isYt = snap.source === 'youtube';
        const playing = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        const curr = (typeof getActivePlaybackCurrentTime === 'function') ? Number(getActivePlaybackCurrentTime() || 0) : Number(snap.position || 0);
        const dur = (typeof getActivePlaybackDuration === 'function') ? Number(getActivePlaybackDuration() || 0) : Number(snap.duration || 0);
        const hasTrack = (typeof hasAnyTrackLoaded === 'function') ? !!hasAnyTrackLoaded() : !!snap.key;
        const rawArt = snap.nativeCoverUrl || snap.coverUrl || '';
        const artUrl = (rawArt && !String(rawArt).startsWith('data:image/svg') && !String(rawArt).startsWith('blob:')) ? String(rawArt) : '';
        const album = snap.album || 'YMS Music';
        const lyricWin = getSyncedLyricWindow(curr, snap.key || '');
        const aspectRatio = isYt ? { width: 16, height: 9 } : { width: 3, height: 2 };
        const autoEnter = !!(systemPipEnabled && hasTrack);
        const posMs = Math.max(0, Math.round(curr * 1000));
        const durMs = Math.max(0, Math.round(dur * 1000));

        const rawPlaybackRate = isYt
          ? ((typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getPlaybackRate === 'function')
            ? Number(YouTubeEngine.getPlaybackRate() || 1.0)
            : 1.0)
          : ((typeof audio !== 'undefined' && audio && Number.isFinite(audio.playbackRate) && audio.playbackRate > 0)
            ? Number(audio.playbackRate)
            : 1.0);
        const playbackRate = Math.min(3.0, Math.max(0.25, rawPlaybackRate));
        const isYtBuffering = isYt &&
          typeof YouTubeEngine !== 'undefined' &&
          typeof YouTubeEngine.isBuffering === 'function' &&
          YouTubeEngine.isBuffering() &&
          !playing;
        const playbackState = !hasTrack
          ? 'idle'
          : (playing ? 'playing' : (isYtBuffering ? 'buffering' : 'paused'));

        const qState = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getQueueState === 'function')
          ? UnifiedPlaybackController.getQueueState()
          : { items: [], index: -1, playlistId: null, playlistTitle: '' };
        const qIndex = typeof qState.index === 'number' ? qState.index : -1;
        const qSize = Array.isArray(qState.items) ? qState.items.length : 0;

        return {
          trackId: hasTrack ? (snap.key || '') : '',
          title: snap.title || 'YMS Music',
          artist: snap.artist || 'YMS',
          album,
          artworkUrl: artUrl,
          coverUrl: artUrl,
          artworkSig: snap.artworkSig || (artUrl.length > 96 ? `${artUrl.length}:${artUrl.slice(0, 24)}` : artUrl),
          source: isYt ? 'youtube' : 'local',
          isPlaying: hasTrack && playing,
          playbackState,
          position: Math.max(0, Math.round(curr * 10) / 10),
          positionMs: posMs,
          duration: Math.max(0, Math.round(dur * 10) / 10),
          durationMs: durMs,
          hasTrack,
          playbackRate,
          shuffleEnabled: !!(typeof window !== 'undefined' && window.isShuffle),
          repeatMode: (typeof window !== 'undefined' && Number.isFinite(Number(window.repeatMode))) ? Number(window.repeatMode) : 0,
          queueIndex: qIndex,
          queueSize: qSize,
          playlistId: qState.playlistId ? String(qState.playlistId) : '',
          queueTitle: qState.playlistTitle ? String(qState.playlistTitle) : '',
          nativeEngineActive: !isYt && !!(typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative),
          stateVersion: unifiedSyncVersion,
          wvSessionId: WV_SESSION_ID,
          jsSyncSeq: jsSyncSeq,
          ackCommandSeq: lastAckCommandSeq,
          lastAction: opts.reason || '',
          state: isExpanded ? 'expanded' : 'bubble',
          lyricCue: lyricWin,
          lyricCurrent: lyricWin.current || '',
          autoEnter,
          aspectRatio,
          startIfNeeded: !!(opts.startIfNeeded && hasTrack && playing),
          track: {
            id: snap.key || '',
            key: snap.key || '',
            source: isYt ? 'youtube' : 'local',
            title: snap.title || 'YMS Music',
            artist: snap.artist || 'YMS',
            album,
            artworkUrl: artUrl,
            coverUrl: artUrl
          },
          config: {
            defaultState: settings.defaultState,
            showLyrics: settings.showLyrics,
            lyricsAnimation: settings.lyricsAnimation,
            animationStyle: settings.animationStyle,
            autoSnap: settings.autoSnap,
            restorePlaybackState: settings.restorePlaybackState
          }
        };
      }

      function buildMediaServicePayload() {
        return buildUnifiedPlaybackPayload();
      }

      function ensureNotificationPermissionOncePerSession() {
        if (notifPermissionPromptedThisSession) return;
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable() || typeof capPlugin.requestNotificationPermission !== 'function') {
          return;
        }
        try {
          if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('yms_notif_prompted_v1') === '1') {
            notifPermissionPromptedThisSession = true;
            return;
          }
          const vInfo = typeof capPlugin.getAndroidVersionInfo === 'function' ? capPlugin.getAndroidVersionInfo() : null;
          if (vInfo && Number.isFinite(vInfo.androidSdk) && vInfo.androidSdk < 33) {
            notifPermissionPromptedThisSession = true;
            return;
          }
          notifPermissionPromptedThisSession = true;
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.setItem('yms_notif_prompted_v1', '1');
          }
          Promise.resolve(capPlugin.checkPermissions ? capPlugin.checkPermissions() : null).then((res) => {
            const notif = res && res.permissions && res.permissions.notifications;
            if (notif && notif.granted) return null;
            return capPlugin.requestNotificationPermission();
          }).catch(() => {});
        } catch (e) {}
      }

      function syncAllPlaybackSurfaces(force = false, opts = {}) {
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable()) {
          if (activeBackend === 'document-pip' && docPipApi) {
            try { docPipApi.render(!!force); } catch (e) {}
          }
          return Promise.resolve(false);
        }

        if (typeof capPlugin.syncUnifiedPlaybackState === 'function') {
          const liveLyricsSync = needsLiveLyricNativeSync();
          const payload = buildUnifiedPlaybackPayload(opts);
          if (payload.startIfNeeded) {
            ensureNotificationPermissionOncePerSession();
          }
          const lyricKey = (liveLyricsSync && payload.lyricCue)
            ? `${payload.lyricCue.status}:${payload.lyricCue.activeIndex}:${payload.lyricCue.current}:${payload.lyricCue.nextLine || ''}`
            : '';
          const sig = `${payload.trackId}|${payload.title}|${payload.artist}|${payload.album}|${payload.artworkSig || payload.artworkUrl}|${payload.source}|${payload.isPlaying}|${payload.playbackState}|${payload.playbackRate}|${payload.hasTrack}|${Math.round(payload.duration)}|${payload.playlistId}|${payload.queueIndex}|${lyricKey}|${payload.autoEnter}|${payload.state}|${payload.aspectRatio.width}x${payload.aspectRatio.height}`;
          const now = Date.now();
          const dedupMs = liveLyricsSync ? 2500 : 10000;
          if (!force && sig === lastUnifiedSig && (!payload.isPlaying || (now - lastUnifiedSyncAt) < dedupMs)) {
            return Promise.resolve(true);
          }
          unifiedSyncVersion += 1;
          jsSyncSeq += 1;
          payload.stateVersion = unifiedSyncVersion;
          payload.jsSyncSeq = jsSyncSeq;
          lastUnifiedSig = sig;
          lastUnifiedSyncAt = now;
          try {
            return Promise.resolve(capPlugin.syncUnifiedPlaybackState(payload))
              .then((res) => {
                if (res && (res.running || res.serviceRunning)) mediaServiceStarted = true;
                return !!(res && res.success);
              })
              .catch(() => false);
          } catch (e) {
            return Promise.resolve(false);
          }
        }

        return syncNativeMediaService(!!force, !!(opts && opts.startIfNeeded));
      }

      function syncNativeMediaService(force = false, startIfNeeded = false) {
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable()) {
          return Promise.resolve(false);
        }
        if (typeof capPlugin.syncUnifiedPlaybackState === 'function') {
          return syncAllPlaybackSurfaces(!!force, { startIfNeeded: !!startIfNeeded, reason: 'legacy_media_sync' });
        }
        const payload = buildMediaServicePayload();
        const sig = `${payload.trackId}|${payload.title}|${payload.artist}|${payload.album}|${payload.source}|${payload.isPlaying}|${payload.hasTrack}|${Math.round(payload.duration)}`;
        const now = Date.now();
        if (!force && sig === lastMediaServiceSig && (now - lastMediaServiceSyncAt) < 4000) {
          return Promise.resolve(true);
        }
        lastMediaServiceSig = sig;
        lastMediaServiceSyncAt = now;

        const shouldAutoStart = !!(startIfNeeded && payload.hasTrack && payload.isPlaying);
        try {
          if (shouldAutoStart && !mediaServiceStarted && typeof capPlugin.startMediaService === 'function') {
            return Promise.resolve(capPlugin.startMediaService(payload))
              .then((res) => {
                if (res && res.success) mediaServiceStarted = true;
                return !!(res && res.success);
              })
              .catch(() => false);
          }
          if (typeof capPlugin.updateMediaState === 'function') {
            return Promise.resolve(capPlugin.updateMediaState({ ...payload, startIfNeeded: shouldAutoStart }))
              .then((res) => {
                if (res && res.running) mediaServiceStarted = true;
                return !!(res && res.success);
              })
              .catch(() => false);
          }
          return Promise.resolve(false);
        } catch (e) {
          return Promise.resolve(false);
        }
      }

      function startNativeMediaService() {
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable() || typeof capPlugin.startMediaService !== 'function') {
          return Promise.resolve({ available: false, success: false });
        }
        const payload = buildMediaServicePayload();
        return Promise.resolve(capPlugin.startMediaService(payload)).then((res) => {
          if (res && res.success) mediaServiceStarted = true;
          return res;
        });
      }

      function stopNativeMediaService() {
        mediaServiceStarted = false;
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable() || typeof capPlugin.stopMediaService !== 'function') {
          return Promise.resolve({ available: false, success: false });
        }
        return Promise.resolve(capPlugin.stopMediaService());
      }

      function getMediaServiceStatus() {
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable() || typeof capPlugin.getMediaServiceStatus !== 'function') {
          return Promise.resolve({ available: false, success: false, running: false });
        }
        return Promise.resolve(capPlugin.getMediaServiceStatus());
      }

      async function enterSystemPipNow() {
        if (!hasAnyTrackLoaded()) {
          if (typeof showToast === 'function') showToast('Hãy phát một bài hát trước khi mở Picture-in-Picture');
          return false;
        }
        let report = permissionReport;
        if (hasCapacitorNativeAvailable()) {
          report = await refreshNativePermissionsAsync({ interactive: false, source: 'enter-system-pip' });
        } else {
          report = checkAllPermissions({ interactive: false, source: 'enter-system-pip', skipNativeAsync: true });
        }
        const caps = detectCapabilities(report);
        if (!caps.hasCapacitorSystemPip) {
          if (typeof showToast === 'function') showToast('Android System PiP chỉ khả dụng trong ứng dụng Android YMS');
          return false;
        }
        if (report?.items?.pip?.state === PERM_STATE.NOT_GRANTED) {
          if (typeof showToast === 'function') showToast('Picture-in-Picture đang bị tắt — hãy bật Ảnh trong ảnh trong App Info');
          return false;
        }
        if (!caps.pipSupported) {
          if (typeof showToast === 'function') showToast('Thiết bị hiện tại không hỗ trợ Android System PiP');
          return false;
        }

        // Capture app snapshot before shrinking Activity to PiP
        prePipAppSnapshot = getCurrentAppLayoutSnapshot();
        persistAppStateSnapshot(prePipAppSnapshot);

        // Enforce strict mutual exclusion with Floating Overlay
        if (isActive && activeBackend !== 'native-system-pip') {
          closeExternalPip('switch-to-pip');
        }

        try {
          const capPlugin = getCapacitorNativePlugin();
          const res = await capPlugin.enterPiP(buildPipPayload());
          if (res && res.success) {
            activeBackend = 'native-system-pip';
            isActive = true;
            if (typeof document !== 'undefined' && document.body) {
              document.body.classList.add('yms-in-pip');
            }
            ensurePipLyricFontLoaded();
            if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
            syncSystemPipProgressBar(true);
            if (typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
            startSyncLoop();
            return true;
          }
          if (res && res.code === 'PIP_PERMISSION_DENIED' && typeof showToast === 'function') {
            showToast('Quyền Ảnh trong ảnh (PiP) bị tắt trong Cài đặt ứng dụng YMS');
          }
        } catch (e) {}
        return false;
      }

      async function toggleSystemPip(val) {
        const desired = !!val;
        if (!desired) {
          saveSystemPipEnabled(false);
          syncSettingsUI({ skipPermissionCheck: true });
          syncSystemPipParams(true);
          return false;
        }

        let report = permissionReport;
        if (hasCapacitorNativeAvailable()) {
          report = await refreshNativePermissionsAsync({ interactive: false, source: 'toggle-system-pip' });
        } else {
          report = checkAllPermissions({ interactive: false, source: 'toggle-system-pip', skipNativeAsync: true });
        }

        const pipState = report?.items?.pip?.state || PERM_STATE.UNSUPPORTED;
        if (pipState === PERM_STATE.UNSUPPORTED) {
          saveSystemPipEnabled(false);
          syncSettingsUI({ skipPermissionCheck: true });
          if (typeof showToast === 'function') showToast('Android System PiP không khả dụng trên môi trường này');
          return false;
        }
        if (pipState === PERM_STATE.NOT_GRANTED) {
          saveSystemPipEnabled(false);
          syncSettingsUI({ skipPermissionCheck: true });
          if (typeof showToast === 'function') showToast('Hãy bật "Ảnh trong ảnh (PiP)" trong App Info của YMS');
          return false;
        }

        saveSystemPipEnabled(true);
        syncSettingsUI({ skipPermissionCheck: true });
        syncSystemPipParams(true);
        if (typeof showToast === 'function') {
          showToast('Đã bật Android System PiP');
        }
        return true;
      }

      let pipMarqueeResizeRaf = 0;

      function syncSystemPipLyricsClass() {
        if (typeof document !== 'undefined' && document.body) {
          document.body.classList.toggle('yms-pip-hide-lyrics', !settings.showLyrics);
        }
      }

      let pipProgressFillEl = null;
      let pipProgressRafId = 0;
      let pipProgAnchorPos = 0;
      let pipProgAnchorPerfMs = 0;
      let pipProgAnchorDur = 0;
      let pipProgAnchorTrackKey = '';
      let pipProgWasPlaying = false;
      let pipProgLastDrawnRatio = -1;

      function getPipNowMs() {
        return (typeof performance !== 'undefined' && typeof performance.now === 'function')
          ? performance.now()
          : Date.now();
      }

      function writePipProgressRatio(ratio, forceWrite = false) {
        const clamped = clamp(0, isFinite(ratio) ? ratio : 0, 1);
        if (!forceWrite && pipProgLastDrawnRatio >= 0 && Math.abs(clamped - pipProgLastDrawnRatio) < 0.00025) {
          return;
        }
        if (!pipProgressFillEl || !pipProgressFillEl.isConnected) {
          pipProgressFillEl = (typeof document !== 'undefined') ? document.getElementById('yms-pip-progress-fill') : null;
        }
        if (!pipProgressFillEl) return;
        pipProgLastDrawnRatio = clamped;
        pipProgressFillEl.style.transform = 'scaleX(' + clamped.toFixed(5) + ')';
      }

      function stopPipProgressRaf(clearCache = false) {
        if (pipProgressRafId) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pipProgressRafId);
          pipProgressRafId = 0;
        }
        if (clearCache) {
          pipProgressFillEl = null;
          pipProgLastDrawnRatio = -1;
          pipProgAnchorTrackKey = '';
          pipProgWasPlaying = false;
        }
      }

      function tickPipProgressRaf() {
        pipProgressRafId = 0;
        if (!isActive || activeBackend !== 'native-system-pip' || typeof document === 'undefined' || !document.body) {
          stopPipProgressRaf(true);
          return;
        }
        if (!document.body.classList.contains('yms-in-pip') || document.body.classList.contains('source-youtube')) {
          stopPipProgressRaf(true);
          return;
        }
        const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        if (!playingNow || !pipProgWasPlaying) {
          return;
        }
        if (pipProgAnchorDur > 0 && isFinite(pipProgAnchorDur)) {
          const elapsedSec = Math.max(0, (getPipNowMs() - pipProgAnchorPerfMs) / 1000);
          const interpolatedPos = Math.min(pipProgAnchorDur, Math.max(0, pipProgAnchorPos + elapsedSec));
          writePipProgressRatio(interpolatedPos / pipProgAnchorDur, false);
        }
        if (typeof requestAnimationFrame === 'function') {
          pipProgressRafId = requestAnimationFrame(tickPipProgressRaf);
        }
      }

      function startPipProgressRaf() {
        if (pipProgressRafId || typeof requestAnimationFrame !== 'function') return;
        pipProgressRafId = requestAnimationFrame(tickPipProgressRaf);
      }

      function syncSystemPipProgressBar(forceResync = false) {
        if (typeof document === 'undefined' || !document.body) {
          stopPipProgressRaf(true);
          return;
        }
        if (!document.body.classList.contains('yms-in-pip') || document.body.classList.contains('source-youtube')) {
          stopPipProgressRaf(true);
          return;
        }
        if (!pipProgressFillEl || !pipProgressFillEl.isConnected) {
          pipProgressFillEl = document.getElementById('yms-pip-progress-fill');
        }
        if (!pipProgressFillEl) {
          stopPipProgressRaf(false);
          return;
        }

        const nowMs = getPipNowMs();
        const curr = (typeof getActivePlaybackCurrentTime === 'function') ? Number(getActivePlaybackCurrentTime() || 0) : 0;
        const dur = (typeof getActivePlaybackDuration === 'function') ? Number(getActivePlaybackDuration() || 0) : 0;
        const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        const trackKey = String(getTrackSnapshotSafe()?.key || '');
        const safeCurr = (isFinite(curr) && curr >= 0) ? curr : 0;
        const safeDur = (isFinite(dur) && dur > 0) ? dur : 0;

        const trackChanged = trackKey !== pipProgAnchorTrackKey;
        const durChanged = Math.abs(safeDur - pipProgAnchorDur) > 0.5;
        const playStateChanged = playingNow !== pipProgWasPlaying;
        const expectedPos = pipProgWasPlaying
          ? Math.min(safeDur || Infinity, Math.max(0, pipProgAnchorPos + Math.max(0, (nowMs - pipProgAnchorPerfMs) / 1000)))
          : pipProgAnchorPos;
        const deltaSec = safeCurr - expectedPos;
        const isSmallBackwardJitter = !forceResync && !trackChanged && !durChanged && !playStateChanged && playingNow && deltaSec < 0 && Math.abs(deltaSec) < 0.20;
        const needsSnap = forceResync || trackChanged || durChanged || playStateChanged || Math.abs(deltaSec) >= 0.28 || pipProgLastDrawnRatio < 0;

        if (!isSmallBackwardJitter) {
          if (needsSnap) {
            pipProgAnchorPos = safeCurr;
            pipProgAnchorPerfMs = nowMs;
            pipProgAnchorDur = safeDur;
            pipProgAnchorTrackKey = trackKey;
            pipProgWasPlaying = playingNow;
            writePipProgressRatio(safeDur > 0 ? (safeCurr / safeDur) : 0, forceResync || trackChanged);
          } else if (!playingNow) {
            pipProgAnchorPos = safeCurr;
            pipProgAnchorPerfMs = nowMs;
            writePipProgressRatio(safeDur > 0 ? (safeCurr / safeDur) : 0, false);
          }
        }

        if (playingNow && safeDur > 0) {
          startPipProgressRaf();
        } else {
          stopPipProgressRaf(false);
        }
      }

      function scheduleSystemPipMarqueeRefresh() {
        if (pipMarqueeResizeRaf) return;
        pipMarqueeResizeRaf = requestAnimationFrame(() => {
          pipMarqueeResizeRaf = 0;
          if (typeof document !== 'undefined' && document.body &&
              document.body.classList.contains('yms-in-pip') &&
              !document.body.classList.contains('source-youtube') &&
              settings.showLyrics &&
              typeof refreshPeekLyricMarquee === 'function') {
            refreshPeekLyricMarquee();
          }
        });
      }

      function ensurePipLyricFontLoaded() {
        if (typeof document === 'undefined' || !document.head) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        if (document.getElementById('yms-pip-font-css')) return;
        const link = document.createElement('link');
        link.id = 'yms-pip-font-css';
        link.rel = 'stylesheet';
        link.href = 'https://fonts.googleapis.com/css2?family=Nunito:wght@700;800;900&display=swap';
        document.head.appendChild(link);
      }

      function onNativePipModeChanged(isInPip, meta = {}) {
        const inPip = !!isInPip;
        const transitioning = !!meta.isTransitioningToPip;
        if (typeof document !== 'undefined' && document.body) {
          document.body.classList.toggle('yms-in-pip', inPip);
        }
        syncSystemPipLyricsClass();

        if (inPip) {
          ensurePipLyricFontLoaded();
          if (!prePipAppSnapshot) {
            prePipAppSnapshot = getCurrentAppLayoutSnapshot();
            persistAppStateSnapshot(prePipAppSnapshot);
          }
          if (activeBackend === 'native-overlay' || activeBackend === 'document-pip') {
            stopSyncLoop();
          }
          activeBackend = 'native-system-pip';
          isActive = true;
          try {
            if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
            syncSystemPipProgressBar(true);
            if (typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
            scheduleSystemPipMarqueeRefresh();
          } catch (e) {}
          syncSystemPipParams(true);
          startSyncLoop();
          return;
        }

        if (transitioning) return;

        stopPipProgressRaf(true);
        if (activeBackend === 'native-system-pip') {
          isActive = false;
          activeBackend = 'none';
          stopSyncLoop();
        }

        const saved = prePipAppSnapshot || loadSavedAppStateSnapshot();
        prePipAppSnapshot = null;

        try { enforceSingleAudioEngineInvariant(); } catch (e) {}
        if (saved && saved.tab && typeof setTab === 'function') {
          const activeTabNow = document.querySelector('.tab-content.active')?.id?.replace('tab-', '') || 'player';
          if (activeTabNow !== saved.tab) {
            const navBtn = document.querySelector(`.nav-item[data-tab="${saved.tab}"]`);
            setTab(saved.tab, navBtn);
          }
          if (saved.tab === 'youtube' && saved.ytSubTab && typeof switchYouTubeSubTab === 'function') {
            switchYouTubeSubTab(saved.ytSubTab);
          }
        }
        try {
          if (typeof isAppPlayingNow === 'function' && typeof syncPlaybackUI === 'function') {
            syncPlaybackUI(!!isAppPlayingNow());
          }
        } catch (e) {}
        try {
          if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
          if (typeof refreshPeekLyricMarquee === 'function') refreshPeekLyricMarquee();
          if (typeof updateMiniPlayerVisibility === 'function') updateMiniPlayerVisibility();
          if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(150);
        } catch (e) {}
        if (hasCapacitorNativeAvailable()) {
          flushPendingNativeMediaCommands('pip-mode-exited');
        }
        syncSystemPipParams(true);
      }

      async function activateOnBackground(reason = 'visibilitychange') {
        if ((!settings.enabled && !systemPipEnabled) || isActive) return false;
        if (!hasAnyTrackLoaded()) return false;

        // Always inspect live permissions first instead of assuming grants
        let report;
        if (hasCapacitorNativeAvailable()) {
          report = await refreshNativePermissionsAsync({ interactive: false, source: reason || 'background' });
          if (!settings.enabled && !systemPipEnabled) return false;
        } else {
          report = checkAllPermissions({ interactive: false, source: 'background', skipNativeAsync: true });
        }
        const caps = detectCapabilities(report);

        // Capture exact tab/subtab/layout + playback checkpoint before moving external
        const appSnap = getCurrentAppLayoutSnapshot();
        persistAppStateSnapshot(appSnap);
        isExpanded = settings.defaultState === 'expanded';

        let nativeScreenInteractive = true;
        if (hasCapacitorNativeAvailable()) {
          const capPlugin = getCapacitorNativePlugin();
          if (capPlugin && typeof capPlugin.getNativeStatus === 'function') {
            try {
              const st = await capPlugin.getNativeStatus();
              const sc = st?.lifecycle?.screenInteractive ?? st?.bridgeState?.screenInteractive;
              const wvAlive = st?.lifecycle?.webViewAlive ?? st?.bridgeState?.webViewAlive;
              if (wvAlive === false) return false;
              if (sc === false) nativeScreenInteractive = false;
            } catch (e) {}
          }
        }

        // Custom Floating Overlay is disabled; System PiP is the sole mobile PiP surface.
        if (systemPipEnabled && caps.hasCapacitorSystemPip && caps.pipSupported) {
          try {
            await syncSystemPipParams(true);
            const capPlugin = getCapacitorNativePlugin();
            const pipSt = typeof capPlugin.getPipState === 'function' ? await capPlugin.getPipState() : null;
            if (pipSt && (pipSt.active || pipSt.isTransitioningToPip)) {
              onNativePipModeChanged(true, pipSt);
              return true;
            }
          } catch (e) {}
        } else if (caps.hasNativeSystemPip && !caps.hasCapacitorSystemPip && report.items.pip.state !== PERM_STATE.UNSUPPORTED) {
          if (report.items.pip.state === PERM_STATE.NOT_GRANTED) {
            pendingOverlayReturnWarning = true;
          } else {
            try {
              const b = getBridge();
              b.enterPictureInPicture(JSON.stringify(buildNativePayload(true)));
              activeBackend = 'native-system-pip';
              isActive = true;
              pendingOverlayReturnWarning = false;
              startSyncLoop();
              return true;
            } catch (e) {}
          }
        }

        // If Custom Overlay exists on bridge but SYSTEM_ALERT_WINDOW is Not Granted (and System PiP wasn't entered)
        if (settings.enabled && caps.hasNativeOverlay && !caps.overlayGranted) {
          pendingOverlayReturnWarning = true;
          activeBackend = 'none';
          isActive = false;
          return false;
        }

        // 3. Browser Document Picture-in-Picture (real external floating OS window)
        if (settings.enabled && caps.hasDocPip) {
          return await openDocumentPipWindow();
        }

        // 4. Stock FreeWebToApk WebView without Native Bridge: NEVER fake an in-app HTML overlay
        activeBackend = 'none';
        isActive = false;
        return false;
      }

      async function openDocumentPipWindow() {
        if (!window.documentPictureInPicture || typeof window.documentPictureInPicture.requestWindow !== 'function') {
          return false;
        }
        try {
          if (docPipWin && !docPipWin.closed) {
            docPipWin.focus();
            return true;
          }
          const lyricCheck = getSyncedLyricWindow((typeof getActivePlaybackCurrentTime === 'function') ? getActivePlaybackCurrentTime() : 0);
          const initW = isExpanded ? 368 : 112;
          const initH = isExpanded ? (lyricCheck.hasLyrics ? 168 : 144) : 136;
          const pipWin = await window.documentPictureInPicture.requestWindow({ width: initW, height: initH });
          docPipWin = pipWin;
          activeBackend = 'document-pip';
          isActive = true;
          docPipApi = mountExternalPipUI(pipWin);
          startSyncLoop();
          pipWin.addEventListener('pagehide', () => {
            docPipWin = null;
            docPipApi = null;
            if (activeBackend === 'document-pip') {
              isActive = false;
              activeBackend = 'none';
              stopSyncLoop();
            }
          });
          return true;
        } catch (err) {
          // Browsers reject background Document PiP calls without user gesture
          return false;
        }
      }

      async function launchExternalDocPiP() {
        if (!hasAnyTrackLoaded()) {
          if (typeof showToast === 'function') showToast('Hãy phát một bài hát trước khi mở Document PiP');
          return false;
        }
        persistAppStateSnapshot(getCurrentAppLayoutSnapshot());
        isExpanded = settings.defaultState === 'expanded';
        const ok = await openDocumentPipWindow();
        if (!ok && typeof showToast === 'function') {
          showToast('Trình duyệt hiện tại chưa hỗ trợ mở Document Picture-in-Picture.');
        }
        return ok;
      }

      function closeExternalPip(reason = 'foreground') {
        const prevBackend = activeBackend;
        stopSyncLoop();
        nativeUpdateInFlight = false;
        const capPlugin = getCapacitorNativePlugin();
        if (prevBackend === 'native-overlay' && capPlugin && capPlugin.isAvailable() && typeof capPlugin.stopFloating === 'function') {
          try {
            Promise.resolve(capPlugin.stopFloating()).then((res) => {
              if (res && res.state && typeof res.state === 'object') {
                let changed = false;
                if (res.state.side === 'left' || res.state.side === 'right') {
                  settings.side = res.state.side;
                  changed = true;
                }
                if (typeof res.state.yRatio === 'number' && isFinite(res.state.yRatio)) {
                  settings.yRatio = clamp(0, res.state.yRatio, 1);
                  changed = true;
                }
                if (changed) saveSettings();
              }
            }).catch(() => {});
          } catch (e) {}
        }
        const b = getBridge();
        if (b && prevBackend === 'native-overlay' && typeof b.hideFloatingPip === 'function') {
          try { b.hideFloatingPip(); } catch (e) {}
        }
        if (docPipWin && !docPipWin.closed) {
          try { docPipWin.close(); } catch (e) {}
        }
        docPipWin = null;
        docPipApi = null;
        isActive = false;
        activeBackend = 'none';
      }

      function handlePipRestoreAction(source = 'restore') {
        const saved = loadSavedAppStateSnapshot();
        try { window.focus(); } catch (e) {}
        try { enforceSingleAudioEngineInvariant(); } catch (e) {}
        if (saved && saved.tab) {
          if (typeof setTab === 'function') {
            const navBtn = document.querySelector(`.nav-item[data-tab="${saved.tab}"]`);
            setTab(saved.tab, navBtn);
          }
          if (saved.tab === 'youtube' && saved.ytSubTab && typeof switchYouTubeSubTab === 'function') {
            switchYouTubeSubTab(saved.ytSubTab);
          }
          if (saved.playerLayout && typeof setPlayerLayout === 'function' && saved.playerLayout !== playerLayout) {
            setPlayerLayout(saved.playerLayout);
          }
        }
        if (settings.restorePlaybackState) {
          if (typeof syncPlaybackUI === 'function') {
            const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
            syncPlaybackUI(playingNow);
          }
          if (typeof syncLyricsRealTime === 'function') {
            try { syncLyricsRealTime(true); } catch (e) {}
          }
          if (typeof updateMiniPlayerVisibility === 'function') {
            try { updateMiniPlayerVisibility(); } catch (e) {}
          }
        }
        try {
          if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(200);
          persistAppStateSnapshot(getCurrentAppLayoutSnapshot());
        } catch (e) {}
        closeExternalPip(source);
        if (hasCapacitorNativeAvailable()) {
          flushPendingNativeMediaCommands(source || 'restore');
        }
        scheduleResumeRecheck(source);
      }

      function startSyncLoop() {
        if (syncTimerId) return;
        syncTimerId = setInterval(() => {
          if (!isActive) {
            stopSyncLoop();
            return;
          }
          const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
          if (!playingNow) {
            if (activeBackend === 'native-system-pip' && pipProgressRafId) {
              syncSystemPipProgressBar(false);
            }
            return;
          }
          if (activeBackend === 'native-overlay') {
            pushNativeIncrementalUpdate(false);
          } else if (activeBackend === 'document-pip' && docPipApi) {
            docPipApi.render(false);
          } else if (activeBackend === 'native-system-pip') {
            try {
              if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(false);
              syncSystemPipProgressBar(false);
            } catch (e) {}
            syncSystemPipParams(false);
          }
        }, SYNC_INTERVAL_MS);
      }

      function stopSyncLoop() {
        stopPipProgressRaf(false);
        if (syncTimerId) {
          clearInterval(syncTimerId);
          syncTimerId = null;
        }
      }

      function renderStateBadgeHtml(state) {
        if (state === PERM_STATE.GRANTED) {
          return `<span class="fpip-state-badge state-granted" role="status">✓ Đã cấp</span>`;
        }
        if (state === PERM_STATE.NOT_GRANTED) {
          return `<span class="fpip-state-badge state-not-granted" role="status">! Chưa cấp</span>`;
        }
        return `<span class="fpip-state-badge state-unsupported" role="status">⊘ Không khả dụng</span>`;
      }

      function setTextIfChanged(el, nextText) {
        if (el && el.innerText !== nextText) el.innerText = nextText;
      }

      function setClassNameIfChanged(el, nextClass) {
        if (el && el.className !== nextClass) el.className = nextClass;
      }

      function toggleClassIfChanged(el, cls, want) {
        const b = !!want;
        if (el && el.classList.contains(cls) !== b) el.classList.toggle(cls, b);
      }

      function setDisplayIfChanged(el, nextDisplay) {
        if (el && el.style.display !== nextDisplay) el.style.display = nextDisplay;
      }

      function setCheckedIfChanged(el, val) {
        const b = !!val;
        if (el && el.checked !== b) el.checked = b;
      }

      let lastPermListSig = '';
      let enableFloatingReqInFlight = false;

      function renderOverlayGuideCard(report) {
        const cardEl = document.getElementById('fpip-overlay-guide-card');
        const badgeEl = document.getElementById('fpip-overlay-guide-badge');
        const detailEl = document.getElementById('fpip-overlay-guide-detail');
        const devChip = document.getElementById('fpip-overlay-device-chip');
        const methodChip = document.getElementById('fpip-overlay-method-chip');
        const openBtn = document.getElementById('btn-fpip-overlay-open-settings');
        const stepsEl = document.getElementById('fpip-overlay-guide-steps');
        if (!cardEl || !report) return;

        const item = report.items.overlay;
        const ovRaw = nativeCheckCache?.permissions?.overlay || {};
        const isGranted = item.state === PERM_STATE.GRANTED;
        const isNotGranted = item.state === PERM_STATE.NOT_GRANTED;
        const stateCls = isGranted ? 'state-granted' : (isNotGranted ? 'state-not-granted' : 'state-unsupported');

        toggleClassIfChanged(cardEl, 'state-granted', isGranted);
        toggleClassIfChanged(cardEl, 'state-not-granted', isNotGranted);
        toggleClassIfChanged(cardEl, 'state-unsupported', !isGranted && !isNotGranted);

        if (badgeEl) {
          setClassNameIfChanged(badgeEl, 'fpip-state-badge ' + stateCls);
          setTextIfChanged(
            badgeEl,
            isGranted ? '✓ Đã cấp' : (isNotGranted ? '! Chưa cấp' : '⊘ Không khả dụng')
          );
        }

        if (devChip) {
          const model = report.deviceInfo?.model || (report.env.isColorOsUa ? 'OnePlus / ColorOS' : (report.env.isAndroid ? 'Android' : 'Web Browser'));
          const romTxt = report.env.isColorOsUa ? (report.deviceInfo?.colorOsVersion ? ` · ColorOS ${report.deviceInfo.colorOsVersion}` : ' · ColorOS') : '';
          const sdkTxt = report.deviceInfo?.androidRelease ? ` · Android ${report.deviceInfo.androidRelease}` : '';
          setTextIfChanged(devChip, `Thiết bị: ${model}${romTxt}${sdkTxt}`);
        }

        if (methodChip) {
          let nextMethodTxt = 'Nguồn: Không có Native Plugin';
          if (report.env.capacitorNativePresent) {
            const intentLabel = ovRaw.preferredIntentType === 'android_standard_package_overlay'
              ? 'Intent chuẩn Android'
              : (ovRaw.preferredIntentType ? ovRaw.preferredIntentType : 'YMSNative Kotlin');
            nextMethodTxt = `Nguồn: ${intentLabel}`;
          } else if (report.env.legacyBridgePresent) {
            nextMethodTxt = 'Nguồn: WebView Bridge';
          }
          setTextIfChanged(methodChip, nextMethodTxt);
        }

        setTextIfChanged(detailEl, item.detail || '');

        if (openBtn) {
          let nextBtnActive = false;
          let nextBtnText = '';
          let nextBtnDisabled = false;
          if (isGranted) {
            nextBtnActive = false;
            nextBtnText = 'Xem cài đặt Overlay';
            nextBtnDisabled = false;
          } else if (isNotGranted) {
            nextBtnActive = true;
            nextBtnText = 'Mở cài đặt Overlay';
            nextBtnDisabled = false;
          } else {
            nextBtnActive = false;
            nextBtnText = report.env.capacitorNativePresent ? 'Không khả dụng' : 'Cần bản APK Capacitor';
            nextBtnDisabled = !report.env.capacitorNativePresent && !report.env.legacyBridgePresent;
          }
          toggleClassIfChanged(openBtn, 'active', nextBtnActive);
          setTextIfChanged(openBtn, nextBtnText);
          if (openBtn.disabled !== nextBtnDisabled) openBtn.disabled = nextBtnDisabled;
        }

        if (stepsEl) {
          const showSteps = overlayStepsForceVisible !== null
            ? !!overlayStepsForceVisible
            : (isNotGranted || !!manualFallbackNotice.overlay);
          setDisplayIfChanged(stepsEl, showSteps ? 'flex' : 'none');
        }
      }

      function toggleOverlayGuideSteps() {
        const stepsEl = document.getElementById('fpip-overlay-guide-steps');
        const currentlyVisible = stepsEl ? stepsEl.style.display !== 'none' : false;
        overlayStepsForceVisible = !currentlyVisible;
        if (permissionReport) renderOverlayGuideCard(permissionReport);
      }

      function togglePermissionDetails() {
        const listEl = document.getElementById('fpip-perm-list');
        const currentlyExpanded = listEl ? !listEl.hidden : !!permDetailsExpanded;
        permDetailsExpanded = !currentlyExpanded;
        if (permissionReport) renderPermissionSetup(permissionReport);
      }

      function renderPermissionSetup(report) {
        const listEl = document.getElementById('fpip-perm-list');
        const summaryEl = document.getElementById('fpip-perm-summary');
        const envPillEl = document.getElementById('fpip-perm-env-pill');
        const detailsBtn = document.getElementById('btn-fpip-toggle-perm-details');
        if (!listEl || !report) return;

        renderOverlayGuideCard(report);

        const items = [report.items.pip, report.items.background, report.items.battery];
        const grantedCount = items.filter(i => i.state === PERM_STATE.GRANTED).length;
        const missingItems = items.filter(i => i.state === PERM_STATE.NOT_GRANTED);

        const shortNameMap = {
          pip: 'Thu nhỏ (PiP)',
          background: 'Chạy nền (ColorOS)',
          battery: 'Không giới hạn pin'
        };

        if (envPillEl) {
          let nextEnvLimited = false;
          let nextEnvText = '';
          if (report.env.bridgePresent) {
            if (missingItems.length > 0) {
              nextEnvLimited = true;
              nextEnvText = `! ${grantedCount}/3 sẵn sàng`;
            } else {
              nextEnvLimited = false;
              nextEnvText = `✓ ${grantedCount}/3 sẵn sàng`;
            }
          } else if (report.env.hasDocPip) {
            nextEnvLimited = false;
            nextEnvText = '● Web Doc PiP';
          } else {
            nextEnvLimited = true;
            nextEnvText = 'Web / Không khả dụng';
          }
          toggleClassIfChanged(envPillEl, 'is-limited', nextEnvLimited);
          setTextIfChanged(envPillEl, nextEnvText);
        }

        if (summaryEl) {
          let nextWarn = false;
          let nextOk = false;
          let nextSumText = '';
          if (!report.env.bridgePresent) {
            nextWarn = true;
            nextSumText = 'Quyền Android chỉ khả dụng khi chạy bản APK.';
          } else if (missingItems.length > 0) {
            nextWarn = true;
            nextSumText = `Thiếu ${missingItems.length} quyền: ${missingItems.map(m => shortNameMap[m.id] || m.name.split(' (')[0]).join(', ')}.`;
          } else if (grantedCount === 3) {
            nextOk = true;
            nextSumText = 'Đầy đủ 3 quyền (PiP, Chạy nền, Pin).';
          } else {
            nextSumText = `Sẵn sàng ${grantedCount}/3 quyền khả dụng.`;
          }
          toggleClassIfChanged(summaryEl, 'is-warn', nextWarn);
          toggleClassIfChanged(summaryEl, 'is-ok', nextOk);
          setTextIfChanged(summaryEl, nextSumText);
        }

        const shouldShowList = permDetailsExpanded !== null
          ? !!permDetailsExpanded
          : (report.env.bridgePresent && missingItems.length > 0);
        if (listEl.hidden !== !shouldShowList) listEl.hidden = !shouldShowList;
        setTextIfChanged(detailsBtn, shouldShowList ? 'Thu gọn' : 'Chi tiết');

        const permListSig = items.map(i => `${i.id}:${i.state}`).join('|') + '|' + (report.env.bridgePresent ? 1 : 0);
        if (lastPermListSig !== permListSig) {
          lastPermListSig = permListSig;
          listEl.innerHTML = items.map(item => {
            const title = shortNameMap[item.id] || item.name.split(' (')[0];
            const canAct = report.env.bridgePresent || item.state !== PERM_STATE.UNSUPPORTED;
            const btnClass = item.state === PERM_STATE.NOT_GRANTED
              ? 'btn-tool active fpip-perm-mini-btn'
              : 'btn-tool fpip-perm-mini-btn';
            const btnLabel = item.state === PERM_STATE.NOT_GRANTED ? 'Cấp' : 'Mở';
            return `
              <div class="fpip-perm-row is-compact" data-perm-id="${item.id}" data-perm-state="${item.state}">
                <div class="fpip-perm-compact-left">
                  <div class="fpip-perm-title">${title}</div>
                </div>
                <div class="fpip-perm-compact-right">
                  ${renderStateBadgeHtml(item.state)}
                  ${canAct ? `<button type="button" class="${btnClass}" onclick="if (window.YMSFloatingPiP) window.YMSFloatingPiP.triggerPermissionAction('${item.id}')">${btnLabel}</button>` : ''}
                </div>
              </div>
            `;
          }).join('');
        }
      }

      function updateFloatingModeStatusUI(report = null) {
        const chk = document.getElementById('toggle-fpip-enabled');
        const pill = document.getElementById('fpip-enable-status-pill');
        setCheckedIfChanged(chk, !!settings.enabled);
        if (!pill) return;

        const r = report || permissionReport;
        const ovState = r?.items?.overlay?.state || PERM_STATE.UNSUPPORTED;
        let nextCls = 'fpip-state-badge state-not-granted';
        let nextTxt = 'Chưa kích hoạt';
        if (settings.enabled && ovState === PERM_STATE.GRANTED) {
          nextCls = 'fpip-state-badge state-granted';
          nextTxt = '✓ Đã bật';
        } else if (settings.enabled) {
          nextCls = 'fpip-state-badge state-not-granted';
          nextTxt = '! Thiếu quyền';
        } else if (ovState === PERM_STATE.UNSUPPORTED && r && !r.env.bridgePresent) {
          nextCls = 'fpip-state-badge state-unsupported';
          nextTxt = '⊘ Không khả dụng';
        }
        setClassNameIfChanged(pill, nextCls);
        setTextIfChanged(pill, nextTxt);
      }

      function updateSystemPipStatusUI(report = null) {
        const chk = document.getElementById('toggle-fpip-system-pip');
        const pill = document.getElementById('fpip-syspip-status-pill');
        setCheckedIfChanged(chk, !!systemPipEnabled);
        if (!pill) return;

        const r = report || permissionReport;
        const pipState = r?.items?.pip?.state || PERM_STATE.UNSUPPORTED;
        let nextCls = 'fpip-state-badge state-not-granted';
        let nextTxt = 'Chưa bật';
        if (systemPipEnabled && pipState === PERM_STATE.GRANTED) {
          nextCls = 'fpip-state-badge state-granted';
          nextTxt = '✓ Sẵn sàng';
        } else if (pipState === PERM_STATE.NOT_GRANTED) {
          nextCls = 'fpip-state-badge state-not-granted';
          nextTxt = '! Tắt trong App Info';
        } else if (pipState === PERM_STATE.UNSUPPORTED && r && !r.env.hasDocPip) {
          nextCls = 'fpip-state-badge state-unsupported';
          nextTxt = '⊘ Không khả dụng';
        }
        setClassNameIfChanged(pill, nextCls);
        setTextIfChanged(pill, nextTxt);
      }

      function syncSettingsUI(opts = {}) {
        setCheckedIfChanged(document.getElementById('toggle-fpip-enabled'), settings.enabled);
        setCheckedIfChanged(document.getElementById('toggle-fpip-system-pip'), systemPipEnabled);
        setCheckedIfChanged(document.getElementById('toggle-fpip-lyrics'), settings.showLyrics);
        setCheckedIfChanged(document.getElementById('toggle-fpip-lyric-anim'), settings.lyricsAnimation);
        setCheckedIfChanged(document.getElementById('toggle-fpip-autosnap'), settings.autoSnap);
        setCheckedIfChanged(document.getElementById('toggle-fpip-restore'), settings.restorePlaybackState);
        if (typeof setSegmentedActive === 'function') {
          setSegmentedActive('seg-fpip-default-state', settings.defaultState);
          setSegmentedActive('seg-fpip-anim-style', settings.animationStyle);
        }
        syncSystemPipLyricsClass();
        updateFloatingModeStatusUI(permissionReport);
        updateSystemPipStatusUI(permissionReport);
        if (!opts.skipPermissionCheck) {
          checkAllPermissions({ interactive: false, source: 'syncSettingsUI', skipNativeAsync: !!opts.skipNativeAsync });
        }
        if (!opts.skipRefreshAll && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
          YMSSettings.refreshAll();
        }
      }

      function refreshCapabilityStatus(existingReport = null) {
        const badgeEl = document.getElementById('fpip-cap-badge');
        const descEl = document.getElementById('fpip-cap-desc');
        const actionsWrap = document.getElementById('fpip-cap-actions');
        const grantBtn = document.getElementById('btn-fpip-grant-overlay');
        const sysPipBtn = document.getElementById('btn-fpip-enter-syspip');
        const launchBtn = document.getElementById('btn-fpip-launch-external');
        updateFloatingModeStatusUI(existingReport || permissionReport);
        updateSystemPipStatusUI(existingReport || permissionReport);
        if (!badgeEl || !descEl) return;

        const caps = detectCapabilities(existingReport);
        let nextLimited = false;
        let nextBadgeTxt = '';
        let nextDescTxt = '';
        let showSysPip = !!(caps.hasCapacitorSystemPip && caps.pipSupported && sysPipBtn && actionsWrap);
        let showGrant = false;
        let showLaunch = false;

        if (caps.hasNativeOverlay && caps.overlayGranted) {
          nextBadgeTxt = caps.hasCapacitorSystemPip && caps.pipSupported
            ? '● Overlay + System PiP'
            : (caps.hasCapacitorOverlay ? '● Android Floating Overlay' : '● Custom Floating Overlay');
          nextDescTxt = caps.hasCapacitorOverlay
            ? 'MusicOverlayService (WindowManager) & Android System PiP đều sẵn sàng độc lập trên thiết bị này.'
            : 'APK có AndroidMusicBridge & đã cấp SYSTEM_ALERT_WINDOW: tự bật bong bóng chat + lyric đồng bộ bên ngoài YMS.';
        } else if (caps.hasNativeSystemPip && caps.pipSupported) {
          nextBadgeTxt = '● Android System PiP';
          nextDescTxt = caps.hasNativeOverlay && !caps.overlayGranted
            ? 'Android System PiP sẵn sàng (không cần Overlay). Nếu muốn dùng Custom Floating Bubble đè lên app khác, hãy cấp thêm quyền Display over other apps.'
            : 'APK hỗ trợ Android System PiP (enterPictureInPictureMode): thu nhỏ toàn bộ trình phát khi thoát app mà không cần quyền Overlay.';
        } else if (caps.hasNativeOverlay && !caps.overlayGranted) {
          nextLimited = true;
          nextBadgeTxt = '! Thiếu quyền Overlay';
          nextDescTxt = 'Floating Overlay cần quyền "Display over other apps" (SYSTEM_ALERT_WINDOW). Nhấn Grant Permission bên dưới hoặc trong Permission Setup.';
          if (actionsWrap && grantBtn && caps.canRequestOverlayPerm) {
            showGrant = true;
          }
        } else if (caps.hasNativeSystemPip) {
          nextLimited = true;
          nextBadgeTxt = '! System PiP chưa sẵn sàng';
          nextDescTxt = caps.permissionReport.items.pip.detail || 'Kiểm tra android:supportsPictureInPicture="true" hoặc bật Ảnh trong ảnh trong App Info.';
        } else if (caps.hasDocPip) {
          nextBadgeTxt = '● Document PiP';
          nextDescTxt = 'Trình duyệt hỗ trợ Document Picture-in-Picture ngoài trang web (không có Android System PiP/Overlay trong WebView chuẩn).';
          if (actionsWrap && launchBtn) {
            showLaunch = true;
          }
        } else {
          nextLimited = true;
          nextBadgeTxt = hasCapacitorNativeAvailable() ? (caps.overlayGranted ? '● Quyền Overlay đã sẵn sàng' : '! Chưa cấp quyền Overlay') : 'WebView / Browser';
          nextDescTxt = hasCapacitorNativeAvailable()
            ? (caps.overlayGranted
              ? 'YMSNative xác nhận đã cấp Settings.canDrawOverlays(). Cửa sổ nổi sẽ được kích hoạt ở giai đoạn tiếp theo.'
              : 'Floating Mode cần quyền Hiển thị trên ứng dụng khác (Settings.canDrawOverlays). Hệ thống không tự mở Settings khi bạn chưa yêu cầu.')
            : 'Môi trường trình duyệt / WebView chưa có YMSNative Kotlin Plugin. Quyền Overlay ở trạng thái Không khả dụng và không ảnh hưởng nghe nhạc.';
        }

        const showActions = showSysPip || showGrant || showLaunch;
        toggleClassIfChanged(badgeEl, 'is-limited', nextLimited);
        setTextIfChanged(badgeEl, nextBadgeTxt);
        setTextIfChanged(descEl, nextDescTxt);
        setDisplayIfChanged(actionsWrap, showActions ? 'flex' : 'none');
        setDisplayIfChanged(grantBtn, showGrant ? 'inline-flex' : 'none');
        setDisplayIfChanged(sysPipBtn, showSysPip ? 'inline-flex' : 'none');
        setDisplayIfChanged(launchBtn, showLaunch ? 'inline-flex' : 'none');
      }

      async function handleEnableFloatingModeRequest() {
        if (enableFloatingReqInFlight) return false;
        enableFloatingReqInFlight = true;
        try {
          // Keep stored flag disabled until Overlay permission is verified, without bouncing the switch DOM mid-check
          settings.enabled = false;
          saveSettings();

          let report;
          if (hasCapacitorNativeAvailable()) {
            report = await refreshNativePermissionsAsync({ interactive: false, source: 'enable-floating-mode', suppressUiSync: true });
          } else {
            report = checkAllPermissions({ interactive: false, source: 'enable-floating-mode', skipNativeAsync: true });
          }

          const overlayState = report?.items?.overlay?.state || PERM_STATE.UNSUPPORTED;
          if (overlayState === PERM_STATE.GRANTED) {
            pendingEnableAfterOverlayGrant = false;
            settings.enabled = true;
            saveSettings();
            syncSettingsUI({ skipPermissionCheck: true });
            showOverlayToastOnce('Floating Mode đã bật (đã có quyền Overlay)');
            return true;
          }

          // Permission missing or unavailable: keep unactivated and show guide modal (never auto-open Settings!)
          settings.enabled = false;
          saveSettings();
          syncSettingsUI({ skipPermissionCheck: true });
          pendingEnableAfterOverlayGrant = (overlayState === PERM_STATE.NOT_GRANTED);
          overlayStepsForceVisible = true;
          renderPermissionSetup(report);
          openOverlayPermissionModal(report);
          return false;
        } finally {
          enableFloatingReqInFlight = false;
        }
      }

      function openOverlaySettingsFromPrompt() {
        pendingEnableAfterOverlayGrant = true;
        awaitingReturnFromOverlaySettings = true;
        return requestOverlayPermission();
      }

      function declineOverlayPermissionPrompt() {
        pendingEnableAfterOverlayGrant = false;
        awaitingReturnFromOverlaySettings = false;
        settings.enabled = false;
        saveSettings();
        closeOverlayPermissionModal(false);
        syncSettingsUI({ skipPermissionCheck: true });
        return false;
      }

      function handleOverlayModalDismissed() {
        pendingEnableAfterOverlayGrant = false;
        awaitingReturnFromOverlaySettings = false;
        if (settings.enabled && permissionReport?.items?.overlay?.state !== PERM_STATE.GRANTED) {
          settings.enabled = false;
          saveSettings();
        }
        syncSettingsUI({ skipPermissionCheck: true });
      }

      function updateSetting(key, val) {
        if (key === 'enabled') {
          if (val) {
            handleEnableFloatingModeRequest();
            return;
          }
          settings.enabled = false;
          pendingEnableAfterOverlayGrant = false;
          awaitingReturnFromOverlaySettings = false;
          saveSettings();
          syncSettingsUI({ skipPermissionCheck: true });
          if (isActive) closeExternalPip('setting-disabled');
          return;
        }

        if (key === 'defaultState') settings.defaultState = (val === 'expanded' ? 'expanded' : 'bubble');
        else if (key === 'showLyrics') settings.showLyrics = !!val;
        else if (key === 'lyricsAnimation') settings.lyricsAnimation = !!val;
        else if (key === 'animationStyle') settings.animationStyle = ['fade', 'slide', 'highlight'].includes(val) ? val : 'fade';
        else if (key === 'autoSnap') settings.autoSnap = !!val;
        else if (key === 'restorePlaybackState') settings.restorePlaybackState = !!val;

        saveSettings();
        syncSystemPipLyricsClass();
        syncSettingsUI({ skipPermissionCheck: true });

        if (isActive) {
          if (activeBackend === 'native-system-pip') {
            scheduleSystemPipMarqueeRefresh();
          } else if (activeBackend === 'native-overlay') pushNativeIncrementalUpdate(true);
          else if (activeBackend === 'document-pip' && docPipApi) docPipApi.render(true);
        }
      }

      async function requestOverlayPermission() {
        const capPlugin = getCapacitorNativePlugin();
        if (capPlugin && capPlugin.isAvailable()) {
          pendingOverlayReturnWarning = true;
          awaitingReturnFromOverlaySettings = true;
          try {
            const res = await capPlugin.requestOverlayPermission({ openSettings: true });
            if (res && res.overlay) {
              nativeCheckCache = nativeCheckCache || { available: true, permissions: {} };
              nativeCheckCache.permissions = nativeCheckCache.permissions || {};
              nativeCheckCache.permissions.overlay = res.overlay;
            }
            if (res && res.state === 'unavailable') {
              pendingOverlayReturnWarning = false;
              awaitingReturnFromOverlaySettings = false;
              pendingEnableAfterOverlayGrant = false;
              manualFallbackNotice.overlay = true;
              await refreshNativePermissionsAsync({ interactive: false, source: 'overlay-unavailable' });
              showOverlayToastOnce(res.message || 'Quyền Overlay không khả dụng trên thiết bị này');
              return false;
            }
            if (res && res.granted) {
              pendingOverlayReturnWarning = false;
              awaitingReturnFromOverlaySettings = false;
              manualFallbackNotice.overlay = false;
              if (pendingEnableAfterOverlayGrant) {
                pendingEnableAfterOverlayGrant = false;
                settings.enabled = true;
                saveSettings();
                closeOverlayPermissionModal(false);
              }
              await refreshNativePermissionsAsync({ interactive: false, source: 'overlay-granted' });
              showOverlayToastOnce(settings.enabled
                ? 'Đã cấp quyền Overlay — Floating Mode đã được kích hoạt'
                : 'Đã cấp quyền Hiển thị trên ứng dụng khác (SYSTEM_ALERT_WINDOW)');
              return true;
            }
            if (res && res.returnedFromSettings) {
              pendingOverlayReturnWarning = false;
              awaitingReturnFromOverlaySettings = false;
              pendingEnableAfterOverlayGrant = false;
              manualFallbackNotice.overlay = true;
              overlayStepsForceVisible = true;
              settings.enabled = false;
              saveSettings();
              await refreshNativePermissionsAsync({ interactive: false, source: 'overlay-returned-not-granted' });
              showOverlayToastOnce('Chưa cấp quyền Overlay — Floating Mode giữ nguyên chưa kích hoạt');
              return false;
            }
            scheduleResumeRecheck('overlay-capacitor-intent');
            return !!(res && res.success);
          } catch (e) {
            awaitingReturnFromOverlaySettings = false;
            manualFallbackNotice.overlay = true;
            if (permissionReport) renderPermissionSetup(permissionReport);
            showOverlayToastOnce('Không thể mở cài đặt Overlay tự động — xem hướng dẫn thủ công ColorOS');
            return false;
          }
        }

        const b = getBridge();
        if (b && typeof b.requestOverlayPermission === 'function') {
          try {
            b.requestOverlayPermission();
            manualFallbackNotice.overlay = false;
            pendingOverlayReturnWarning = true;
            awaitingReturnFromOverlaySettings = true;
            scheduleResumeRecheck('overlay-intent');
            return true;
          } catch (e) {}
        }
        if (b && typeof b.openAppSettings === 'function') {
          try {
            b.openAppSettings();
            manualFallbackNotice.overlay = true;
            pendingOverlayReturnWarning = true;
            awaitingReturnFromOverlaySettings = true;
            if (permissionReport) renderPermissionSetup(permissionReport);
            scheduleResumeRecheck('overlay-app-info');
            return true;
          } catch (e) {}
        }
        manualFallbackNotice.overlay = true;
        overlayStepsForceVisible = true;
        if (permissionReport) renderPermissionSetup(permissionReport);
        showOverlayToastOnce('Đang ở WebView/Browser không có Native Plugin — quyền ở trạng thái Không khả dụng');
        return false;
      }

      async function openBackgroundSettings() {
        const capPlugin = getCapacitorNativePlugin();
        if (capPlugin && capPlugin.isAvailable() && typeof capPlugin.openBackgroundSettings === 'function') {
          try {
            awaitingReturnFromOverlaySettings = true;
            const res = await capPlugin.openBackgroundSettings();
            if (res && res.success !== false && res.available !== false) {
              manualFallbackNotice.background = false;
              scheduleResumeRecheck('cap-bg-intent');
              return true;
            }
          } catch (e) {}
        }
        const b = getBridge();
        if (b && typeof b.openBackgroundSettings === 'function') {
          try {
            const res = parseBridgeValue(b.openBackgroundSettings());
            if (res !== false) {
              manualFallbackNotice.background = false;
              scheduleResumeRecheck('bg-intent');
              return true;
            }
          } catch (e) {}
        }
        const openedAppInfo = await openAppSettings();
        if (openedAppInfo) {
          manualFallbackNotice.background = true;
          if (permissionReport) renderPermissionSetup(permissionReport);
          if (typeof showToast === 'function') showToast('Đã mở App Info — chọn Mức sử dụng pin → Cho phép hoạt động nền');
          return true;
        }
        manualFallbackNotice.background = true;
        if (permissionReport) renderPermissionSetup(permissionReport);
        if (typeof showToast === 'function') showToast('Xem hướng dẫn ColorOS Background Activity ở bên dưới');
        return false;
      }

      async function openBatterySettings() {
        const capPlugin = getCapacitorNativePlugin();
        if (capPlugin && capPlugin.isAvailable() && typeof capPlugin.openBatterySettings === 'function') {
          try {
            awaitingReturnFromOverlaySettings = true;
            const res = await capPlugin.openBatterySettings();
            if (res && res.success !== false && res.available !== false) {
              manualFallbackNotice.battery = false;
              scheduleResumeRecheck('cap-battery-intent');
              return true;
            }
          } catch (e) {}
        }
        const b = getBridge();
        if (b && typeof b.openBatterySettings === 'function') {
          try {
            const res = parseBridgeValue(b.openBatterySettings());
            if (res !== false) {
              manualFallbackNotice.battery = false;
              scheduleResumeRecheck('battery-intent');
              return true;
            }
          } catch (e) {}
        }
        const openedAppInfo = await openAppSettings();
        if (openedAppInfo) {
          manualFallbackNotice.battery = true;
          if (permissionReport) renderPermissionSetup(permissionReport);
          if (typeof showToast === 'function') showToast('Đã mở App Info — đặt Tối ưu hóa pin thành Không tối ưu hóa');
          return true;
        }
        manualFallbackNotice.battery = true;
        if (permissionReport) renderPermissionSetup(permissionReport);
        if (typeof showToast === 'function') showToast('Xem hướng dẫn Battery Optimization cho OnePlus / ColorOS bên dưới');
        return false;
      }

      async function openAppSettings() {
        const capPlugin = getCapacitorNativePlugin();
        if (capPlugin && capPlugin.isAvailable() && typeof capPlugin.openAppSettings === 'function') {
          try {
            pendingOverlayReturnWarning = true;
            awaitingReturnFromOverlaySettings = true;
            const res = await capPlugin.openAppSettings();
            scheduleResumeRecheck('capacitor-app-info');
            return !!(res && res.available !== false);
          } catch (e) {}
        }
        const b = getBridge();
        if (b && typeof b.openAppSettings === 'function') {
          try {
            b.openAppSettings();
            scheduleResumeRecheck('app-info');
            return true;
          } catch (e) {}
        }
        if (typeof showToast === 'function') {
          showToast('Trình bao hiện tại không có Native App Settings — hãy mở Cài đặt → Ứng dụng → YMS');
        }
        return false;
      }

      function triggerPermissionAction(permId) {
        const report = permissionReport || checkAllPermissions({ interactive: false, source: 'action' });
        const item = report?.items?.[permId];
        if (!item) return false;

        if (permId === 'pip') {
          if (item.actionType === 'doc_pip') return launchExternalDocPiP();
          if (item.actionType === 'open_app_settings') return openAppSettings();
          return openColorOsGuideModal();
        }
        if (permId === 'overlay') {
          if (item.actionType === 'request_overlay') return requestOverlayPermission();
          manualFallbackNotice.overlay = true;
          overlayStepsForceVisible = true;
          renderPermissionSetup(report);
          return openColorOsGuideModal();
        }
        if (permId === 'background') {
          if (item.actionType === 'open_background') return openBackgroundSettings();
          manualFallbackNotice.background = true;
          renderPermissionSetup(report);
          return openColorOsGuideModal();
        }
        if (permId === 'battery') {
          if (item.actionType === 'open_battery') return openBatterySettings();
          manualFallbackNotice.battery = true;
          renderPermissionSetup(report);
          return openColorOsGuideModal();
        }
        return false;
      }

      function openColorOsGuideModal() {
        if (typeof pushOverlayState === 'function') pushOverlayState('modal');
        document.getElementById('sheet-backdrop')?.classList.add('active');
        document.getElementById('coloros-pip-guide-modal')?.classList.add('active');
        if (typeof vibrate === 'function') vibrate();
      }

      function scheduleResumeRecheck(reason = 'resume') {
        if (resumeRecheckTimer) clearTimeout(resumeRecheckTimer);
        resumeRecheckTimer = setTimeout(async () => {
          resumeRecheckTimer = null;
          if (hasCapacitorNativeAvailable()) {
            await refreshNativePermissionsAsync({ interactive: false, fromResume: true, source: reason });
            return;
          }
          const prevOverlayGranted = permissionReport?.items?.overlay?.state === PERM_STATE.GRANTED;
          const report = checkAllPermissions({ interactive: false, source: reason, skipNativeAsync: true });
          const overlayNowGranted = report.items.overlay.state === PERM_STATE.GRANTED;
          if (!overlayNowGranted && settings.enabled) {
            settings.enabled = false;
            saveSettings();
            syncSettingsUI({ skipPermissionCheck: true });
          }
          if (overlayNowGranted && pendingEnableAfterOverlayGrant) {
            pendingEnableAfterOverlayGrant = false;
            awaitingReturnFromOverlaySettings = false;
            pendingOverlayReturnWarning = false;
            settings.enabled = true;
            saveSettings();
            closeOverlayPermissionModal(false);
            syncSettingsUI({ skipPermissionCheck: true });
            showOverlayToastOnce('Đã cấp quyền Overlay — Floating Mode đã được kích hoạt');
          } else if (awaitingReturnFromOverlaySettings || pendingOverlayReturnWarning) {
            awaitingReturnFromOverlaySettings = false;
            pendingOverlayReturnWarning = false;
            if (overlayNowGranted) {
              showOverlayToastOnce('Đã cấp quyền Display over other apps');
            } else if (!prevOverlayGranted && report.items.overlay.state === PERM_STATE.NOT_GRANTED) {
              pendingEnableAfterOverlayGrant = false;
              showOverlayToastOnce('Chưa cấp quyền Overlay — Floating Mode giữ nguyên chưa kích hoạt');
            }
          }
        }, 280);
      }

      let mediaCommandChain = Promise.resolve();
      let pendingFlushInFlight = false;

      function enforceSingleAudioEngineInvariant() {
        const activeSrc = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getActiveSource === 'function')
          ? UnifiedPlaybackController.getActiveSource()
          : (document.body.classList.contains('source-youtube') ? 'youtube' : 'local');
        const hasAudioEl = (typeof audio !== 'undefined' && !!audio);
        const hasYtEngine = (typeof YouTubeEngine !== 'undefined');
        const nativeLocalActive = !!(typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative);

        if (activeSrc === 'youtube') {
          if (hasAudioEl && !audio.paused) {
            try { audio.pause(); } catch (e) {}
          }
          if (nativeLocalActive && window.YMSNativeBridge && typeof window.YMSNativeBridge.nativeSwitchToExternalSource === 'function') {
            window.NativeAudioBridgeState.usingNative = false;
            window.NativeAudioBridgeState.isPlaying = false;
            window.YMSNativeBridge.nativeSwitchToExternalSource({ source: 'youtube' }).catch(() => {});
          }
        } else if (activeSrc === 'local') {
          if (hasYtEngine && typeof YouTubeEngine.isPlaying === 'function' && YouTubeEngine.isPlaying()) {
            try { YouTubeEngine.pause(); } catch (e) {}
          }
          if (nativeLocalActive && hasAudioEl && !audio.paused) {
            try { audio.pause(); } catch (e) {}
          }
        } else {
          const audioPlaying = hasAudioEl && !audio.paused;
          const ytPlaying = hasYtEngine && typeof YouTubeEngine.isPlaying === 'function' && YouTubeEngine.isPlaying();
          if (audioPlaying && ytPlaying) {
            if (document.body.classList.contains('source-youtube')) {
              try { audio.pause(); } catch (e) {}
            } else {
              try { YouTubeEngine.pause(); } catch (e) {}
            }
          }
        }
      }

      function syncPlaybackAndPersistSnapshot(opts = {}) {
        try { enforceSingleAudioEngineInvariant(); } catch (e) {}
        const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
        try {
          if (typeof syncPlaybackUI === 'function') {
            syncPlaybackUI(playingNow);
          }
        } catch (e) {}
        try {
          if (typeof updateMiniPlayerVisibility === 'function') updateMiniPlayerVisibility();
        } catch (e) {}
        try {
          if (opts.immediateSave && typeof savePlaybackStateNow === 'function') {
            savePlaybackStateNow();
          } else if (typeof scheduleSavePlaybackState === 'function') {
            scheduleSavePlaybackState(120);
          }
          persistAppStateSnapshot(getCurrentAppLayoutSnapshot());
        } catch (e) {}
        pushNativeIncrementalUpdate(true);
        if (systemPipEnabled || activeBackend === 'native-system-pip') {
          syncSystemPipParams(true);
        }
        syncAllPlaybackSurfaces(true, {
          startIfNeeded: opts.stopService ? false : playingNow,
          reason: opts.reason || 'sync_playback_snapshot'
        });
      }

      async function executeMediaCommandSequentially(act) {
        if (act === 'play' || act === 'pause' || act === 'toggle') {
          if (!hasAnyTrackLoaded() && act === 'pause') {
            pushNativeIncrementalUpdate(true);
            return;
          }
          enforceSingleAudioEngineInvariant();
          if (typeof togglePlay === 'function') {
            const playingBefore = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
            const shouldToggle = (act === 'toggle') || (act === 'play' && !playingBefore) || (act === 'pause' && playingBefore);
            if (shouldToggle) {
              try {
                await Promise.resolve(togglePlay());
              } catch (err) {
                if (typeof syncPlaybackUI === 'function') {
                  try { syncPlaybackUI(false); } catch (e) {}
                }
              }
              await new Promise((resolve) => setTimeout(resolve, 75));
            }
          }
          syncPlaybackAndPersistSnapshot();
          return;
        }

        if (act === 'next' || act === 'prev') {
          if (!hasAnyTrackLoaded()) {
            pushNativeIncrementalUpdate(true);
            return;
          }
          lastNativeMetaSig = '';
          lastNativeLyricSig = '';
          lastNativePosSyncAt = 0;
          const fn = (act === 'next')
            ? (typeof playNext === 'function' ? playNext : null)
            : (typeof playPrev === 'function' ? playPrev : null);
          if (fn) {
            try {
              await Promise.resolve(fn());
            } catch (err) {}
            await new Promise((resolve) => setTimeout(resolve, 110));
          }
          syncPlaybackAndPersistSnapshot();
        }
      }

      async function flushPendingNativeMediaCommands(reason = 'ready') {
        if (pendingFlushInFlight) return [];
        const capPlugin = getCapacitorNativePlugin();
        if (!capPlugin || !capPlugin.isAvailable() || typeof capPlugin.consumePendingMediaCommands !== 'function') {
          return [];
        }
        pendingFlushInFlight = true;
        try {
          const res = await capPlugin.consumePendingMediaCommands({ ready: true, reason });
          const cmds = (res && Array.isArray(res.commands)) ? res.commands : [];
          for (let i = 0; i < cmds.length; i++) {
            const cmd = cmds[i];
            if (cmd && cmd.action) {
              await Promise.resolve(handleNativePipAction(cmd.action, {
                ...cmd,
                _fromCapacitorNative: true,
                _fromQueuedPending: true
              }));
            }
          }
          return cmds;
        } catch (e) {
          return [];
        } finally {
          pendingFlushInFlight = false;
        }
      }

      function handleNativePipAction(action, payloadJson) {
        const actRaw = String(action || '').trim().toLowerCase();
        const act = actRaw === 'playpause' ? 'toggle' : (actRaw === 'previous' ? 'prev' : actRaw);
        let data = {};
        if (payloadJson && typeof payloadJson === 'string') {
          try { data = JSON.parse(payloadJson); } catch (e) {}
        } else if (payloadJson && typeof payloadJson === 'object') {
          data = payloadJson;
        }
        const incomingSeq = Number((data && (data.seq || data.commandSeq || (data.state && data.state.commandSeq))) || 0);
        if (Number.isFinite(incomingSeq) && incomingSeq > lastAckCommandSeq) {
          lastAckCommandSeq = incomingSeq;
        }
        if (act === 'play' || act === 'pause' || act === 'toggle' || act === 'next' || act === 'prev') {
          mediaCommandChain = mediaCommandChain
            .then(() => executeMediaCommandSequentially(act, data))
            .catch(() => {});
          return mediaCommandChain;
        }
        if (act === 'shuffle') {
          if (typeof toggleShuffle === 'function') {
            try { toggleShuffle(); } catch (e) {}
          }
          syncPlaybackAndPersistSnapshot({ reason: 'native_shuffle' });
          return Promise.resolve();
        }
        if (act === 'repeat') {
          if (typeof toggleRepeat === 'function') {
            try { toggleRepeat(); } catch (e) {}
          }
          syncPlaybackAndPersistSnapshot({ reason: 'native_repeat' });
          return Promise.resolve();
        }
        if (act === 'stop') {
          enforceSingleAudioEngineInvariant();
          if (typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative) {
            window.NativeAudioBridgeState.isPlaying = false;
            if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
              window.YMSNativeBridge.sendMediaCommand('stop').catch(() => {});
            }
          }
          if (typeof audio !== 'undefined' && audio && !audio.paused) {
            try { audio.pause(); } catch (e) {}
          }
          if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.pause === 'function') {
            try { YouTubeEngine.pause(); } catch (e) {}
          }
          syncPlaybackAndPersistSnapshot({ stopService: true, immediateSave: true, reason: 'user_stop' });
          stopNativeMediaService();
          return Promise.resolve();
        }
        if (act.startsWith('seek:')) {
          const sec = parseFloat(act.slice(5));
          if (isFinite(sec)) {
            if (typeof seekActivePlayback === 'function') seekActivePlayback(sec);
            pushNativeIncrementalUpdate(true);
            syncAllPlaybackSurfaces(true, { reason: 'seek' });
          }
          return Promise.resolve();
        }
        if (act === 'seek' && isFinite(Number(data.position))) {
          if (typeof seekActivePlayback === 'function') seekActivePlayback(Number(data.position));
          pushNativeIncrementalUpdate(true);
          syncAllPlaybackSurfaces(true, { reason: 'seek' });
        } else if (act === 'expand' || act === 'collapse') {
          isExpanded = (act === 'expand');
          if (!data._fromCapacitorNative) {
            pushNativeIncrementalUpdate(true);
          } else if (isExpanded && (Date.now() - lastNativePosSyncAt) >= 1200) {
            lastNativePosSyncAt = 0;
            pushNativeIncrementalUpdate(false);
          }
        } else if (act === 'restore') {
          handlePipRestoreAction('native-long-press');
        } else if (act === 'close') {
          closeExternalPip('native-close');
        }
        return Promise.resolve();
      }

      let _lifecycleInstalled = false;
      let _pipHooksRegistered = false;

      function installLifecycle() {
        if (_lifecycleInstalled) return;
        _lifecycleInstalled = true;

        if (typeof window.YMSResumeCoordinator !== 'undefined' && typeof window.YMSResumeCoordinator.registerHooks === 'function') {
          if (!_pipHooksRegistered) {
            _pipHooksRegistered = true;
            window.YMSResumeCoordinator.registerHooks({
              onBeforeBackground: (ctx) => {
                activateOnBackground((ctx && ctx.reason) || 'visibilitychange');
              },
              onBeforeReconcile: () => {
                if (isActive) closeExternalPip('foreground-visible');
              },
              onFlushCommands: async (ctx) => {
                if (hasCapacitorNativeAvailable()) {
                  await flushPendingNativeMediaCommands((ctx && ctx.source) || 'resume');
                }
              },
              onForegroundReconciled: (ctx) => {
                const activeSourceNow = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getActiveSource === 'function')
                  ? UnifiedPlaybackController.getActiveSource()
                  : 'local';
                if (!(ctx && ctx.nativeOwnsPlayback) && activeSourceNow === 'youtube') {
                  const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
                  syncAllPlaybackSurfaces(true, { startIfNeeded: playingNow, reason: (ctx && ctx.source) || 'resume' });
                }
                scheduleResumeRecheck((ctx && ctx.source) || 'resume');
              }
            });
          }
        } else {
          document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
              activateOnBackground('visibilitychange');
            } else {
              if (isActive) closeExternalPip('foreground-visible');
              scheduleResumeRecheck('visibility_visible');
            }
          });
          window.addEventListener('pagehide', () => activateOnBackground('pagehide'));
          window.addEventListener('pageshow', () => {
            if (!document.hidden) {
              if (isActive) closeExternalPip('pageshow');
              scheduleResumeRecheck('pageshow');
            }
          });
          window.addEventListener('focus', () => {
            if (!document.hidden) scheduleResumeRecheck('window-focus');
          });
          window.onNativeAppBackgrounded = () => activateOnBackground('native-background');
        }

        window.onNativeAppForegrounded = () => handlePipRestoreAction('native-foreground');
        window.onNativePipAction = (action, payload) => handleNativePipAction(action, payload);

        const installNativeListener = () => {
          if (nativeListenerInstalled) return;
          const capPlugin = getCapacitorNativePlugin();
          if (capPlugin && capPlugin.isAvailable() && typeof capPlugin.addListener === 'function') {
            nativeListenerInstalled = true;
            capPlugin.addListener('overlayPermissionChanged', (ev) => {
              if (ev && ev.overlay) {
                nativeCheckCache = nativeCheckCache || { available: true, permissions: {} };
                nativeCheckCache.permissions = nativeCheckCache.permissions || {};
                nativeCheckCache.permissions.overlay = ev.overlay;
                if (typeof ev.androidSdk === 'number') nativeCheckCache.androidSdk = ev.androidSdk;
                if (typeof ev.androidRelease === 'string') nativeCheckCache.androidRelease = ev.androidRelease;
                if (typeof ev.isColorOs === 'boolean') nativeCheckCache.isColorOs = ev.isColorOs;
              }
              if (ev && ev.overlayStateSnapshot && typeof ev.overlayStateSnapshot === 'object') {
                const snap = ev.overlayStateSnapshot;
                let changed = false;
                if (snap.side === 'left' || snap.side === 'right') {
                  settings.side = snap.side;
                  changed = true;
                }
                if (typeof snap.yRatio === 'number' && isFinite(snap.yRatio)) {
                  settings.yRatio = clamp(0, snap.yRatio, 1);
                  changed = true;
                }
                if (changed) saveSettings();
                if (!document.hidden && (isActive || ev.overlayShowing)) {
                  handlePipRestoreAction('native-resume');
                }
              }
              if (!ev || typeof ev.pendingMediaCommandCount === 'undefined' || Number(ev.pendingMediaCommandCount || 0) > 0) {
                flushPendingNativeMediaCommands('native-resume-event');
              } else if (!document.hidden) {
                const nativeOwns = !!(typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative);
                if (!nativeOwns) {
                  const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
                  syncAllPlaybackSurfaces(true, { startIfNeeded: playingNow, reason: 'native_resume_sync' });
                }
              }
              refreshNativePermissionsAsync({
                interactive: false,
                fromResume: !!(ev && ev.returningFromOverlaySettings),
                source: 'native-resume-event'
              });
            });

            capPlugin.addListener('floatingOverlayAction', (ev) => {
              if (!ev || !ev.action) return;
              if (ev.state && typeof ev.state === 'object') {
                let changed = false;
                if (ev.state.side === 'left' || ev.state.side === 'right') {
                  settings.side = ev.state.side;
                  changed = true;
                }
                if (typeof ev.state.yRatio === 'number' && isFinite(ev.state.yRatio)) {
                  settings.yRatio = clamp(0, ev.state.yRatio, 1);
                  changed = true;
                }
                if (changed) saveSettings();
              }
              handleNativePipAction(ev.action, { ...ev, _fromCapacitorNative: true });
            });

            if (typeof capPlugin.addListener === 'function') {
              capPlugin.addListener('pipModeChanged', (ev) => {
                if (!ev) return;
                onNativePipModeChanged(!!(ev.isInPictureInPictureMode || ev.active), ev);
              });
            }

            if (window.YMSDiag) {
              window.YMSDiag.registerListener('fpip:overlayPermissionChanged');
              window.YMSDiag.registerListener('fpip:floatingOverlayAction');
              window.YMSDiag.registerListener('fpip:pipModeChanged');
            }

            if (typeof capPlugin.getPipState === 'function') {
              Promise.resolve(capPlugin.getPipState()).then((st) => {
                if (st && (st.isInPictureInPictureMode || st.active)) {
                  onNativePipModeChanged(true, st);
                } else {
                  syncSystemPipParams(true);
                }
              }).catch(() => {});
            }

            flushPendingNativeMediaCommands('listener-installed');
          }
        };
        installNativeListener();
        if (!nativeListenerInstalled && typeof window !== 'undefined') {
          window.addEventListener('DOMContentLoaded', () => {
            installNativeListener();
            if (hasCapacitorNativeAvailable()) refreshNativePermissionsAsync({ interactive: false, source: 'dom-ready' });
          }, { once: true });
        }
        if (typeof window !== 'undefined') {
          window.addEventListener('resize', () => {
            scheduleSystemPipMarqueeRefresh();
          }, { passive: true });
        }

        // Live state propagation across all external surfaces via single unified state hub
        const pushImmediateExternalUpdate = () => {
          if (typeof window !== 'undefined' && window._ymsApplyingNativeSnapshot) return;
          const nativeOwns = !!(typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative);
          if (!nativeOwns) {
            const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
            syncAllPlaybackSurfaces(true, { startIfNeeded: playingNow, reason: 'immediate_external_update' });
          }
          if (!isActive) return;
          if (activeBackend === 'document-pip' && docPipApi) docPipApi.render(true);
        };

        if (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.syncYouTubeNowPlayingUI === 'function' && !UnifiedPlaybackController.syncYouTubeNowPlayingUI.__ymsFpipV2) {
          const prevYtUi = UnifiedPlaybackController.syncYouTubeNowPlayingUI;
          UnifiedPlaybackController.syncYouTubeNowPlayingUI = function(track, activeToken, opts) {
            const res = prevYtUi(track, activeToken, opts);
            pushImmediateExternalUpdate();
            return res;
          };
          UnifiedPlaybackController.syncYouTubeNowPlayingUI.__ymsFpipV2 = true;
        }

        if (typeof audio !== 'undefined' && audio && !audio.dataset.ymsFpipBound) {
          audio.dataset.ymsFpipBound = '1';
          const onWvAudioEvent = () => {
            if (typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative) return;
            pushImmediateExternalUpdate();
          };
          audio.addEventListener('play', onWvAudioEvent);
          audio.addEventListener('pause', onWvAudioEvent);
          audio.addEventListener('loadedmetadata', onWvAudioEvent);
        }
      }

      let initialized = false;
      function init() {
        if (initialized) return;
        initialized = true;
        syncSettingsUI();
        installLifecycle();
        if (hasCapacitorNativeAvailable()) {
          refreshNativePermissionsAsync({ interactive: false, source: 'init' });
          const reconcilePromise = (typeof window.YMSResumeCoordinator !== 'undefined' && typeof window.YMSResumeCoordinator.awaitActiveOrReconcile === 'function')
            ? Promise.resolve(window.YMSResumeCoordinator.awaitActiveOrReconcile('pip_init'))
            : ((typeof window.reconcileWithNativePlaybackState === 'function')
                ? Promise.resolve(window.reconcileWithNativePlaybackState('pip_init'))
                : Promise.resolve(null));
          reconcilePromise.then((snap) => {
            if (snap && snap.nativeEngineActive && snap.hasTrack) {
              return;
            }
            const hasLoaded = (typeof hasAnyTrackLoaded === 'function') ? !!hasAnyTrackLoaded() : false;
            if (hasLoaded) {
              const playingNow = (typeof isAppPlayingNow === 'function') ? !!isAppPlayingNow() : false;
              syncAllPlaybackSurfaces(true, { startIfNeeded: playingNow, reason: 'init' });
            }
          }).catch(() => {});
        }
      }

      return {
        init,
        PERM_STATE,
        activateOnBackground,
        closeExternalPip,
        handlePipRestoreAction,
        handleNativePipAction,
        launchExternalDocPiP,
        mountExternalPipUI,
        checkAllPermissions,
        recheckPermissions,
        detectCapabilities,
        requestOverlayPermission,
        openOverlaySettingsFromPrompt,
        declineOverlayPermissionPrompt,
        handleOverlayModalDismissed,
        openBackgroundSettings,
        openBatterySettings,
        openAppSettings,
        toggleOverlayGuideSteps,
        togglePermissionDetails,
        triggerPermissionAction,
        openColorOsGuideModal,
        refreshCapabilityStatus,
        syncSettingsUI,
        updateSetting,
        toggleSystemPip,
        enterSystemPipNow,
        syncSystemPipParams,
        syncAllPlaybackSurfaces,
        buildUnifiedPlaybackPayload,
        syncNativeMediaService,
        startNativeMediaService,
        stopNativeMediaService,
        getMediaServiceStatus,
        onNativePipModeChanged,
        isSystemPipEnabled: () => !!systemPipEnabled,
        getPermissionReport: () => permissionReport,
        getSettings: () => ({ ...settings }),
        getState: () => ({
          active: isActive,
          backend: activeBackend,
          expanded: isExpanded,
          systemPipEnabled: !!systemPipEnabled,
          mediaServiceStarted: !!mediaServiceStarted,
          pendingEnableAfterOverlayGrant,
          capturedAppState,
          permissionReport
        }),
        getSyncedLyricWindow,
        onTrackSwitched,
        notifyLyricsStateChanged,
        notifyPositionSeek,
        flushPendingNativeMediaCommands,
        enforceSingleAudioEngineInvariant
      };
    })();
    window.YMSFloatingPiP = YMSFloatingPiP;
