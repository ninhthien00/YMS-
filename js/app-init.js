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
    if (typeof fn !== 'function') return undefined;
    if (typeof root.YMSSafeRun === 'function') {
      return root.YMSSafeRun('AppInit', function () {
        return fn.apply(root, args || []);
      });
    }
    return fn.apply(root, args || []);
  }

  function bootYmsApplication() {
    if (booted) return;
    booted = true;

    // 1. Bind core DOM references & initialize Adaptive Performance tier
    safeCall('initCoreDOMRefs');
    if (root.YMSPerf && typeof root.YMSPerf.init === 'function') {
      if (typeof root.YMSSafeRun === 'function') {
        root.YMSSafeRun('YMSPerf', function () { root.YMSPerf.init(); });
      } else {
        root.YMSPerf.init();
      }
      if (!root.__ymsPerfBound && typeof root.YMSPerf.onChange === 'function') {
        root.__ymsPerfBound = true;
        root.YMSPerf.onChange(function () {
          safeCall('resizeCanvas');
          if (typeof root.shouldRunVisualizer === 'function' && root.shouldRunVisualizer()) {
            safeCall('startVisualizerLoop');
          } else {
            safeCall('stopVisualizerLoop', [true]);
          }
          var lyricsTabEl = document.getElementById('tab-lyrics');
          if (lyricsTabEl && lyricsTabEl.classList.contains('active') && typeof root.reflowVirtualStack === 'function') {
            root.reflowVirtualStack(true);
          }
        });
      }
    }
    if (root.curIndex === -1) {
      try {
        if (root.bgBlur) root.bgBlur.removeAttribute('src');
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
    safeCall('applyPlayerLayoutUI', [root.playerLayout]);
    safeCall('setSegmentedActive', ['seg-player-layout', root.playerLayout]);
    safeCall('setSegmentedActive', ['seg-viz-style', root.visualizerStyle]);
    safeCall('setBlurIntensity', [root.blurIntensity, true]);
    safeCall('setPlayerCoverSize', [root.playerCoverSize]);
    safeCall('applyLanguage', [root.currentLang]);
    if (typeof root.setThemeMode === 'function') {
      var savedTheme = typeof root.safeGetStorage === 'function' ? root.safeGetStorage('yms_theme_mode', 'dark') : 'dark';
      safeCall('setThemeMode', [savedTheme]);
    }

    // 4. Bind gestures, horizontal-scroll lock & viewport keyboard resize handling
    safeCall('initGestures');
    safeCall('initBottomSheetSwipe');
    safeCall('initMainTabSwipeNavigation');
    safeCall('initVisualViewportKeyboardListener');

    // 5. Hydrate IndexedDB local library & initialize YouTube / OAuth engine
    safeCall('initIndexedDB');
    safeCall('initYouTubeEngine');

    // 6. Install OS MediaSession, playback hooks & audio device / unlock listeners
    safeCall('registerMediaSessionHandlers');
    safeCall('registerPlaybackUIHooks');
    safeCall('initWebViewAudioDevicesAndUnlock');

    // 7. Initialize Floating PiP / System PiP + 5-group Settings controller
    if (root.YMSFloatingPiP && typeof root.YMSFloatingPiP.init === 'function') {
      if (typeof root.YMSSafeRun === 'function') {
        root.YMSSafeRun('FloatingPiP', function () { root.YMSFloatingPiP.init(); });
      } else {
        root.YMSFloatingPiP.init();
      }
    }
    safeCall('initSettingsModule');

    // 8. Coordinate foreground/background lifecycle for visualizer, lyrics & WakeLock
    if (!root.__ymsAppVisibilityBound) {
      root.__ymsAppVisibilityBound = true;
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
          safeCall('stopVisualizerLoop', [true]);
          safeCall('stopPlaybackSyncLoop');
        } else {
          if (typeof root.shouldRunVisualizer === 'function' && root.shouldRunVisualizer()) {
            safeCall('startVisualizerLoop');
          }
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

    // 9. Final responsive canvas pass
    safeCall('resizeCanvas');
    if (typeof root.shouldRunVisualizer === 'function' && root.shouldRunVisualizer()) {
      safeCall('startVisualizerLoop');
    }

    if (root.YMSBus && typeof root.YMSBus.emit === 'function') {
      root.YMSBus.emit('app:ready', { ts: Date.now() });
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
