/* ==========================================================================
   YMS Music Player — Unified Resume Coordinator (Single Central Pipeline)
   Phases:
     1. DETECT            -> Foreground detection & source deduplication
     2. RESTORE_CORE      -> Reconcile playback source, track ID, position, play/pause
     3. RESTORE_VISUAL    -> Restore cover, backdrop, UI state, waveform, lyrics, banners
     4. RESUME_ANIMATIONS -> Idempotently resume vinyl phase, visualizer, sync loop, bg orbs
     5. READY             -> Emit READY to YMSBus & confirm WebView READY to Native
   Guarantees:
     - Single active resume Promise (never spawns parallel resume pipelines)
     - Monotonic resumeSessionId; stale sessions abort UI updates cleanly
     - Per-phase timeout + overall watchdog so RESTORING can never hang
     - Zero duplicate listeners, zero autoplay, zero app re-initialization
   ========================================================================== */
(function (root) {
  'use strict';

  var PHASES = Object.freeze({
    DETECT: 'DETECT',
    RESTORE_CORE: 'RESTORE_CORE',
    RESTORE_VISUAL: 'RESTORE_VISUAL',
    RESUME_ANIMATIONS: 'RESUME_ANIMATIONS',
    READY: 'READY'
  });

  var STATES = Object.freeze({
    IDLE: 'IDLE',
    DETECTED: 'DETECTED',
    RESTORING_CORE: 'RESTORING_CORE',
    RESTORING_VISUAL: 'RESTORING_VISUAL',
    RESUMING_ANIMATIONS: 'RESUMING_ANIMATIONS',
    READY: 'READY',
    FAILED: 'FAILED'
  });

  var RESTORE_TIMEOUT_MS = 6000;
  var SESSION_WATCHDOG_MS = 9500;
  var SAME_EVENT_DEDUP_MS = 180;
  var FOCUS_ECHO_SUPPRESS_MS = 350;

  var HIGH_SIGNAL_SOURCES = {
    native_onAppResumed: true,
    webview_resume: true,
    overlay_permission_changed: true,
    visibility_visible: true,
    pageshow: true
  };

  var _installed = false;
  var _listenerCount = 0;
  var _sessionSeq = 0;
  var _activeSessionId = 0;
  var _activeCorrelationId = '';
  var _activeSource = '';
  var _state = STATES.IDLE;
  var _activePhase = '';
  var _inFlightPromise = null;
  var _queuedHighSignalSource = '';
  var _lastResumeCompletedAt = 0;
  var _lastEventBySource = Object.create(null);
  var _sawHiddenSinceLastResume = false;
  var _lastError = '';
  var _lastCoreState = null;
  var _resumingCleanupTimer = null;

  function beginResumingClass() {
    if (typeof document === 'undefined' || !document.body) return;
    if (_resumingCleanupTimer !== null) {
      clearTimeout(_resumingCleanupTimer);
      _resumingCleanupTimer = null;
    }
    if (!document.body.classList.contains('yms-resuming')) {
      document.body.classList.add('yms-resuming');
    }
    // Safety release so transitions can never remain suppressed if a cycle stalls
    _resumingCleanupTimer = setTimeout(function () {
      _resumingCleanupTimer = null;
      if (!_inFlightPromise && typeof document !== 'undefined' && document.body) {
        document.body.classList.remove('yms-resuming');
      }
    }, SESSION_WATCHDOG_MS + 500);
  }

  function endResumingClass(immediate) {
    if (_resumingCleanupTimer !== null) {
      clearTimeout(_resumingCleanupTimer);
      _resumingCleanupTimer = null;
    }
    if (typeof document === 'undefined' || !document.body) return;
    var removeCls = function () {
      if (typeof document !== 'undefined' && document.body) {
        document.body.classList.remove('yms-resuming');
      }
    };
    if (immediate) {
      removeCls();
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () {
        requestAnimationFrame(removeCls);
      });
    } else {
      removeCls();
    }
  }

  var _hooks = {
    onBeforeBackground: [],
    onBeforeReconcile: [],
    onRestoreCore: [],
    onFlushCommands: [],
    onRestoreVisual: [],
    onResumeAnimations: [],
    onForegroundReconciled: []
  };

  function getNow() {
    return Date.now();
  }

  function isDocumentHidden() {
    return typeof document !== 'undefined' && !!document.hidden;
  }

  function isInSystemPip() {
    return typeof document !== 'undefined' &&
      document.body &&
      document.body.classList.contains('yms-in-pip');
  }

  function isCurrentSession(sessionId) {
    return sessionId > 0 && sessionId === _activeSessionId;
  }

  function emitBus(eventName, payload) {
    if (root.YMSBus && typeof root.YMSBus.emit === 'function') {
      try { root.YMSBus.emit(eventName, payload); } catch (_e) {}
    }
  }

  function logDiag(cid, event, data) {
    if (root.YMSDiag && typeof root.YMSDiag.log === 'function') {
      try { root.YMSDiag.log(cid || _activeCorrelationId || '', event, data || {}); } catch (_e) {}
    }
  }

  function safeInvokeHookList(list, arg) {
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](arg);
      } catch (_e) {}
    }
  }

  function withTimeout(promiseOrValue, timeoutMs, label) {
    var ms = Math.max(200, Number(timeoutMs) || RESTORE_TIMEOUT_MS);
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('YMSResumeCoordinator timeout: ' + (label || 'step') + ' (' + ms + 'ms)'));
      }, ms);

      Promise.resolve(promiseOrValue).then(
        function (val) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        },
        function (err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  function invokeAsyncHooksWithTimeout(list, ctx, sessionId, label) {
    if (!list || !list.length) return Promise.resolve();
    var chain = Promise.resolve();
    for (var i = 0; i < list.length; i++) {
      (function (fn, idx) {
        chain = chain.then(function () {
          if (!isCurrentSession(sessionId)) return;
          return withTimeout(fn(ctx), RESTORE_TIMEOUT_MS, label + '#' + idx).catch(function (err) {
            _lastError = (err && err.message) ? String(err.message) : String(err);
            logDiag(ctx.correlationId, 'resume_hook_error', { label: label, index: idx, error: _lastError });
          });
        });
      })(list[i], i);
    }
    return chain;
  }

  function classifyEventSource(rawSource) {
    var src = String(rawSource || 'resume').trim() || 'resume';
    if (src === 'visibilitychange') return 'visibility_visible';
    if (src === 'native_resume' || src === 'app_resumed' || src === 'appStateChange') return 'native_onAppResumed';
    return src;
  }

  function isExplicitNativeOrWebViewSource(src) {
    return src === 'native_onAppResumed' ||
      src === 'webview_resume' ||
      src === 'overlay_permission_changed';
  }

  function shouldSuppressDuplicateEvent(src, nowTs) {
    var lastTs = _lastEventBySource[src] || 0;
    if (lastTs > 0 && (nowTs - lastTs) < SAME_EVENT_DEDUP_MS && !_sawHiddenSinceLastResume) {
      return true;
    }
    if (src === 'window_focus' &&
        !_sawHiddenSinceLastResume &&
        _lastResumeCompletedAt > 0 &&
        (nowTs - _lastResumeCompletedAt) < FOCUS_ECHO_SUPPRESS_MS) {
      return true;
    }
    return false;
  }

  function readCorePlaybackState(lastSnap) {
    // 1. Read live state from active sources directly
    var ytSnap = null;
    try {
      if (root.YouTubeEngine && typeof root.YouTubeEngine.getPlaybackSnapshot === 'function') {
        ytSnap = root.YouTubeEngine.getPlaybackSnapshot();
      }
    } catch (_e) {}

    var controllerSource = 'local';
    try {
      if (root.UnifiedPlaybackController && typeof root.UnifiedPlaybackController.getActiveSource === 'function') {
        controllerSource = root.UnifiedPlaybackController.getActiveSource() || 'local';
      }
    } catch (_e) {}

    var qState = null;
    try {
      if (root.UnifiedPlaybackController && typeof root.UnifiedPlaybackController.getQueueState === 'function') {
        qState = root.UnifiedPlaybackController.getQueueState();
      }
    } catch (_e) {}

    var nativeBridge = root.NativeAudioBridgeState || null;
    var nativeHasLiveLocal = !!(lastSnap && lastSnap.available && lastSnap.nativeEngineActive && lastSnap.hasTrack && lastSnap.source === 'local');
    var nativeLocalPlaying = !!(nativeHasLiveLocal && lastSnap.isPlaying);
    var ytHasLiveTrack = !!(ytSnap && ytSnap.videoId);
    var ytLivePlaying = !!(ytSnap && ytSnap.isPlaying);

    // 2. Determine authoritative source:
    //    - If ExoPlayer local is actively playing -> 'local'
    //    - Else if YouTube player is actively playing -> 'youtube'
    //    - Else respect current active source when it has a valid track
    var source = controllerSource;
    var stateSource = 'store';
    if (nativeLocalPlaying) {
      source = 'local';
      stateSource = (lastSnap && lastSnap.stateSource) ? String(lastSnap.stateSource) : 'exo_live';
    } else if (ytLivePlaying) {
      source = 'youtube';
      stateSource = ytSnap.stateSource || 'yt_player_live';
    } else if (controllerSource === 'youtube' && ytHasLiveTrack) {
      source = 'youtube';
      stateSource = ytSnap.stateSource || 'yt_cached';
    } else if (nativeHasLiveLocal) {
      source = 'local';
      stateSource = (lastSnap && lastSnap.stateSource) ? String(lastSnap.stateSource) : 'exo_live';
    } else if (lastSnap && lastSnap.source) {
      source = String(lastSnap.source);
    }

    var nativeOwnsPlayback = source === 'local' && !!(nativeHasLiveLocal || (nativeBridge && nativeBridge.usingNative));

    // 3. Resolve exact trackId / videoId & metadata
    var trackId = '';
    var videoId = '';
    var title = '';
    var coverSrc = '';
    var isPlaying = false;
    var positionSec = 0;
    var durationSec = 0;
    var updatedAt = getNow();
    var playbackSessionId = (lastSnap && (lastSnap.playbackSessionId || lastSnap.nativeSessionId))
      ? String(lastSnap.playbackSessionId || lastSnap.nativeSessionId)
      : (nativeBridge && nativeBridge.nativeSessionId ? String(nativeBridge.nativeSessionId) : '');

    if (source === 'youtube' && ytSnap && ytSnap.videoId) {
      videoId = ytSnap.videoId;
      trackId = ytSnap.trackId || ('yt:' + videoId);
      title = ytSnap.title || '';
      coverSrc = ytSnap.coverSrc || '';
      isPlaying = !!ytSnap.isPlaying;
      positionSec = Math.max(0, Number(ytSnap.currentTime || 0));
      durationSec = Math.max(0, Number(ytSnap.duration || 0));
      updatedAt = Number(ytSnap.updatedAt || updatedAt);
    } else if (source === 'local') {
      if (nativeHasLiveLocal && lastSnap.trackId) {
        trackId = String(lastSnap.trackId);
        title = lastSnap.title ? String(lastSnap.title) : '';
      } else if (nativeOwnsPlayback && nativeBridge && nativeBridge.trackKey) {
        trackId = String(nativeBridge.trackKey);
      }
      var idx = (typeof root.curIndex === 'number') ? root.curIndex : -1;
      var song = (idx >= 0 && Array.isArray(root.allSongs)) ? root.allSongs[idx] : null;
      if (song) {
        var songKey = String(song.key || song.fileName || song.id || idx);
        if (!trackId) trackId = songKey;
        if (songKey === trackId || !title) title = song.title || title;
        if (songKey === trackId) coverSrc = song.cover || song.thumb || '';
      }
      if (nativeHasLiveLocal) {
        isPlaying = !!lastSnap.isPlaying;
        var snapPos = Number(
          lastSnap.currentTime !== undefined ? lastSnap.currentTime
            : (lastSnap.position !== undefined ? lastSnap.position : (Number(lastSnap.positionMs || 0) / 1000))
        );
        var snapDur = Number(
          lastSnap.duration !== undefined ? lastSnap.duration : (Number(lastSnap.durationMs || 0) / 1000)
        );
        positionSec = (isFinite(snapPos) && snapPos >= 0) ? snapPos : 0;
        durationSec = (isFinite(snapDur) && snapDur > 0) ? snapDur : 0;
        updatedAt = Number(lastSnap.updatedAt || lastSnap.timestamp || updatedAt);
      } else {
        try {
          if (typeof root.isAppPlayingNow === 'function') isPlaying = !!root.isAppPlayingNow();
          if (typeof root.getActivePlaybackCurrentTime === 'function') {
            var pVal = Number(root.getActivePlaybackCurrentTime());
            if (isFinite(pVal) && pVal >= 0) positionSec = pVal;
          }
          if (typeof root.getActivePlaybackDuration === 'function') {
            var dVal = Number(root.getActivePlaybackDuration());
            if (isFinite(dVal) && dVal > 0) durationSec = dVal;
          }
        } catch (_e) {}
      }
    }

    // 4. Never allow backward currentTime jump vs previous unified snapshot on same playing track
    if (_lastCoreState &&
        _lastCoreState.source === source &&
        _lastCoreState.trackId &&
        _lastCoreState.trackId === trackId &&
        _lastCoreState.isPlaying &&
        isPlaying &&
        positionSec + 1.0 < Number(_lastCoreState.positionSec || 0)) {
      positionSec = Number(_lastCoreState.positionSec || 0);
    }
    if (durationSec > 0 && positionSec > durationSec) {
      positionSec = durationSec;
    }

    return {
      source: source,
      stateSource: stateSource,
      trackId: trackId,
      videoId: videoId,
      title: title,
      coverSrc: coverSrc,
      currentTime: positionSec,
      positionSec: positionSec,
      duration: durationSec,
      durationSec: durationSec,
      isPlaying: isPlaying,
      updatedAt: updatedAt,
      playbackSessionId: playbackSessionId,
      queueIndex: (qState && typeof qState.index === 'number') ? qState.index : -1,
      nativeOwnsPlayback: nativeOwnsPlayback,
      trackGeneration: nativeBridge ? Number(nativeBridge.trackGeneration || 0) : 0
    };
  }

  function restoreVisualState(coreState, sessionId, ctx) {
    if (!isCurrentSession(sessionId)) return;
    if (isDocumentHidden() && !isInSystemPip()) return;

    // 1. Cover & Backdrop (diff-safe, zero flicker when already synced)
    try {
      if (coreState.trackId) {
        var covState = root._ymsActiveCoverState;
        var needCoverRestore = !covState ||
          covState.trackKey !== coreState.trackId ||
          !covState.src;
        if (needCoverRestore && coreState.coverSrc && typeof root.applyActivePlayerCover === 'function') {
          root.applyActivePlayerCover(coreState.coverSrc, coreState.trackId, { applyTheme: true });
        } else if (covState && covState.src && typeof root.setBackdropCover === 'function') {
          var bgRawNow = root.bgBlur ? (root.bgBlur._ymsRawCover || '') : '';
          var bgHasSrc = !!(root.bgBlur && root.bgBlur.getAttribute && root.bgBlur.getAttribute('src'));
          if (root.bgBlur && (!bgHasSrc || bgRawNow !== covState.src)) {
            root.setBackdropCover(covState.src);
          }
        }
      } else if (typeof root.ensureDefaultIdlePlayerVisuals === 'function') {
        root.ensureDefaultIdlePlayerVisuals();
      }
    } catch (_e) {}

    // 2. Core Player UI & Mini Player visibility (idempotent)
    try {
      if (typeof root.updateMiniPlayerVisibility === 'function') root.updateMiniPlayerVisibility();
      if (typeof root.syncPlaybackUI === 'function') root.syncPlaybackUI(!!coreState.isPlaying);
    } catch (_e) {}

    // 3. Waveform progress & time labels (never interrupt active user scrubbing)
    try {
      if (!root.isSeekScrubbing && typeof document !== 'undefined') {
        if (coreState.durationSec > 0 && typeof root.updateWaveformProgress === 'function') {
          root.updateWaveformProgress(Math.max(0, Math.min(1, coreState.positionSec / coreState.durationSec)));
        }
        if (typeof root.fmtTime === 'function') {
          var currEl = document.getElementById('time-curr');
          var durEl = document.getElementById('time-dur');
          var currTxt = root.fmtTime(coreState.positionSec);
          var durTxt = root.fmtTime(coreState.durationSec);
          if (currEl && currEl.innerText !== currTxt) currEl.innerText = currTxt;
          if (durEl && coreState.durationSec > 0 && durEl.innerText !== durTxt) durEl.innerText = durTxt;
        }
      }
    } catch (_e) {}

    // 4. Lyrics, Marquee & YouTube lyrics overlays (preserve transform & active line when unchanged)
    try {
      if (typeof root.refreshPeekLyricMarquee === 'function') root.refreshPeekLyricMarquee();
      if (typeof document !== 'undefined' && document.body && document.body.classList.contains('on-player-tab') && typeof root.checkTitleMarquee === 'function') {
        root.checkTitleMarquee();
      }
      if (typeof root.refreshYouTubePlayerLyrics === 'function') root.refreshYouTubePlayerLyrics(false);
      var lyricsTab = typeof document !== 'undefined' ? document.getElementById('tab-lyrics') : null;
      if (lyricsTab && lyricsTab.classList.contains('active') && Array.isArray(root.lrcData) && root.lrcData.length > 0 && typeof root.syncLyricsRealTime === 'function') {
        root.syncLyricsRealTime(false);
      }
    } catch (_e) {}

    // 5. Network / offline banners
    try {
      if (typeof root.updateNetworkBadge === 'function') root.updateNetworkBadge();
      if (typeof root.updateYouTubeOfflineBanner === 'function') root.updateYouTubeOfflineBanner();
    } catch (_e) {}

    safeInvokeHookList(_hooks.onRestoreVisual, ctx);
  }

  function resumeAnimationsState(coreState, sessionId, ctx) {
    if (!isCurrentSession(sessionId)) return;
    if (isDocumentHidden() && !isInSystemPip()) return;

    // 1. Dynamic background orbs (preserves existing Web Animation timelines)
    try {
      if (typeof root.syncDynamicBgMotion === 'function') root.syncDynamicBgMotion();
    } catch (_e) {}

    // 2. Vinyl rotation (exact phase preservation — never resets angle)
    try {
      if (root.YMSVinylRotation && typeof root.YMSVinylRotation.sync === 'function') {
        root.YMSVinylRotation.sync(coreState.isPlaying);
      }
    } catch (_e) {}

    // 3. Visualizer loop (idempotent — skips if rAF is already active)
    try {
      if (typeof root.shouldRunVisualizer === 'function' && root.shouldRunVisualizer() && typeof root.startVisualizerLoop === 'function') {
        root.startVisualizerLoop();
      }
    } catch (_e) {}

    // 4. Playback / lyric sync loop (idempotent — skips if rAF is already active)
    try {
      if (typeof root.ensurePlaybackSyncLoop === 'function') root.ensurePlaybackSyncLoop();
    } catch (_e) {}

    // 5. Wake lock only when actively playing
    try {
      if (coreState.isPlaying && typeof root.updateWakeLockForPlayback === 'function') {
        root.updateWakeLockForPlayback(true);
      }
    } catch (_e) {}

    safeInvokeHookList(_hooks.onResumeAnimations, ctx);
  }

  async function runSingleCycle(initialSource) {
    var activeSource = classifyEventSource(initialSource);
    var lastSnap = null;
    var watchdogTimer = null;

    while (true) {
      _queuedHighSignalSource = '';
      var sessionId = ++_sessionSeq;
      _activeSessionId = sessionId;
      _activeSource = activeSource;
      _lastError = '';
      var resumeMode = (activeSource === 'renderer_recovery')
        ? 'renderer_recovery'
        : ((activeSource === 'activity_recreation') ? 'activity_recreation' : 'normal_resume');
      var cycleFinalized = false;
      var visualRestoreDone = false;
      var cid = (root.YMSDiag && typeof root.YMSDiag.beginResumeCycle === 'function')
        ? root.YMSDiag.beginResumeCycle(activeSource, { resumeSessionId: sessionId, mode: resumeMode })
        : ('res_' + sessionId + '_' + getNow());
      _activeCorrelationId = cid;

      var watchdogExpired = false;
      clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(function () {
        if (!isCurrentSession(sessionId)) return;
        watchdogExpired = true;
        cycleFinalized = true;
        _state = STATES.FAILED;
        _activePhase = '';
        _lastError = 'session_watchdog_timeout';
        if (root.YMSDiag && typeof root.YMSDiag.recordResumeTimeout === 'function') {
          root.YMSDiag.recordResumeTimeout(cid, 'session_watchdog_timeout');
        }
        logDiag(cid, 'resume_watchdog_timeout', { sessionId: sessionId, source: activeSource });
      }, SESSION_WATCHDOG_MS);

      try {
        // ============================================================
        // PHASE 1: DETECT
        // ============================================================
        _state = STATES.DETECTED;
        _activePhase = PHASES.DETECT;
        _sawHiddenSinceLastResume = false;
        if (typeof document !== 'undefined' && document.body) {
          document.body.classList.remove('app-hidden');
        }
        beginResumingClass();
        var baseCtx = {
          source: activeSource,
          sessionId: sessionId,
          correlationId: cid,
          phase: PHASES.DETECT
        };
        emitBus('resume:phase', baseCtx);
        safeInvokeHookList(_hooks.onBeforeReconcile, baseCtx);

        if (isCurrentSession(sessionId) && !watchdogExpired) {
          // ============================================================
          // PHASE 2: RESTORE CORE STATE
          // ============================================================
          _state = STATES.RESTORING_CORE;
          _activePhase = PHASES.RESTORE_CORE;
          var coreCtx = {
            source: activeSource,
            sessionId: sessionId,
            correlationId: cid,
            phase: PHASES.RESTORE_CORE
          };
          emitBus('resume:phase', coreCtx);

          if (typeof root.reconcileWithNativePlaybackState === 'function') {
            try {
              lastSnap = await withTimeout(
                root.reconcileWithNativePlaybackState(activeSource, cid),
                RESTORE_TIMEOUT_MS,
                'reconcileWithNativePlaybackState'
              );
            } catch (err) {
              _lastError = (err && err.message) ? String(err.message) : String(err);
              if (_lastError.indexOf('timeout') !== -1 && root.YMSDiag && typeof root.YMSDiag.recordAnomaly === 'function') {
                root.YMSDiag.recordAnomaly('resume_timeout', { stage: 'reconcileWithNativePlaybackState', error: _lastError }, cid);
              }
              logDiag(cid, 'resume_core_timeout_or_error', { sessionId: sessionId, error: _lastError });
            }
          }
          if (isCurrentSession(sessionId) && !watchdogExpired) {
            await invokeAsyncHooksWithTimeout(_hooks.onRestoreCore, Object.assign({}, coreCtx, { snapshot: lastSnap }), sessionId, 'onRestoreCore');
          }
          if (isCurrentSession(sessionId) && !watchdogExpired) {
            await invokeAsyncHooksWithTimeout(_hooks.onFlushCommands, Object.assign({}, coreCtx, { snapshot: lastSnap }), sessionId, 'onFlushCommands');
          }
        }

        if (isCurrentSession(sessionId) && !watchdogExpired) {
          var coreState = readCorePlaybackState(lastSnap);
          _lastCoreState = coreState;
          logDiag(cid, 'playback_snapshot', {
            source: coreState.source,
            trackId: coreState.trackId,
            isPlaying: coreState.isPlaying,
            positionSec: Math.round(Number(coreState.positionSec || 0) * 10) / 10,
            durationSec: Math.round(Number(coreState.durationSec || 0) * 10) / 10
          });

          // ============================================================
          // PHASE 3: RESTORE VISUAL STATE
          // ============================================================
          _state = STATES.RESTORING_VISUAL;
          _activePhase = PHASES.RESTORE_VISUAL;
          var visualCtx = {
            source: activeSource,
            sessionId: sessionId,
            correlationId: cid,
            phase: PHASES.RESTORE_VISUAL,
            snapshot: lastSnap,
            coreState: coreState,
            nativeOwnsPlayback: coreState.nativeOwnsPlayback
          };
          emitBus('resume:phase', visualCtx);
          restoreVisualState(coreState, sessionId, visualCtx);
          visualRestoreDone = true;

          if (isCurrentSession(sessionId) && !watchdogExpired) {
            // ============================================================
            // PHASE 4: RESUME ANIMATIONS
            // ============================================================
            _state = STATES.RESUMING_ANIMATIONS;
            _activePhase = PHASES.RESUME_ANIMATIONS;
            var animCtx = {
              source: activeSource,
              sessionId: sessionId,
              correlationId: cid,
              phase: PHASES.RESUME_ANIMATIONS,
              snapshot: lastSnap,
              coreState: coreState,
              nativeOwnsPlayback: coreState.nativeOwnsPlayback
            };
            emitBus('resume:phase', animCtx);
            resumeAnimationsState(coreState, sessionId, animCtx);
          }

          if (isCurrentSession(sessionId) && !watchdogExpired) {
            // ============================================================
            // PHASE 5: READY
            // ============================================================
            _activePhase = PHASES.READY;
            _state = STATES.READY;
            _lastResumeCompletedAt = getNow();
            var readyCtx = {
              source: activeSource,
              sessionId: sessionId,
              correlationId: cid,
              phase: PHASES.READY,
              snapshot: lastSnap,
              coreState: coreState,
              nativeOwnsPlayback: coreState.nativeOwnsPlayback,
              ts: _lastResumeCompletedAt
            };
            safeInvokeHookList(_hooks.onForegroundReconciled, readyCtx);

            if (!isDocumentHidden() &&
                root.YMSNativeBridge &&
                typeof root.YMSNativeBridge.confirmWebViewReady === 'function' &&
                isCurrentSession(sessionId)) {
              if (!visualRestoreDone || (typeof document !== 'undefined' && !document.body)) {
                if (root.YMSDiag && typeof root.YMSDiag.recordAnomaly === 'function') {
                  root.YMSDiag.recordAnomaly('webview_ready_before_ui', { source: activeSource, sessionId: sessionId }, cid);
                }
              } else {
                Promise.resolve(
                  root.YMSNativeBridge.confirmWebViewReady({
                    reason: 'resume_reconciled:' + activeSource,
                    sessionId: sessionId
                  })
                ).catch(function () {});
              }
            }

            emitBus('resume:ready', readyCtx);

            var uiMismatch = null;
            try {
              if (typeof root.isAppPlayingNow === 'function' && coreState.nativeOwnsPlayback && !!root.isAppPlayingNow() !== !!coreState.isPlaying) {
                uiMismatch = {
                  expectedPlaying: !!coreState.isPlaying,
                  actualPlaying: !!root.isAppPlayingNow(),
                  source: coreState.source,
                  trackId: coreState.trackId
                };
              }
            } catch (_e) {}

            cycleFinalized = true;
            if (root.YMSDiag && typeof root.YMSDiag.finishResumeCycle === 'function') {
              root.YMSDiag.finishResumeCycle(cid, {
                trackIdAfter: coreState.nativeOwnsPlayback ? coreState.trackId : undefined,
                queueIndex: coreState.queueIndex,
                trackGeneration: coreState.trackGeneration,
                sessionId: sessionId,
                uiMismatch: uiMismatch,
                endState: {
                  playbackState: {
                    source: coreState.source,
                    trackId: coreState.trackId,
                    isPlaying: !!coreState.isPlaying,
                    positionSec: coreState.positionSec,
                    durationSec: coreState.durationSec,
                    usingNative: !!coreState.nativeOwnsPlayback
                  }
                }
              });
            }
          }
        }
      } catch (err) {
        _lastError = (err && err.message) ? String(err.message) : String(err);
        _state = STATES.FAILED;
        logDiag(cid, 'resume_session_failed', { sessionId: sessionId, error: _lastError });
      } finally {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
        if (!cycleFinalized && root.YMSDiag && typeof root.YMSDiag.finishResumeCycle === 'function') {
          root.YMSDiag.finishResumeCycle(cid, { cancelled: true, reason: _lastError || 'superseded_or_hidden' });
        }
        if (_activeSessionId === sessionId) {
          _activeCorrelationId = '';
        }
      }

      if (!_queuedHighSignalSource) break;
      activeSource = _queuedHighSignalSource;
    }

    return lastSnap;
  }

  function handlePause(reason) {
    var rsn = String(reason || 'background');
    _sawHiddenSinceLastResume = true;
    // Invalidate any stale in-flight resume session so its late callbacks skip UI writes
    _sessionSeq += 1;
    _activeSessionId = 0;
    _activeSource = '';
    _activePhase = '';
    _queuedHighSignalSource = '';
    if (_state !== STATES.IDLE) {
      _state = STATES.IDLE;
    }

    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.add('app-hidden');
    }
    endResumingClass(true);
    try { if (typeof root.syncDynamicBgMotion === 'function') root.syncDynamicBgMotion(); } catch (_e) {}
    try { if (typeof root.stopVisualizerLoop === 'function') root.stopVisualizerLoop(false); } catch (_e) {}
    try { if (typeof root.stopPlaybackSyncLoop === 'function') root.stopPlaybackSyncLoop(); } catch (_e) {}
    try {
      if (root.YMSVinylRotation && typeof root.YMSVinylRotation.sync === 'function') {
        root.YMSVinylRotation.sync();
      }
    } catch (_e) {}
    try {
      if (typeof root.savePlaybackStateNow === 'function') root.savePlaybackStateNow();
    } catch (_e) {}

    safeInvokeHookList(_hooks.onBeforeBackground, { reason: rsn });
    emitBus('resume:background', { reason: rsn, ts: getNow() });
    logDiag('', 'pause_background', { reason: rsn });
  }

  function handleResume(source) {
    var src = classifyEventSource(source);
    var nowTs = getNow();
    if (isDocumentHidden() && !isExplicitNativeOrWebViewSource(src)) {
      return Promise.resolve(null);
    }

    if (_inFlightPromise) {
      if (root.YMSDiag && typeof root.YMSDiag.noteCoalescedTrigger === 'function') {
        root.YMSDiag.noteCoalescedTrigger(_activeCorrelationId, src);
      }
      if (HIGH_SIGNAL_SOURCES[src] && (_activeSessionId === 0 || src !== _activeSource)) {
        _queuedHighSignalSource = src;
      }
      return _inFlightPromise;
    }

    if (shouldSuppressDuplicateEvent(src, nowTs)) {
      return Promise.resolve(null);
    }
    _lastEventBySource[src] = nowTs;

    _inFlightPromise = runSingleCycle(src).finally(function () {
      _inFlightPromise = null;
      endResumingClass(false);
      if (_state !== STATES.READY && _state !== STATES.FAILED) {
        _state = STATES.IDLE;
      }
    });
    return _inFlightPromise;
  }

  function registerHooks(hookMap) {
    if (!hookMap || typeof hookMap !== 'object') return;
    var keys = Object.keys(_hooks);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (typeof hookMap[k] === 'function' && _hooks[k].indexOf(hookMap[k]) === -1) {
        _hooks[k].push(hookMap[k]);
      }
    }
  }

  function awaitActiveOrReconcile(reason) {
    if (_inFlightPromise) return _inFlightPromise;
    if (typeof root.reconcileWithNativePlaybackState === 'function') {
      return root.reconcileWithNativePlaybackState(reason || 'pip_init');
    }
    return Promise.resolve(null);
  }

  function registerListenerDiag(name) {
    _listenerCount += 1;
    if (root.YMSDiag && typeof root.YMSDiag.registerListener === 'function') {
      root.YMSDiag.registerListener(name);
    }
  }

  function install() {
    if (_installed) return;
    _installed = true;

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', function () {
        logDiag('', 'visibilitychange', { hidden: !!document.hidden });
        if (document.hidden) {
          handlePause('visibilitychange');
        } else {
          handleResume('visibility_visible');
        }
      });
      registerListenerDiag('coordinator:visibilitychange');
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('pagehide', function () { handlePause('pagehide'); });
      registerListenerDiag('coordinator:pagehide');

      window.addEventListener('beforeunload', function () {
        if (typeof root.savePlaybackStateNow === 'function') {
          try { root.savePlaybackStateNow(); } catch (_e) {}
        }
      });
      registerListenerDiag('coordinator:beforeunload');

      window.addEventListener('pageshow', function () {
        logDiag('', 'pageshow', { hidden: isDocumentHidden() });
        if (!isDocumentHidden()) {
          handleResume('pageshow');
        }
      });
      registerListenerDiag('coordinator:pageshow');

      window.addEventListener('focus', function () {
        if (!isDocumentHidden()) {
          handleResume('window_focus');
        }
      });
      registerListenerDiag('coordinator:focus');
    }

    if (root.YMSNativeBridge && typeof root.YMSNativeBridge.onAppStateChange === 'function') {
      var isNativeAndroid = (typeof root.YMSNativeBridge.isAvailable === 'function')
        ? !!root.YMSNativeBridge.isAvailable()
        : false;
      if (isNativeAndroid) {
        root.YMSNativeBridge.onAppStateChange(function (ev) {
          logDiag('', 'native_appState', { isActive: !!(ev && ev.isActive) });
          if (ev && ev.isActive) {
            handleResume('native_onAppResumed');
          }
        });
        registerListenerDiag('coordinator:nativeAppStateChange');
      }
    }

    root.onAppResumed = function () { return handleResume('native_onAppResumed'); };
    root.onWebViewResume = function () { return handleResume('webview_resume'); };
    root.onWebViewPause = function () { return handlePause('webview_pause'); };
    root.onNativeAppBackgrounded = function () { return handlePause('native_background'); };
  }

  function getState() {
    return {
      state: _state,
      phase: _activePhase,
      sessionId: _activeSessionId,
      activeSource: _activeSource,
      correlationId: _activeCorrelationId,
      inFlight: !!_inFlightPromise,
      lastCompletedAt: _lastResumeCompletedAt,
      lastError: _lastError,
      lastCoreState: _lastCoreState,
      installed: _installed,
      timeoutMs: RESTORE_TIMEOUT_MS,
      watchdogMs: SESSION_WATCHDOG_MS,
      listenerCount: _listenerCount
    };
  }

  root.YMSResumeCoordinator = {
    PHASES: PHASES,
    STATES: STATES,
    install: install,
    registerHooks: registerHooks,
    handleResume: handleResume,
    handlePause: handlePause,
    awaitActiveOrReconcile: awaitActiveOrReconcile,
    isCurrentSession: isCurrentSession,
    isInstalled: function () { return _installed; },
    getState: getState
  };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
