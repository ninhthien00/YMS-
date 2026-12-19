/* ==========================================================================
   YMS Music Player — Application Bootstrap & Lifecycle Coordinator
   - Deterministic DOMContentLoaded initialization order across all modules
   - Zero duplicate listeners; safe against immediate or deferred execution
   ========================================================================== */
(function (root) {
  'use strict';

  var booted = false;

  function safeCall(fnName, args) {
    var fn = root[fnName];
    if (typeof fn !== 'function') {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[YMSInit] Thiếu hoặc chưa nạp hàm:', fnName);
      }
      return undefined;
    }
    if (typeof root.YMSSafeRun === 'function') {
      return root.YMSSafeRun('AppInit', function () {
        return fn.apply(root, args || []);
      });
    }
    try {
      return fn.apply(root, args || []);
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) {
        console.error('[YMSInit] Lỗi khi chạy ' + fnName + ':', err);
      }
      return undefined;
    }
  }

  function bootYmsApplication() {
    if (booted) return;
    booted = true;

    // 1. Mount deferred SVG templates, bind delegated events, DOM refs & Adaptive Performance
    safeCall('mountStaticTemplates');
    safeCall('initDelegatedEventHandlers');
    safeCall('initCoreDOMRefs');
    if (root.YMSPerf && typeof root.YMSPerf.init === 'function') {
      if (typeof root.YMSSafeRun === 'function') {
        root.YMSSafeRun('YMSPerf', function () { root.YMSPerf.init(); });
      } else {
        root.YMSPerf.init();
      }
      if (!root.__ymsPerfBound && typeof root.YMSPerf.onChange === 'function') {
        root.__ymsPerfBound = true;
        var buildVizPerfSig = function (p) {
          if (!p) return '';
          return [
            p.tier,
            p.visualizerEnabled !== false ? 1 : 0,
            p.visualizerAllowComplex !== false ? 1 : 0,
            p.visualizerIdleEnabled !== false ? 1 : 0,
            p.visualizerFps,
            p.visualizerDprCap,
            p.batterySaver ? 1 : 0,
            p.reducedMotion ? 1 : 0
          ].join(':');
        };
        var buildLyricPerfSig = function (p) {
          if (!p) return '';
          return [
            p.tier,
            p.lyricsBlurEnabled ? 1 : 0,
            p.lyricsBlurWindow,
            p.lyricsDomWindowRadius,
            p.lyricsSyncFps,
            p.batterySaver ? 1 : 0,
            p.reducedMotion ? 1 : 0
          ].join(':');
        };
        var buildMotionPerfSig = function (p) {
          if (!p) return '';
          return [p.tier, p.batterySaver ? 1 : 0, p.reducedMotion ? 1 : 0].join(':');
        };
        var initPerfProf = typeof root.YMSPerf.getProfile === 'function' ? root.YMSPerf.getProfile() : null;
        var lastVizPerfSig = buildVizPerfSig(initPerfProf);
        var lastLyricPerfSig = buildLyricPerfSig(initPerfProf);
        var lastMotionPerfSig = buildMotionPerfSig(initPerfProf);

        root.YMSPerf.onChange(function (prof) {
          var nextProf = prof || (typeof root.YMSPerf.getProfile === 'function' ? root.YMSPerf.getProfile() : null);
          var nextVizSig = buildVizPerfSig(nextProf);
          var nextLyricSig = buildLyricPerfSig(nextProf);
          var nextMotionSig = buildMotionPerfSig(nextProf);

          if (nextVizSig !== lastVizPerfSig) {
            lastVizPerfSig = nextVizSig;
            safeCall('resizeCanvas');
            if (typeof root.shouldRunVisualizer === 'function' && root.shouldRunVisualizer()) {
              safeCall('startVisualizerLoop');
            } else {
              var isHiddenNow = !!(typeof document !== 'undefined' && (document.hidden || (document.body && document.body.classList.contains('app-hidden'))));
              safeCall('stopVisualizerLoop', [!isHiddenNow]);
            }
          }
          if (nextMotionSig !== lastMotionPerfSig) {
            lastMotionPerfSig = nextMotionSig;
            safeCall('refreshPeekLyricMarquee');
            safeCall('ensurePlaybackSyncLoop');
          }
          if (nextLyricSig !== lastLyricPerfSig) {
            lastLyricPerfSig = nextLyricSig;
            var lyricsTabEl = document.getElementById('tab-lyrics');
            if (lyricsTabEl && lyricsTabEl.classList.contains('active') && typeof root.reflowVirtualStack === 'function') {
              root.reflowVirtualStack(true);
            }
          }
        });
      }
    }
    var nativeBootCap = (typeof root.shouldUseNativeLocalAudioEngine === 'function' && root.shouldUseNativeLocalAudioEngine());
    if (root.curIndex === -1 && !nativeBootCap) {
      try {
        if (typeof root.setBackdropCover === 'function') root.setBackdropCover('');
        else if (root.bgBlur) root.bgBlur.removeAttribute('src');
        if (root.artImg) root.artImg.src = root.defaultSvgCover;
        if (root.miniArt) root.miniArt.src = root.defaultSvgCover;
      } catch (e) {}
    }
    safeCall('updateMiniPlayerVisibility');

    // 2. Initialize audio, visualizer, lyrics, library scanner & playlist engines
    safeCall('initAudioEngine');
    safeCall('initVisualizer');
    safeCall('initLyricsEngine');
    safeCall('initLibraryScanner');
    safeCall('initPlaylistManager');

    // 3. Apply persisted visual preferences, language & theme
    if (typeof document !== 'undefined' && document.body && !document.body.classList.contains('on-player-tab')) {
      document.body.classList.add('on-player-tab');
    }
    safeCall('applyPlayerLayoutUI', [root.playerLayout]);
    safeCall('setSegmentedActive', ['seg-player-layout', root.playerLayout]);
    safeCall('setSegmentedActive', ['seg-viz-style', root.visualizerStyle]);
    safeCall('setBlurIntensity', [root.blurIntensity, true]);
    safeCall('setPlayerCoverSize', [root.playerCoverSize]);
    safeCall('setWaveformHeight', [root.waveformHeight, true]);
    safeCall('setLyricAnimSpeed', [root.lyricAnimSpeed, true]);
    safeCall('setVinylCoverRotateEnabled', [root.isVinylCoverRotateEnabled, true]);
    safeCall('applyYouTubeLyricsStyleUI');
    safeCall('applyLanguage', [root.currentLang]);
    if (typeof root.setThemeMode === 'function') {
      var savedTheme = typeof root.safeGetStorage === 'function' ? root.safeGetStorage('yms_theme_mode', 'dark') : 'dark';
      safeCall('setThemeMode', [savedTheme]);
    }
    safeCall('reapplyDynamicThemeForCurrentMode');
    safeCall('applyBackgroundSettingsToDOM');

    // 5. Hydrate IndexedDB local library immediately
    safeCall('initIndexedDB');

    // 6. Defer non-blocking secondary initializers past first paint frame
    var runDeferredBoot = function () {
      safeCall('initYouTubeEngine');
      safeCall('initGestures');
      safeCall('initBottomSheetSwipe');
      safeCall('initMainTabSwipeNavigation');
      safeCall('initVisualViewportKeyboardListener');
      safeCall('registerMediaSessionHandlers');
      safeCall('registerPlaybackUIHooks');
      safeCall('initWebViewAudioDevicesAndUnlock');

      if (root.YMSFloatingPiP && typeof root.YMSFloatingPiP.init === 'function') {
        if (typeof root.YMSSafeRun === 'function') {
          root.YMSSafeRun('FloatingPiP', function () { root.YMSFloatingPiP.init(); });
        } else {
          root.YMSFloatingPiP.init();
        }
      }
      safeCall('initSettingsModule');

      if (root.YMSResumeCoordinator && typeof root.YMSResumeCoordinator.install === 'function') {
        root.YMSResumeCoordinator.install();
      } else if (!root.__ymsAppVisibilityBound) {
        root.__ymsAppVisibilityBound = true;
        document.addEventListener('visibilitychange', function () {
          safeCall('syncDynamicBgMotion');
          if (document.hidden) {
            safeCall('stopVisualizerLoop', [true]);
            safeCall('stopPlaybackSyncLoop');
            if (root.YMSVinylRotation && typeof root.YMSVinylRotation.sync === 'function') root.YMSVinylRotation.sync();
          } else {
            if (typeof root.shouldRunVisualizer === 'function' && root.shouldRunVisualizer()) {
              safeCall('startVisualizerLoop');
            }
            if (root.YMSVinylRotation && typeof root.YMSVinylRotation.sync === 'function') root.YMSVinylRotation.sync();
            safeCall('refreshPeekLyricMarquee');
            safeCall('refreshYouTubePlayerLyrics', [true]);
            safeCall('ensurePlaybackSyncLoop');
            var lyricsTab = document.getElementById('tab-lyrics');
            if (lyricsTab && lyricsTab.classList.contains('active') && Array.isArray(root.lrcData) && root.lrcData.length > 0) {
              safeCall('syncLyricsRealTime', [true]);
            }
            if (typeof root.isAppPlayingNow === 'function' && root.isAppPlayingNow()) {
              safeCall('updateWakeLockForPlayback', [true]);
            }
          }
        });
      }

      safeCall('resizeCanvas');
      if (typeof root.shouldRunVisualizer === 'function' && root.shouldRunVisualizer()) {
        safeCall('startVisualizerLoop');
      }

      if (root.YMSBus && typeof root.YMSBus.emit === 'function') {
        root.YMSBus.emit('app:ready', { ts: Date.now() });
      }
      if (root.YMSNativeBridge &&
          typeof root.YMSNativeBridge.confirmWebViewReady === 'function' &&
          (typeof document === 'undefined' || !document.hidden)) {
        Promise.resolve(root.YMSNativeBridge.confirmWebViewReady({ reason: 'app_boot_ready' })).catch(function () {});
      }
    };

    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { setTimeout(runDeferredBoot, 0); });
    } else {
      setTimeout(runDeferredBoot, 0);
    }
  }

  root.bootYmsApplication = bootYmsApplication;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootYmsApplication, { once: true });
    } else {
      bootYmsApplication();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
