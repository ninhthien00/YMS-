/* ==========================================================================
   YMSNativeBridge — Unified Capacitor 9.1.0 & Native Android Bridge
   - Separates Web browser runtime vs Capacitor Android Native runtime cleanly
   - Resolves official Capacitor plugins (App, Browser, Network, Preferences)
     plus custom Kotlin 'YMSNative' plugin without modifying Kotlin signatures
   - Never simulates native APIs when unavailable (returns PLUGIN_UNAVAILABLE)
   - Exposes both window.YMSNativeBridge and window.YMSNative (for Kotlin callbacks)
   ========================================================================== */
(function (root) {
  'use strict';

  var PLUGIN_NAME = 'YMSNative';
  var DEFAULT_TIMEOUT_MS = 8000;
  var INTERACTIVE_TIMEOUT_MS = 120000;

  var ANDROID_API_REQUIREMENTS = {
    overlay: 23,       // Android 6.0 (M)
    pip: 26,           // Android 8.0 (O)
    mediaService: 26,  // Android 8.0 (O)
    notifications: 33  // Android 13 (Tiramisu)
  };

  var cachedNativeStatus = null;

  function logWarn(msg, err) {
    if (root.YMSLogger && typeof root.YMSLogger.warn === 'function') {
      root.YMSLogger.warn('YMSNativeBridge', msg, err);
    } else if (typeof console !== 'undefined' && console.warn) {
      console.warn('[YMSNativeBridge] ' + msg, err || '');
    }
  }

  function getCapacitorObject() {
    try {
      if (root && root.Capacitor) return root.Capacitor;
      if (typeof window !== 'undefined' && window.Capacitor) return window.Capacitor;
    } catch (_err) {}
    return null;
  }

  function getPlatform() {
    var cap = getCapacitorObject();
    try {
      if (cap && typeof cap.getPlatform === 'function') {
        return String(cap.getPlatform() || 'web');
      }
    } catch (_err) {}
    return 'web';
  }

  function isNativePlatform() {
    var cap = getCapacitorObject();
    if (!cap) return false;
    try {
      if (typeof cap.isNativePlatform === 'function') return !!cap.isNativePlatform();
      return getPlatform() !== 'web';
    } catch (_err) {
      return false;
    }
  }

  function isNativeAndroid() {
    return isNativePlatform() && getPlatform() === 'android';
  }

  function isAndroid() {
    return isNativeAndroid();
  }

  function isWeb() {
    return !isNativePlatform();
  }

  function parseAndroidVersionFromUA() {
    try {
      var ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? String(navigator.userAgent) : '';
      var match = ua.match(/Android\s+(\d+)(?:\.(\d+))?/i);
      if (!match) {
        return { isAndroidUA: false, majorVersion: null, release: null };
      }
      var major = parseInt(match[1], 10);
      return {
        isAndroidUA: true,
        majorVersion: Number.isFinite(major) ? major : null,
        release: match[2] ? (match[1] + '.' + match[2]) : match[1]
      };
    } catch (_err) {
      return { isAndroidUA: false, majorVersion: null, release: null };
    }
  }

  function estimateApiLevelFromRelease(majorVersion) {
    if (!Number.isFinite(majorVersion)) return null;
    var map = {
      6: 23, 7: 24, 8: 26, 9: 28, 10: 29,
      11: 30, 12: 31, 13: 33, 14: 34, 15: 35, 16: 36
    };
    return Object.prototype.hasOwnProperty.call(map, majorVersion) ? map[majorVersion] : null;
  }

  function getAndroidVersionInfo() {
    var uaInfo = parseAndroidVersionFromUA();
    var nativeSdk = cachedNativeStatus && Number.isFinite(Number(cachedNativeStatus.androidSdk))
      ? Number(cachedNativeStatus.androidSdk)
      : null;
    var nativeRelease = cachedNativeStatus && cachedNativeStatus.androidRelease
      ? String(cachedNativeStatus.androidRelease)
      : null;

    var sdk = nativeSdk !== null ? nativeSdk : estimateApiLevelFromRelease(uaInfo.majorVersion);
    return {
      isAndroid: isNativeAndroid() || uaInfo.isAndroidUA,
      androidSdk: sdk,
      androidRelease: nativeRelease || uaInfo.release,
      source: nativeSdk !== null ? 'native' : (uaInfo.isAndroidUA ? 'user_agent_estimate' : 'non_android')
    };
  }

  function meetsAndroidApi(minSdk) {
    var info = getAndroidVersionInfo();
    if (!info.isAndroid || info.androidSdk === null) return false;
    return info.androidSdk >= minSdk;
  }

  var cachedPluginEntries = Object.create(null);

  function resolveCapPlugin(pluginName) {
    var cap = getCapacitorObject();
    if (!cap) return null;
    try {
      if (cap.Plugins && cap.Plugins[pluginName]) {
        return cap.Plugins[pluginName];
      }
      var cached = cachedPluginEntries[pluginName];
      if (cached && cached.cap === cap && cached.plugin) {
        return cached.plugin;
      }
      if (typeof cap.registerPlugin === 'function') {
        var plugin = null;
        if (pluginName === PLUGIN_NAME && isNativeAndroid()) {
          plugin = cap.registerPlugin(pluginName);
        } else if (typeof cap.isPluginAvailable === 'function' && cap.isPluginAvailable(pluginName)) {
          plugin = cap.registerPlugin(pluginName);
        } else {
          var headers = Array.isArray(cap.PluginHeaders) ? cap.PluginHeaders : [];
          var registered = headers.some(function (h) { return h && h.name === pluginName; });
          if (registered) {
            plugin = cap.registerPlugin(pluginName);
          }
        }
        if (plugin) {
          cachedPluginEntries[pluginName] = { cap: cap, plugin: plugin };
          return plugin;
        }
      }
    } catch (_err) {}
    return null;
  }

  function resolvePluginInstance() {
    return resolveCapPlugin(PLUGIN_NAME);
  }

  function isAvailable() {
    if (!isNativeAndroid()) return false;
    return !!resolvePluginInstance();
  }

  function splitScanArgs(paramsOrOptions, maybeOptions, defaultOpts) {
    var raw = normalizePayload(paramsOrOptions);
    var extractedOpts = {};
    var cleanParams = {};
    var optionKeys = { timeoutMs: true, strict: true, minSdk: true };
    Object.keys(raw).forEach(function (k) {
      if (optionKeys[k]) {
        extractedOpts[k] = raw[k];
      } else {
        cleanParams[k] = raw[k];
      }
    });
    return {
      params: cleanParams,
      options: Object.assign({}, defaultOpts || {}, extractedOpts, maybeOptions || {})
    };
  }

  function supports(featureName) {
    var f = String(featureName || '').toLowerCase();
    var nativeAvail = isAvailable();
    if (f === 'mediastore' || f === 'saf' || f === 'overlay' || f === 'mediaservice') {
      if (!nativeAvail) return false;
      if (f === 'overlay') return meetsAndroidApi(ANDROID_API_REQUIREMENTS.overlay) || cachedNativeStatus === null;
      if (f === 'mediaservice') return meetsAndroidApi(ANDROID_API_REQUIREMENTS.mediaService) || cachedNativeStatus === null;
      return true;
    }
    if (f === 'pip') {
      if (nativeAvail) return meetsAndroidApi(ANDROID_API_REQUIREMENTS.pip) || cachedNativeStatus === null;
      return typeof document !== 'undefined' && typeof window !== 'undefined' &&
        !!(window.documentPictureInPicture && typeof window.documentPictureInPicture.requestWindow === 'function');
    }
    if (f === 'externalauth') {
      return (nativeAvail && typeof resolvePluginInstance().openExternalAuthUrl === 'function') ||
        !!resolveCapPlugin('Browser');
    }
    if (f === 'capacitorapp' || f === 'capacitornetwork') return nativeAvail || !!resolveCapPlugin(f === 'capacitorapp' ? 'App' : 'Network');
    if (f === 'capacitorbrowser') return !!resolveCapPlugin('Browser') || (nativeAvail && typeof resolvePluginInstance().openExternalAuthUrl === 'function');
    if (f === 'capacitorpreferences') return !!resolveCapPlugin('Preferences');
    return nativeAvail;
  }

  function normalizePayload(payload) {
    if (payload === null || payload === undefined) return {};
    if (typeof payload === 'object' && !Array.isArray(payload)) return payload;
    return { value: payload };
  }

  function buildUnavailableResult(methodName, extra) {
    var versionInfo = getAndroidVersionInfo();
    var out = {
      available: false,
      success: false,
      implemented: false,
      bridgeConnected: false,
      method: methodName,
      platform: getPlatform(),
      androidSdk: versionInfo.androidSdk,
      androidRelease: versionInfo.androidRelease,
      code: 'PLUGIN_UNAVAILABLE',
      message: 'Capacitor plugin "' + PLUGIN_NAME + '" is unavailable in the current environment.'
    };
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    }
    return out;
  }

  function normalizeNativeError(methodName, err) {
    var versionInfo = getAndroidVersionInfo();
    var msg = (err && typeof err.message === 'string' && err.message) ? err.message : String(err || 'Unknown native plugin error');
    var code = (err && typeof err.code === 'string' && err.code) ? err.code : 'NATIVE_CALL_ERROR';
    return {
      available: isAvailable(),
      success: false,
      implemented: false,
      bridgeConnected: isAvailable(),
      method: methodName,
      platform: getPlatform(),
      androidSdk: versionInfo.androidSdk,
      androidRelease: versionInfo.androidRelease,
      code: code,
      message: msg,
      error: { code: code, message: msg }
    };
  }

  function withTimeout(promise, timeoutMs, methodName) {
    if (!timeoutMs || timeoutMs <= 0) return promise;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var timeoutErr = new Error('Native call "' + PLUGIN_NAME + '.' + methodName + '()" timed out after ' + timeoutMs + 'ms');
        timeoutErr.code = 'NATIVE_TIMEOUT';
        reject(timeoutErr);
      }, timeoutMs);

      Promise.resolve(promise).then(
        function (val) { clearTimeout(timer); resolve(val); },
        function (err) { clearTimeout(timer); reject(err); }
      );
    });
  }

  function invokeNative(methodName, payload, options) {
    var opts = options || {};
    var timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    var strict = !!opts.strict;
    var minSdk = Number.isFinite(opts.minSdk) ? opts.minSdk : null;

    return new Promise(function (resolve, reject) {
      try {
        var plugin = resolvePluginInstance();
        if (!plugin || typeof plugin[methodName] !== 'function' || !isNativeAndroid()) {
          var unavailable = buildUnavailableResult(methodName);
          if (strict) {
            var unavailErr = new Error(unavailable.message);
            unavailErr.code = unavailable.code;
            reject(unavailErr);
            return;
          }
          resolve(unavailable);
          return;
        }

        if (minSdk !== null) {
          var versionInfo = getAndroidVersionInfo();
          if (versionInfo.androidSdk !== null && versionInfo.androidSdk < minSdk) {
            var unsupported = {
              available: true,
              success: false,
              implemented: false,
              bridgeConnected: true,
              method: methodName,
              platform: 'android',
              androidSdk: versionInfo.androidSdk,
              requiredSdk: minSdk,
              code: 'UNSUPPORTED_ANDROID_VERSION',
              message: 'Method "' + methodName + '" requires Android API ' + minSdk + ' or higher (current: ' + versionInfo.androidSdk + ').'
            };
            if (strict) {
              var sdkErr = new Error(unsupported.message);
              sdkErr.code = unsupported.code;
              reject(sdkErr);
              return;
            }
            resolve(unsupported);
            return;
          }
        }

        var safePayload = normalizePayload(payload);
        var nativePromise = plugin[methodName](safePayload);

        withTimeout(nativePromise, timeoutMs, methodName).then(
          function (res) {
            var out = (res && typeof res === 'object') ? Object.assign({ available: true }, res) : { available: true, result: res };
            if (methodName === 'getNativeStatus' && out && out.androidSdk) {
              cachedNativeStatus = out;
            }
            resolve(out);
          },
          function (err) {
            logWarn(methodName + ' failed', err);
            if (strict) { reject(err); return; }
            resolve(normalizeNativeError(methodName, err));
          }
        );
      } catch (syncErr) {
        logWarn(methodName + ' threw synchronously', syncErr);
        if (strict) { reject(syncErr); return; }
        resolve(normalizeNativeError(methodName, syncErr));
      }
    });
  }

  function convertFileSrc(uri) {
    var raw = uri ? String(uri) : '';
    if (!raw) return '';
    var cap = getCapacitorObject();
    try {
      if (cap && typeof cap.convertFileSrc === 'function') {
        return cap.convertFileSrc(raw);
      }
    } catch (_err) {}
    return raw;
  }

  var api = {
    pluginName: PLUGIN_NAME,
    ANDROID_API_REQUIREMENTS: ANDROID_API_REQUIREMENTS,

    /* Environment & Capability Detection */
    isAvailable: isAvailable,
    isNativePlatform: isNativePlatform,
    isNativeAndroid: isNativeAndroid,
    isAndroid: isAndroid,
    isWeb: isWeb,
    getPlatform: getPlatform,
    getAndroidVersionInfo: getAndroidVersionInfo,
    meetsAndroidApi: meetsAndroidApi,
    supports: supports,
    getCapacitorPlugin: resolveCapPlugin,

    /* High-level Semantic Native Bridge APIs */
    scanDeviceMusic: function (paramsOrOptions, options) {
      var callSpec = splitScanArgs(paramsOrOptions, options, { timeoutMs: 60000 });
      return invokeNative('scanAllMusic', callSpec.params, callSpec.options);
    },
    getMediaStoreLibrary: function (paramsOrOptions, options) {
      var callSpec = splitScanArgs(paramsOrOptions, options, { timeoutMs: 45000 });
      return invokeNative('scanMediaStore', callSpec.params, callSpec.options);
    },
    pickFolder: function (paramsOrOptions, options) {
      var callSpec = splitScanArgs(paramsOrOptions, options, { timeoutMs: INTERACTIVE_TIMEOUT_MS });
      return invokeNative('pickMusicFolder', callSpec.params, callSpec.options);
    },
    playFromUri: function (uri) {
      var raw = uri ? String(uri) : '';
      if (!raw) return { ok: false, playableUrl: '', rawUri: '', error: 'EMPTY_URI' };
      return {
        ok: true,
        rawUri: raw,
        playableUrl: convertFileSrc(raw),
        isNative: isNativeAndroid()
      };
    },
    openExternalOAuth: function (authUrl, options) {
      var urlStr = authUrl ? String(authUrl) : '';
      if (!urlStr) return Promise.resolve({ ok: false, code: 'EMPTY_AUTH_URL' });
      var plugin = resolvePluginInstance();
      if (isNativeAndroid() && plugin && typeof plugin.openExternalAuthUrl === 'function') {
        return invokeNative('openExternalAuthUrl', { url: urlStr }, Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {}));
      }
      var browser = resolveCapPlugin('Browser');
      if (browser && typeof browser.open === 'function') {
        return Promise.resolve(browser.open({ url: urlStr })).then(function () {
          return { available: true, success: true, launched: true, backend: 'capacitor_browser' };
        }).catch(function (err) {
          return normalizeNativeError('Browser.open', err);
        });
      }
      return Promise.resolve(buildUnavailableResult('openExternalOAuth'));
    },

    /* Permissions & Android System Settings */
    checkPermissions: function (options) {
      return invokeNative('checkPermissions', {}, options);
    },
    requestAudioStoragePermission: function (options) {
      return invokeNative('requestAudioStoragePermission', {}, Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {}));
    },
    requestStoragePermission: function (options) {
      return api.requestAudioStoragePermission(options);
    },
    requestNotificationPermission: function (options) {
      return invokeNative('requestNotificationPermission', {}, Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {}));
    },
    checkOverlayPermission: function (options) {
      return invokeNative('checkPermissions', {}, options).then(function (res) {
        if (!res || !res.available) {
          return Object.assign({}, res || buildUnavailableResult('checkOverlayPermission'), {
            method: 'checkOverlayPermission',
            state: 'unavailable',
            supported: false,
            granted: false
          });
        }
        var ov = (res.permissions && res.permissions.overlay) ? res.permissions.overlay : {};
        var rawState = String(ov.state || (ov.granted ? 'granted' : 'not_granted')).toLowerCase();
        var state = rawState === 'granted' ? 'granted' : (rawState === 'not_granted' ? 'not_granted' : 'unavailable');
        return {
          available: true,
          success: state !== 'unavailable',
          supported: ov.supported !== undefined ? !!ov.supported : state !== 'unavailable',
          granted: state === 'granted' && !!ov.granted,
          state: state,
          manifestDeclared: ov.manifestDeclared,
          apiSupported: ov.apiSupported,
          settingsIntentResolvable: ov.settingsIntentResolvable,
          preferredIntentType: ov.preferredIntentType || '',
          hasColorOsFallback: !!ov.hasColorOsFallback,
          appOpsAllowed: ov.appOpsAllowed,
          isColorOs: !!res.isColorOs,
          colorOsVersion: res.colorOsVersion || '',
          androidSdk: res.androidSdk,
          androidRelease: res.androidRelease,
          model: res.model || '',
          reason: ov.reason || '',
          overlay: ov
        };
      });
    },
    requestOverlayPermission: function (payload, options) {
      var opts = Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS, minSdk: ANDROID_API_REQUIREMENTS.overlay }, options || {});
      return invokeNative('requestOverlayPermission', normalizePayload(payload), opts);
    },
    openAppSettings: function (options) {
      var opts = Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {});
      return invokeNative('openAppSettings', {}, opts);
    },
    openBackgroundSettings: function (options) {
      var opts = Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {});
      return invokeNative('openBackgroundSettings', {}, opts);
    },
    openBatterySettings: function (options) {
      var opts = Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {});
      return invokeNative('openBatterySettings', {}, opts);
    },

    /* Custom Plugin Events & Listeners */
    addListener: function (eventName, listenerFunc) {
      try {
        var plugin = resolvePluginInstance();
        if (plugin && typeof plugin.addListener === 'function' && typeof listenerFunc === 'function' && isNativeAndroid()) {
          return Promise.resolve(plugin.addListener(String(eventName || ''), listenerFunc));
        }
      } catch (_err) {}
      return Promise.resolve({ remove: function () { return Promise.resolve(); } });
    },

    /* Floating Overlay & Lyrics */
    startFloating: function (payload, options) {
      return invokeNative('startFloating', normalizePayload(payload), Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.overlay }, options || {}));
    },
    updateFloating: function (payload, options) {
      return invokeNative('updateFloating', normalizePayload(payload), Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.overlay }, options || {}));
    },
    stopFloating: function (options) {
      return invokeNative('stopFloating', {}, options);
    },
    getOverlayState: function (options) {
      return invokeNative('getOverlayState', {}, options);
    },

    /* System PiP */
    enterPiP: function (payload, options) {
      return invokeNative('enterPiP', normalizePayload(payload), Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.pip }, options || {}));
    },
    updatePiP: function (payload, options) {
      return invokeNative('updatePiP', normalizePayload(payload), Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.pip }, options || {}));
    },
    getPipState: function (options) {
      return invokeNative('getPipState', {}, Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.pip }, options || {}));
    },

    /* Unified Media Service, Notification & Lockscreen Controls */
    syncUnifiedPlaybackState: function (payload, options) {
      return invokeNative('syncUnifiedPlaybackState', normalizePayload(payload), options);
    },
    getUnifiedPlaybackState: function (payloadOrOptions, maybeOptions) {
      var raw = normalizePayload(payloadOrOptions);
      if (!maybeOptions && (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs') || Object.prototype.hasOwnProperty.call(raw, 'strict'))) {
        return invokeNative('getUnifiedPlaybackState', {}, raw);
      }
      return invokeNative('getUnifiedPlaybackState', raw, maybeOptions);
    },
    startMediaService: function (payload, options) {
      return invokeNative('startMediaService', normalizePayload(payload), Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.mediaService }, options || {}));
    },
    updateMediaState: function (payload, options) {
      return invokeNative('updateMediaState', normalizePayload(payload), Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.mediaService }, options || {}));
    },
    stopMediaService: function (options) {
      return invokeNative('stopMediaService', {}, Object.assign({ minSdk: ANDROID_API_REQUIREMENTS.mediaService }, options || {}));
    },
    getMediaServiceStatus: function (options) {
      return invokeNative('getMediaServiceStatus', {}, options);
    },
    sendMediaCommand: function (commandOrPayload, options) {
      var payload = (typeof commandOrPayload === 'string') ? { command: commandOrPayload } : normalizePayload(commandOrPayload);
      return invokeNative('sendMediaCommand', payload, options);
    },
    consumePendingMediaCommands: function (payload, options) {
      return invokeNative('consumePendingMediaCommands', normalizePayload(payload), options);
    },
    getNativeStatus: function (options) {
      return invokeNative('getNativeStatus', {}, options);
    },

    /* Native Local Audio Engine (Media3 ExoPlayer) */
    nativeLoadQueueAndPlay: function (payload, options) {
      return invokeNative('nativeLoadQueueAndPlay', normalizePayload(payload), Object.assign({ timeoutMs: 12000 }, options || {}));
    },
    nativePlayIndex: function (payload, options) {
      return invokeNative('nativePlayIndex', normalizePayload(payload), options);
    },
    nativeUpdateQueue: function (payload, options) {
      return invokeNative('nativeUpdateQueue', normalizePayload(payload), Object.assign({ timeoutMs: 12000 }, options || {}));
    },
    nativeSetPlaybackModes: function (payload, options) {
      return invokeNative('nativeSetPlaybackModes', normalizePayload(payload), options);
    },
    nativeSyncEqualizer: function (payload, options) {
      return invokeNative('nativeSyncEqualizer', normalizePayload(payload), options);
    },
    nativeSetSleepTimer: function (payload, options) {
      var raw = (typeof payload === 'string') ? { mode: payload } : normalizePayload(payload);
      return invokeNative('nativeSetSleepTimer', raw, options);
    },
    nativeSwitchToExternalSource: function (payload, options) {
      var raw = (typeof payload === 'string') ? { source: payload } : normalizePayload(payload);
      return invokeNative('nativeSwitchToExternalSource', raw, options);
    },
    nativeGetPlaybackSnapshot: function (payloadOrOptions, maybeOptions) {
      var raw = normalizePayload(payloadOrOptions);
      if (!maybeOptions && (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs') || Object.prototype.hasOwnProperty.call(raw, 'strict'))) {
        return invokeNative('nativeGetPlaybackSnapshot', {}, raw);
      }
      return invokeNative('nativeGetPlaybackSnapshot', raw, maybeOptions);
    },
    setDiagnosticsEnabled: function (enabled, options) {
      return invokeNative('setDiagnosticsEnabled', { enabled: !!enabled }, options);
    },
    getDiagnosticLogs: function (options) {
      return invokeNative('getDiagnosticLogs', {}, options);
    },
    clearDiagnosticLogs: function (options) {
      return invokeNative('clearDiagnosticLogs', {}, options);
    },
    nativePlay: function (options) {
      return api.sendMediaCommand('play', options);
    },
    nativePause: function (options) {
      return api.sendMediaCommand('pause', options);
    },
    nativeStop: function (options) {
      return api.sendMediaCommand('stop', options);
    },
    onNativePlaybackStateChanged: function (cb) {
      return api.addListener('nativePlaybackStateChanged', cb);
    },
    onNativePlaybackError: function (cb) {
      return api.addListener('nativePlaybackError', cb);
    },

    /* MediaStore, SAF Storage, Lazy Hydration & URI Playback */
    convertFileSrc: convertFileSrc,
    hasPersistedMusicAccess: function (options) {
      return invokeNative('hasPersistedMusicAccess', {}, options);
    },
    scanMediaStore: function (paramsOrOptions, options) {
      var callSpec = splitScanArgs(paramsOrOptions, options, { timeoutMs: 45000 });
      return invokeNative('scanMediaStore', callSpec.params, callSpec.options);
    },
    scanSafLibraries: function (paramsOrOptions, options) {
      var callSpec = splitScanArgs(paramsOrOptions, options, { timeoutMs: 60000 });
      return invokeNative('scanSafLibraries', callSpec.params, callSpec.options);
    },
    scanAllMusic: function (paramsOrOptions, options) {
      var callSpec = splitScanArgs(paramsOrOptions, options, { timeoutMs: 60000 });
      return invokeNative('scanAllMusic', callSpec.params, callSpec.options);
    },
    pickMusicFolder: function (paramsOrOptions, options) {
      var callSpec = splitScanArgs(paramsOrOptions, options, { timeoutMs: INTERACTIVE_TIMEOUT_MS });
      return invokeNative('pickMusicFolder', callSpec.params, callSpec.options);
    },
    pickMusicFiles: function (options) {
      return invokeNative('pickMusicFiles', {}, Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {}));
    },
    getTrackCover: function (payload, options) {
      return invokeNative('getTrackCover', normalizePayload(payload), options);
    },
    getTrackMetadata: function (payload, options) {
      return invokeNative('getTrackMetadata', normalizePayload(payload), options);
    },
    getTrackMetadataBatch: function (payload, options) {
      return invokeNative('getTrackMetadataBatch', normalizePayload(payload), Object.assign({ timeoutMs: 20000 }, options || {}));
    },
    getTrackLyrics: function (payload, options) {
      return invokeNative('getTrackLyrics', normalizePayload(payload), options);
    },
    translateLyrics: function (payload, options) {
      return invokeNative('translateLyrics', normalizePayload(payload), Object.assign({ timeoutMs: 16000 }, options || {}));
    },

    /* OAuth PKCE External Browser */
    openExternalAuthUrl: function (payload, options) {
      return invokeNative('openExternalAuthUrl', normalizePayload(payload), Object.assign({ timeoutMs: INTERACTIVE_TIMEOUT_MS }, options || {}));
    },
    consumePendingOAuthCallback: function (options) {
      return invokeNative('consumePendingOAuthCallback', {}, options);
    },

    /* Native Lifecycle, Hardware Back, Noisy Audio & Network Status */
    onAppUrlOpen: function (cb) {
      if (typeof cb !== 'function') return Promise.resolve({ remove: function () { return Promise.resolve(); } });
      var plugin = resolvePluginInstance();
      if (isNativeAndroid() && plugin && typeof plugin.addListener === 'function') {
        return Promise.resolve(plugin.addListener('appUrlOpen', cb));
      }
      var appPlugin = resolveCapPlugin('App');
      if (appPlugin && typeof appPlugin.addListener === 'function') {
        return Promise.resolve(appPlugin.addListener('appUrlOpen', cb));
      }
      return Promise.resolve({ remove: function () { return Promise.resolve(); } });
    },
    onAppStateChange: function (cb) {
      if (typeof cb !== 'function') return Promise.resolve({ remove: function () { return Promise.resolve(); } });
      var plugin = resolvePluginInstance();
      if (isNativeAndroid() && plugin && typeof plugin.addListener === 'function') {
        return Promise.resolve(plugin.addListener('appStateChange', cb));
      }
      var appPlugin = resolveCapPlugin('App');
      if (appPlugin && typeof appPlugin.addListener === 'function') {
        return Promise.resolve(appPlugin.addListener('appStateChange', cb));
      }
      if (typeof document !== 'undefined' && document.addEventListener) {
        var visHandler = function () { cb({ isActive: !document.hidden }); };
        document.addEventListener('visibilitychange', visHandler);
        return Promise.resolve({ remove: function () { document.removeEventListener('visibilitychange', visHandler); return Promise.resolve(); } });
      }
      return Promise.resolve({ remove: function () { return Promise.resolve(); } });
    },
    onBackButton: function (cb) {
      if (typeof cb !== 'function') return Promise.resolve({ remove: function () { return Promise.resolve(); } });
      var plugin = resolvePluginInstance();
      if (isNativeAndroid() && plugin && typeof plugin.addListener === 'function') {
        return Promise.resolve(plugin.addListener('backButtonPressed', cb));
      }
      var appPlugin = resolveCapPlugin('App');
      if (appPlugin && typeof appPlugin.addListener === 'function') {
        return Promise.resolve(appPlugin.addListener('backButton', cb));
      }
      return Promise.resolve({ remove: function () { return Promise.resolve(); } });
    },
    onAudioBecomingNoisy: function (cb) {
      if (typeof cb !== 'function') return Promise.resolve({ remove: function () { return Promise.resolve(); } });
      var plugin = resolvePluginInstance();
      if (isNativeAndroid() && plugin && typeof plugin.addListener === 'function') {
        return Promise.resolve(plugin.addListener('audioBecomingNoisy', cb));
      }
      return Promise.resolve({ remove: function () { return Promise.resolve(); } });
    },
    getNetworkStatus: function () {
      var plugin = resolvePluginInstance();
      if (isNativeAndroid() && plugin && typeof plugin.getNetworkStatus === 'function') {
        return invokeNative('getNetworkStatus', {}, { timeoutMs: 3000 }).catch(function () {
          return { connected: typeof navigator !== 'undefined' ? !!navigator.onLine : true, connectionType: 'unknown' };
        });
      }
      var net = resolveCapPlugin('Network');
      if (net && typeof net.getStatus === 'function') {
        return Promise.resolve(net.getStatus()).catch(function () {
          return { connected: typeof navigator !== 'undefined' ? !!navigator.onLine : true, connectionType: 'unknown' };
        });
      }
      return Promise.resolve({
        connected: typeof navigator !== 'undefined' ? !!navigator.onLine : true,
        connectionType: 'browser'
      });
    },
    onNetworkChange: function (cb) {
      if (typeof cb !== 'function') return Promise.resolve({ remove: function () { return Promise.resolve(); } });
      var plugin = resolvePluginInstance();
      if (isNativeAndroid() && plugin && typeof plugin.addListener === 'function') {
        return Promise.resolve(plugin.addListener('networkStatusChanged', cb));
      }
      var net = resolveCapPlugin('Network');
      if (net && typeof net.addListener === 'function') {
        return Promise.resolve(net.addListener('networkStatusChange', cb));
      }
      if (typeof window !== 'undefined' && window.addEventListener) {
        var onUp = function () { cb({ connected: true, connectionType: 'browser' }); };
        var onDown = function () { cb({ connected: false, connectionType: 'none' }); };
        window.addEventListener('online', onUp);
        window.addEventListener('offline', onDown);
        return Promise.resolve({
          remove: function () {
            window.removeEventListener('online', onUp);
            window.removeEventListener('offline', onDown);
            return Promise.resolve();
          }
        });
      }
      return Promise.resolve({ remove: function () { return Promise.resolve(); } });
    },
    getPreference: function (key, fallback) {
      var prefs = resolveCapPlugin('Preferences');
      if (prefs && typeof prefs.get === 'function') {
        return Promise.resolve(prefs.get({ key: String(key) })).then(function (r) {
          return (r && r.value !== null && r.value !== undefined) ? r.value : fallback;
        }).catch(function () { return fallback; });
      }
      return Promise.resolve(root.safeGetStorage ? root.safeGetStorage(key, fallback) : fallback);
    },
    setPreference: function (key, value) {
      if (/(access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|code[_-]?verifier)/i.test(String(key || ''))) {
        return Promise.resolve(false);
      }
      var prefs = resolveCapPlugin('Preferences');
      if (prefs && typeof prefs.set === 'function') {
        return Promise.resolve(prefs.set({ key: String(key), value: String(value) })).then(function () { return true; }).catch(function () { return false; });
      }
      if (root.safeSetStorage) root.safeSetStorage(key, String(value));
      return Promise.resolve(true);
    }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.YMSNativeBridge = api;
    root.YMSNative = api;
    root.hasNativeMusicBridge = function () {
      if (isAvailable()) return true;
      var legacy = root.AndroidMusicBridge || root.AndroidBridge || null;
      return !!(legacy && (
        typeof legacy.scanAllMusic === 'function' ||
        typeof legacy.scanSafLibraries === 'function' ||
        typeof legacy.scanMediaStore === 'function' ||
        typeof legacy.pickMusicFolder === 'function'
      ));
    };
    root.hasCapacitorLocalMusicBridge = function () {
      return !!(isAvailable() && typeof api.pickMusicFolder === 'function');
    };
    root.getAndroidBridge = function () {
      var legacy = root.AndroidMusicBridge || root.AndroidBridge || null;
      if (legacy) return legacy;
      return isAvailable() ? api : null;
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
