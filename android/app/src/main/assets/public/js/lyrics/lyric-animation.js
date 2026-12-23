/* ==========================================================================
   YMS Lyric Animation & Sync Engine
   - Single unified requestAnimationFrame loop (playback sync + waveform + physics)
   - Analytical damped spring (Spotify mode) & fluid staggered wave (Normal mode)
   - In-place animState[i] reuse across Spotify, Normal, AND scrub frames
   - Pointer/wheel drag scrubbing with rubber-band limits & O(log N) focus lookup
   - Full lifecycle cleanup on tab switch, hide, track change, and pagehide
   ========================================================================== */
(function (root) {
  'use strict';

  const SPRING_STIFFNESS = 260;
  const SPRING_DAMPING = 30;
  const SPRING_MASS = 1;
  const SPRING_OMEGA0_SQ = SPRING_STIFFNESS / SPRING_MASS;
  const SPRING_GAMMA = SPRING_DAMPING / (2 * SPRING_MASS);
  const SPRING_OMEGA_D = Math.sqrt(Math.max(1e-6, SPRING_OMEGA0_SQ - SPRING_GAMMA * SPRING_GAMMA));

  const ctrl = {
    animState: [],
    trackY: 0,
    trackVy: 0,
    targetTrackY: 0,
    trackSettled: true,
    needsInitialLayout: false,
    lyricsViewSyncDirty: false,
    isScrubbing: false,
    isUserScrolling: false,
    userInteracting: false,
    manualOffsetY: 0,
    startManualOffsetY: 0,
    startClientY: 0,
    activePointerId: null,
    scrubMoved: false,
    scrubRafId: null,
    animRafId: null,
    playbackSyncRafId: null,
    isInsidePlaybackSyncTick: false,
    lastPlaybackSyncTickTs: 0,
    lastRafRawTs: 0,
    rafWarmupFrames: 0,
    physicsPending: false,
    lastAnimFrameMs: 0,
    lastTransitionFrameNow: 0,
    isFastSeekMode: false,
    resumeTimer: null,
    pendingSnapRafId: null,
    scrubResetTimer: null,
    pendingPipNotifyTimer: null,
    peekMarqueeResizeRaf: null,
    peekMarqueeResizeBound: false,
    peekMarqueeResizeHandler: null,
    resizeObserver: null,
    cardResizeObserver: null,
    fontsReadyBound: false,
    cleanupBound: false
  };

  let debugEnabled = false;
  const debugStats = {
    maxActiveLoops: 0,
    domRenders: 0,
    cardsCreated: 0,
    cardsReused: 0,
    activeIdxChanges: 0,
    activeIdxSkipped: 0,
    animStarts: 0,
    animCancels: 0,
    transformResets: 0,
    visibilityFlips: 0,
    filterWrites: 0,
    loadingMsgShown: 0,
    durationVarWrites: 0,
    wordProgressResets: 0,
    boundListeners: 0
  };

  function getActiveLoopCount() {
    return (ctrl.playbackSyncRafId !== null ? 1 : 0)
      + (ctrl.animRafId !== null ? 1 : 0)
      + (ctrl.scrubRafId !== null ? 1 : 0);
  }

  function recordLoopSnapshot() {
    if (!debugEnabled) return;
    const active = getActiveLoopCount();
    if (active > debugStats.maxActiveLoops) debugStats.maxActiveLoops = active;
  }

  function recordDebug(key, delta = 1) {
    if (!debugEnabled || !(key in debugStats)) return;
    debugStats[key] += delta;
  }

  function setDebug(enabled) {
    debugEnabled = !!enabled;
    if (root.YMSLyricAnimation) root.YMSLyricAnimation._debugEnabled = debugEnabled;
  }

  function resetDebugStats() {
    Object.keys(debugStats).forEach((k) => { debugStats[k] = 0; });
    recordLoopSnapshot();
  }

  function getDebugStats() {
    return Object.assign({}, debugStats, {
      debugEnabled,
      syncLoopActive: ctrl.playbackSyncRafId !== null,
      physicsRafActive: ctrl.animRafId !== null,
      scrubRafActive: ctrl.scrubRafId !== null,
      activeLoopCount: getActiveLoopCount()
    });
  }

  function getSettings() { return root.YMSLyricSettings; }
  function getAppearance() { return root.YMSLyricAppearance; }
  function getCore() { return root.YMSLyricCore; }
  function getRenderer() { return root.YMSLyricRenderer; }

  /* Exact analytical sampler for cubic-bezier(0.16, 1, 0.3, 1) */
  function sampleFluidEaseOut(progress) {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let lo = 0;
    let hi = 1;
    let u = progress;
    for (let iter = 0; iter < 8; iter++) {
      const inv = 1 - u;
      const x = 3 * inv * inv * u * 0.16 + 3 * inv * u * u * 0.30 + u * u * u;
      if (Math.abs(x - progress) < 0.001) break;
      if (x < progress) lo = u;
      else hi = u;
      u = (lo + hi) * 0.5;
    }
    const invU = 1 - u;
    return 1 - invU * invU * invU;
  }

  /* Exact analytical damped harmonic oscillator */
  function stepSpring(x, v, target, dt) {
    if (dt <= 0) return { x, v };
    const e0 = x - target;
    const decay = Math.exp(-SPRING_GAMMA * dt);
    const cosTerm = Math.cos(SPRING_OMEGA_D * dt);
    const sinTerm = Math.sin(SPRING_OMEGA_D * dt);
    const nextE = decay * (e0 * cosTerm + ((v + SPRING_GAMMA * e0) / SPRING_OMEGA_D) * sinTerm);
    const nextV = decay * (v * cosTerm - ((SPRING_GAMMA * v + SPRING_OMEGA0_SQ * e0) / SPRING_OMEGA_D) * sinTerm);
    return { x: target + nextE, v: nextV };
  }

  function ensureAnimSlot(idx) {
    const prev = ctrl.animState[idx];
    if (prev && typeof prev === 'object') return prev;
    const slot = {
      layoutMode: 'spotify',
      y: 0, startY: 0, targetY: 0, moveElapsed: 0, moveDelay: 0, moveDur: 0, moveDone: true,
      scale: 1, vScale: 0, targetScale: 1,
      op: 1, startOp: 1, targetOp: 1, opElapsed: 0, opDelay: 0, opDur: 0, opDone: true,
      blur: 0, startBlur: 0, targetBlur: 0, blurElapsed: 0, blurDelay: 0, blurDur: 0, blurDone: true,
      glow: 0, targetGlow: 0, disableGlow: false,
      inViewport: false, blurEnabled: false, allowEdgeBlur: false, isFastSeek: false, settled: true, initialized: false,
      lastDomTop: NaN, lastDomY: NaN, lastDomScale: NaN, lastDomOp: NaN, lastDomBlur: NaN,
      lastDomSharpOp: NaN, lastDomBlurOp: NaN, lastDomDeepOp: NaN, lastDomVis: ''
    };
    ctrl.animState[idx] = slot;
    return slot;
  }

  function cancelPhysicsLoop() {
    if (ctrl.animRafId !== null) {
      cancelAnimationFrame(ctrl.animRafId);
      ctrl.animRafId = null;
      recordDebug('animCancels', 1);
    }
    ctrl.physicsPending = false;
    ctrl.lastAnimFrameMs = 0;
    ctrl.lastTransitionFrameNow = 0;
  }

  function canSyncLoopDrivePhysics() {
    if (ctrl.playbackSyncRafId === null && !ctrl.isInsidePlaybackSyncTick) return false;
    if (typeof document !== 'undefined' && (document.hidden || document.body?.classList.contains('app-hidden'))) return false;
    return getRenderer().isLyricsTabActive();
  }

  function startPhysicsLoop(anchorNowMs = 0) {
    if (ctrl.userInteracting) return;
    ctrl.physicsPending = true;
    const syncDriving = canSyncLoopDrivePhysics();
    if (typeof anchorNowMs === 'number' && isFinite(anchorNowMs) && anchorNowMs > 0) {
      ctrl.lastAnimFrameMs = anchorNowMs;
    } else if (!syncDriving && !(ctrl.lastAnimFrameMs > 0)) {
      ctrl.lastAnimFrameMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    }
    if (syncDriving) {
      if (ctrl.animRafId !== null) {
        cancelAnimationFrame(ctrl.animRafId);
        ctrl.animRafId = null;
        recordDebug('animCancels', 1);
      }
      return;
    }
    if (ctrl.animRafId !== null) return;
    ctrl.animRafId = requestAnimationFrame(stepPhysicsFrame);
    recordDebug('animStarts', 1);
    recordLoopSnapshot();
  }

  function advancePhysicsStep(rafNow) {
    const renderer = getRenderer();
    const rs = renderer.state;
    if (ctrl.userInteracting || !renderer.dom.viewport || !rs.cards.length) {
      ctrl.physicsPending = false;
      ctrl.lastAnimFrameMs = 0;
      ctrl.lastTransitionFrameNow = 0;
      return false;
    }
    if ((typeof document !== 'undefined' && document.hidden) || !renderer.isLyricsTabActive()) {
      ctrl.lyricsViewSyncDirty = true;
      ctrl.physicsPending = false;
      ctrl.lastAnimFrameMs = 0;
      ctrl.lastTransitionFrameNow = 0;
      return false;
    }

    const nowMs = (typeof rafNow === 'number' && isFinite(rafNow) && rafNow > 0)
      ? rafNow
      : (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (ctrl.lastTransitionFrameNow > 0 && Math.abs(nowMs - ctrl.lastTransitionFrameNow) < 1) {
      ctrl.lastTransitionFrameNow = 0;
      ctrl.lastAnimFrameMs = nowMs;
      ctrl.physicsPending = true;
      return true;
    }
    ctrl.lastTransitionFrameNow = 0;

    let rawDt = ctrl.lastAnimFrameMs > 0 ? (nowMs - ctrl.lastAnimFrameMs) / 1000 : (1 / 60);
    ctrl.lastAnimFrameMs = nowMs;
    if (!(rawDt > 0)) rawDt = 1 / 60;
    const frameDt = Math.min(0.05, rawDt);

    const animSpeed = getSettings().getAnimSpeed();
    const effectiveSpeed = ctrl.isFastSeekMode ? Math.max(0.85, animSpeed) : animSpeed;
    const isSpotifyMode = getSettings().isSpotifyMode();
    const springDt = frameDt * effectiveSpeed;
    const fadeFactor = 1 - Math.exp(-(9.5 * effectiveSpeed) * frameDt);
    const dtMs = frameDt * 1000 * effectiveSpeed;

    let anyActive = false;
    const wasTrackSettled = ctrl.trackSettled;

    if (isSpotifyMode) {
      const trackDy = ctrl.targetTrackY - ctrl.trackY;
      if (Math.abs(trackDy) < 0.04 && Math.abs(ctrl.trackVy) < 0.25) {
        if (!ctrl.trackSettled) {
          ctrl.trackY = ctrl.targetTrackY;
          ctrl.trackVy = 0;
          ctrl.trackSettled = true;
        }
      } else {
        const nextTrack = stepSpring(ctrl.trackY, ctrl.trackVy, ctrl.targetTrackY, springDt);
        ctrl.trackY = nextTrack.x;
        ctrl.trackVy = nextTrack.v;
        ctrl.trackSettled = false;
        anyActive = true;
      }
      renderer.applyTrackTransform(ctrl.trackY, ctrl.trackSettled);
    } else {
      ctrl.trackY = 0;
      ctrl.trackVy = 0;
      ctrl.targetTrackY = 0;
      ctrl.trackSettled = true;
      if (rs.lastDomTrackY !== 0) {
        renderer.applyTrackTransform(0, true);
      }
    }
    const trackJustSettled = !wasTrackSettled && ctrl.trackSettled;
    const frameCtx = {
      appearance: getAppearance(),
      isLight: !!(typeof document !== 'undefined' && document.body && document.body.classList.contains('theme-light')),
      vpHeight: rs.vpHeight
    };

    const len = rs.cards.length;
    const winStart = Math.max(0, rs.windowStart);
    const winEnd = Math.min(len - 1, rs.windowEnd);

    for (let i = winStart; i <= winEnd; i++) {
      const card = rs.cards[i];
      const st = ctrl.animState[i];
      if (!card || !st || !st.initialized) continue;

      if (!isSpotifyMode && st.layoutMode === 'normal') {
        if (st.settled) continue;

        let lineMoving = false;
        if (!st.moveDone) {
          st.moveElapsed += dtMs;
          if (st.moveDur <= 0 || st.moveElapsed >= st.moveDelay + st.moveDur) {
            st.y = st.targetY;
            st.moveDone = true;
          } else if (st.moveElapsed <= st.moveDelay) {
            st.y = st.startY;
            lineMoving = true;
          } else {
            const p = sampleFluidEaseOut((st.moveElapsed - st.moveDelay) / st.moveDur);
            st.y = st.startY + (st.targetY - st.startY) * p;
            lineMoving = true;
          }
        }

        if (!st.opDone) {
          st.opElapsed += dtMs;
          if (st.opDur <= 0 || st.opElapsed >= st.opDelay + st.opDur) {
            st.op = st.targetOp;
            st.opDone = true;
          } else if (st.opElapsed <= st.opDelay) {
            st.op = st.startOp;
            lineMoving = true;
          } else {
            const p = sampleFluidEaseOut((st.opElapsed - st.opDelay) / st.opDur);
            st.op = st.startOp + (st.targetOp - st.startOp) * p;
            lineMoving = true;
          }
        }

        if (!st.blurDone) {
          if (!lineMoving) {
            st.blur = st.targetBlur;
            st.blurDone = true;
          } else {
            st.blurElapsed += dtMs;
            if (st.blurDur <= 0 || st.blurElapsed >= st.blurDelay + st.blurDur) {
              st.blur = st.targetBlur;
              st.blurDone = true;
            } else if (st.blurElapsed <= st.blurDelay) {
              st.blur = st.startBlur;
            } else {
              const rawP = Math.max(0, Math.min(1, (st.blurElapsed - st.blurDelay) / st.blurDur));
              const easeOut = 1 - (1 - rawP) * (1 - rawP);
              st.blur = Math.max(0, st.startBlur + (st.targetBlur - st.startBlur) * easeOut);
            }
          }
        }

        const dGlowN = st.targetGlow - (st.glow || 0);
        if (Math.abs(dGlowN) >= 0.005) {
          st.glow = (st.glow || 0) + dGlowN * fadeFactor;
          lineMoving = true;
        } else {
          st.glow = st.targetGlow;
        }

        st.settled = !lineMoving;
        if (st.settled) st.isFastSeek = false;
        if (lineMoving) anyActive = true;
        renderer.applyCardVisualState(card, st, i, ctrl.trackY, ctrl.trackSettled, frameCtx);
        continue;
      }

      const dScale = st.targetScale - st.scale;
      const dOp = st.targetOp - st.op;
      const dBlur = st.targetBlur - st.blur;
      const dGlow = st.targetGlow - (st.glow || 0);

      if (
        Math.abs(dScale) < 0.0002 &&
        Math.abs(st.vScale) < 0.002 &&
        Math.abs(dOp) < 0.0015 &&
        Math.abs(dGlow) < 0.0025 &&
        (!st.blurEnabled || Math.abs(dBlur) < 0.025)
      ) {
        if (!st.settled || !ctrl.trackSettled || trackJustSettled) {
          st.scale = st.targetScale;
          st.vScale = 0;
          st.op = st.targetOp;
          st.blur = st.targetBlur;
          st.glow = st.targetGlow;
          st.settled = true;
          if (ctrl.trackSettled) st.isFastSeek = false;
          renderer.applyCardVisualState(card, st, i, ctrl.trackY, ctrl.trackSettled, frameCtx);
        }
        continue;
      }

      st.settled = false;
      anyActive = true;

      const nextScale = stepSpring(st.scale, st.vScale, st.targetScale, springDt);
      st.scale = nextScale.x;
      st.vScale = nextScale.v;
      st.op += dOp * fadeFactor;
      st.blur = Math.max(0, st.blur + dBlur * fadeFactor);
      st.glow = (st.glow || 0) + dGlow * fadeFactor;

      renderer.applyCardVisualState(card, st, i, ctrl.trackY, ctrl.trackSettled, frameCtx);
    }

    if (anyActive) {
      ctrl.physicsPending = true;
      return true;
    }
    ctrl.physicsPending = false;
    ctrl.isFastSeekMode = false;
    ctrl.lastAnimFrameMs = 0;
    ctrl.lastTransitionFrameNow = 0;
    renderer.applyTrackTransform(ctrl.trackY, true);
    return false;
  }

  function stepPhysicsFrame(rafNow) {
    ctrl.animRafId = null;
    if (canSyncLoopDrivePhysics()) {
      ctrl.physicsPending = true;
      return;
    }
    if (advancePhysicsStep(rafNow)) {
      ctrl.animRafId = requestAnimationFrame(stepPhysicsFrame);
      recordLoopSnapshot();
    }
  }

  function applyLayout(activeIdx, opts = {}) {
    const renderer = getRenderer();
    const rs = renderer.state;
    const vp = renderer.getEl('viewport', 'lyrics-view');
    const track = renderer.getEl('track', 'lyrics-track');
    const len = rs.cards.length;
    if (!vp || !track || !len) return;

    if (rs.metricsDirty || rs.metrics.length !== len || rs.vpHeight <= 0) {
      if (!renderer.measureMetrics()) return;
    } else if (rs.lineTopsDirty || rs.lineTops.length !== len) {
      if (!renderer.computeLineTops()) return;
    }

    const isIntro = activeIdx < 0;
    const safeAnchor = isIntro ? 0 : Math.max(0, Math.min(len - 1, activeIdx));
    const settings = getSettings();
    const perf = settings.getPerfConfig();

    const win = renderer.syncMountedWindow(safeAnchor, perf.windowRadius, {
      anchorIdx: safeAnchor,
      cardObserver: ctrl.cardResizeObserver,
      animState: ctrl.animState,
      userInteracting: ctrl.userInteracting,
      manualOffsetY: ctrl.manualOffsetY,
      currentTrackY: ctrl.trackY,
      onManualOffsetRebase: (nextOff) => { ctrl.manualOffsetY = nextOff; }
    });

    const nextTargetTrackY = renderer.computeTargetTrackY(safeAnchor);
    const isSpotifyMode = settings.isSpotifyMode();
    const instant = !!opts.instant || !!perf.reducedMotion;
    const prevIdx = typeof opts.prevIdx === 'number' ? opts.prevIdx : -1;
    const stepDelta = prevIdx >= 0 ? (safeAnchor - prevIdx) : 0;
    const isFastSeek = !instant && (prevIdx < 0 || Math.abs(stepDelta) > 1);
    const animSpeed = settings.getAnimSpeed();

    getAppearance().applyDurationVars(vp, animSpeed, instant);

    if (!isSpotifyMode) {
      if (instant) cancelPhysicsLoop();
      ctrl.isFastSeekMode = isFastSeek;
      ctrl.trackY = 0;
      ctrl.trackVy = 0;
      ctrl.targetTrackY = 0;
      ctrl.trackSettled = true;
      renderer.applyTrackTransform(0, true);
    } else if (instant) {
      cancelPhysicsLoop();
      ctrl.isFastSeekMode = false;
      ctrl.trackY = nextTargetTrackY;
      ctrl.trackVy = 0;
      ctrl.targetTrackY = nextTargetTrackY;
      ctrl.trackSettled = true;
      renderer.applyTrackTransform(ctrl.trackY, true);
    } else {
      ctrl.isFastSeekMode = isFastSeek;
      ctrl.targetTrackY = nextTargetTrackY;
      if (Math.abs(nextTargetTrackY - ctrl.trackY) >= 0.04 || Math.abs(ctrl.trackVy) >= 0.25) {
        ctrl.trackSettled = false;
      } else {
        ctrl.trackY = nextTargetTrackY;
        ctrl.trackVy = 0;
        ctrl.trackSettled = true;
      }
      renderer.applyTrackTransform(ctrl.trackY, ctrl.trackSettled);
    }

    const tops = rs.lineTops;
    const maxBlurWindow = isSpotifyMode ? Math.min(5, perf.blurWindow) : perf.blurWindow;
    if (ctrl.animState.length !== len) ctrl.animState = new Array(len);

    let anyNeedAnim = isSpotifyMode && !ctrl.trackSettled;
    const STAGGER_STEP_MS = 54;
    const STAGGER_MAX_MS = 680;
    const normalMoveDurMs = instant ? 0 : (isFastSeek ? 380 : 800);
    const normalOpDurMs = instant ? 0 : (isFastSeek ? 280 : 430);
    const normalBlurDurMs = instant ? 0 : (isFastSeek ? 260 : 400);
    const appearance = getAppearance();
    const frameCtx = {
      appearance,
      isLight: !!(typeof document !== 'undefined' && document.body && document.body.classList.contains('theme-light')),
      vpHeight: rs.vpHeight
    };

    for (let i = win.start; i <= win.end; i++) {
      const card = rs.cards[i];
      if (!card) continue;
      const dist = i - safeAnchor;
      const absDist = Math.abs(dist);
      const prof = isIntro
        ? (i === 0 ? { opacity: isSpotifyMode ? 0.62 : 0.56, blur: 0, scale: 1.0 } : appearance.getFocusVisualProfile(absDist + 1, isSpotifyMode))
        : appearance.getFocusVisualProfile(absDist, isSpotifyMode);

      const withinBlurWindow = !!perf.blurEnabled;
      const targetOp = prof.opacity;
      const targetScale = prof.scale;
      const targetBlur = withinBlurWindow ? Number((prof.blur * perf.blurScale).toFixed(2)) : 0;

      const shouldBeActive = !isIntro && dist === 0;
      if (card.classList.contains('active') !== shouldBeActive) {
        card.classList.toggle('active', shouldBeActive);
      }

      if (!isSpotifyMode) {
        const targetY = tops[i] + nextTargetTrackY;
        const prevSt = ctrl.animState[i];
        const canAnimate = !instant && prevSt && prevSt.initialized && prevSt.layoutMode === 'normal';
        const curY = canAnimate && typeof prevSt.y === 'number' ? prevSt.y : targetY;
        const curOp = canAnimate && typeof prevSt.op === 'number' ? prevSt.op : targetOp;
        const curBlur = canAnimate && typeof prevSt.blur === 'number' ? prevSt.blur : targetBlur;

        let moveDelay = 0;
        if (canAnimate && !isFastSeek) {
          if (stepDelta === 1 && i !== safeAnchor && i !== prevIdx && dist >= 1) {
            moveDelay = Math.min(STAGGER_MAX_MS, Math.max(0, dist * STAGGER_STEP_MS));
          } else if (stepDelta === -1 && i !== safeAnchor && i !== prevIdx && dist >= 2) {
            moveDelay = Math.min(STAGGER_MAX_MS, Math.max(0, (dist - 1) * STAGGER_STEP_MS));
          }
          if (!prevSt.moveDone && prevSt.moveElapsed > prevSt.moveDelay && moveDelay > 0) {
            moveDelay = Math.min(moveDelay, Math.min(96, absDist * 18));
          }
        }

        let opDelay = 0;
        let blurDelay = 0;
        if (canAnimate) {
          if (isFastSeek) {
            opDelay = (i === safeAnchor) ? 25 : 0;
            blurDelay = (i === safeAnchor) ? 20 : 0;
          } else if (i === safeAnchor) {
            opDelay = 45;
            blurDelay = 40;
          } else if (i === prevIdx) {
            opDelay = 0;
            blurDelay = 20;
          } else {
            opDelay = Math.min(140, Math.round(moveDelay * 0.45));
            blurDelay = Math.min(130, Math.round(moveDelay * 0.42));
          }
        }

        const needMove = canAnimate && Math.abs(targetY - curY) >= 0.08;
        const needOp = canAnimate && Math.abs(targetOp - curOp) >= 0.003;
        const needBlur = canAnimate && Math.abs(targetBlur - curBlur) >= 0.04;
        const targetGlow = shouldBeActive ? 1 : 0;
        const curGlow = canAnimate && typeof prevSt.glow === 'number' ? prevSt.glow : targetGlow;
        const needGlow = canAnimate && Math.abs(targetGlow - curGlow) >= 0.01;
        const needAny = needMove || needOp || needBlur || needGlow;

        const st = ensureAnimSlot(i);
        st.layoutMode = 'normal';
        st.y = needMove ? curY : targetY;
        st.startY = st.y;
        st.targetY = targetY;
        st.moveElapsed = 0;
        st.moveDelay = needMove ? moveDelay : 0;
        st.moveDur = needMove ? normalMoveDurMs : 0;
        st.moveDone = !needMove;
        st.scale = 1.0;
        st.vScale = 0;
        st.targetScale = 1.0;
        st.op = needOp ? curOp : targetOp;
        st.startOp = st.op;
        st.targetOp = targetOp;
        st.opElapsed = 0;
        st.opDelay = needOp ? opDelay : 0;
        st.opDur = needOp ? normalOpDurMs : 0;
        st.opDone = !needOp;
        st.blur = needBlur ? curBlur : targetBlur;
        st.startBlur = st.blur;
        st.targetBlur = targetBlur;
        st.blurElapsed = 0;
        st.blurDelay = needBlur ? blurDelay : 0;
        st.blurDur = needBlur ? normalBlurDurMs : 0;
        st.blurDone = !needBlur;
        st.glow = needGlow ? curGlow : targetGlow;
        st.targetGlow = targetGlow;
        st.disableGlow = false;
        st.inViewport = false;
        st.blurEnabled = withinBlurWindow && (targetBlur > 0 || curBlur > 0.04);
        st.allowEdgeBlur = !!perf.blurEnabled;
        st.isFastSeek = isFastSeek;
        st.settled = !needAny;
        st.initialized = true;
        st.lastDomTop = typeof st.lastDomTop === 'number' ? st.lastDomTop : NaN;
        st.lastDomY = typeof st.lastDomY === 'number' ? st.lastDomY : NaN;
        st.lastDomScale = typeof st.lastDomScale === 'number' ? st.lastDomScale : NaN;
        st.lastDomOp = typeof st.lastDomOp === 'number' ? st.lastDomOp : NaN;
        st.lastDomBlur = typeof st.lastDomBlur === 'number' ? st.lastDomBlur : NaN;
        st.lastDomSharpOp = typeof st.lastDomSharpOp === 'number' ? st.lastDomSharpOp : NaN;
        st.lastDomBlurOp = typeof st.lastDomBlurOp === 'number' ? st.lastDomBlurOp : NaN;
        st.lastDomDeepOp = typeof st.lastDomDeepOp === 'number' ? st.lastDomDeepOp : NaN;
        st.lastDomVis = st.lastDomVis || '';

        if (needAny) anyNeedAnim = true;
        renderer.applyCardTop(card, st, 0);
        renderer.applyCardVisualState(card, st, i, ctrl.trackY, ctrl.trackSettled, frameCtx);
        continue;
      }

      const prevSt = ctrl.animState[i];
      const targetGlow = shouldBeActive ? 1 : 0;
      if (instant || !prevSt || !prevSt.initialized || prevSt.layoutMode !== 'spotify') {
        const st = ensureAnimSlot(i);
        st.layoutMode = 'spotify';
        st.scale = targetScale;
        st.vScale = 0;
        st.targetScale = targetScale;
        st.op = targetOp;
        st.targetOp = targetOp;
        st.blur = targetBlur;
        st.targetBlur = targetBlur;
        st.glow = targetGlow;
        st.targetGlow = targetGlow;
        st.disableGlow = false;
        st.inViewport = false;
        st.blurEnabled = withinBlurWindow && targetBlur > 0;
        st.allowEdgeBlur = !!perf.blurEnabled;
        st.isFastSeek = instant || isFastSeek;
        st.settled = true;
        st.initialized = true;
        // Preserve cached DOM values on mounted cards so instant layouts never rewrite unchanged styles.
        st.lastDomTop = prevSt && typeof prevSt.lastDomTop === 'number' ? prevSt.lastDomTop : NaN;
        st.lastDomY = prevSt && typeof prevSt.lastDomY === 'number' ? prevSt.lastDomY : NaN;
        st.lastDomScale = prevSt && typeof prevSt.lastDomScale === 'number' ? prevSt.lastDomScale : NaN;
        st.lastDomOp = prevSt && typeof prevSt.lastDomOp === 'number' ? prevSt.lastDomOp : NaN;
        st.lastDomBlur = prevSt && typeof prevSt.lastDomBlur === 'number' ? prevSt.lastDomBlur : NaN;
        st.lastDomSharpOp = prevSt && typeof prevSt.lastDomSharpOp === 'number' ? prevSt.lastDomSharpOp : NaN;
        st.lastDomBlurOp = prevSt && typeof prevSt.lastDomBlurOp === 'number' ? prevSt.lastDomBlurOp : NaN;
        st.lastDomDeepOp = prevSt && typeof prevSt.lastDomDeepOp === 'number' ? prevSt.lastDomDeepOp : NaN;
        st.lastDomVis = prevSt && prevSt.lastDomVis ? prevSt.lastDomVis : '';
        renderer.applyCardTop(card, st, tops[i]);
        renderer.applyCardVisualState(card, st, i, ctrl.trackY, ctrl.trackSettled, frameCtx);
      } else {
        prevSt.targetScale = targetScale;
        prevSt.targetOp = targetOp;
        prevSt.targetBlur = targetBlur;
        prevSt.targetGlow = targetGlow;
        prevSt.disableGlow = false;
        prevSt.blurEnabled = withinBlurWindow && (targetBlur > 0 || prevSt.blur > 0.04);
        prevSt.allowEdgeBlur = !!perf.blurEnabled;
        prevSt.isFastSeek = isFastSeek;
        renderer.applyCardTop(card, prevSt, tops[i]);

        const needsMotion =
          Math.abs(targetScale - prevSt.scale) >= 0.0002 ||
          Math.abs(prevSt.vScale) >= 0.002 ||
          Math.abs(targetOp - prevSt.op) >= 0.0015 ||
          Math.abs(targetGlow - (prevSt.glow || 0)) >= 0.0025 ||
          Math.abs(targetBlur - prevSt.blur) >= 0.025;

        if (needsMotion || !ctrl.trackSettled) {
          prevSt.settled = !needsMotion;
          anyNeedAnim = true;
        } else {
          prevSt.scale = targetScale;
          prevSt.vScale = 0;
          prevSt.op = targetOp;
          prevSt.blur = targetBlur;
          prevSt.glow = targetGlow;
          prevSt.settled = true;
        }
        renderer.applyCardVisualState(card, prevSt, i, ctrl.trackY, ctrl.trackSettled, frameCtx);
      }
    }

    if (!instant && anyNeedAnim) {
      if (opts.frameNow > 0) {
        ctrl.lastTransitionFrameNow = opts.frameNow;
        ctrl.lastAnimFrameMs = opts.frameNow;
      }
      startPhysicsLoop(opts.frameNow || 0);
    }
  }

  /* -------- Scrub / Manual Scroll Physics -------- */
  function getManualOffsetBounds(activeIdx) {
    const rs = getRenderer().state;
    const len = rs.cards.length;
    if (!len || rs.lineTops.length !== len || rs.metrics.length !== len) {
      return { minOffset: 0, maxOffset: 0, baseTrackY: 0 };
    }
    const safeActive = Math.max(0, Math.min(len - 1, activeIdx));
    const baseTrackY = getRenderer().computeTargetTrackY(safeActive);
    const anchorY = rs.vpHeight * 0.38;
    const maxTrackY = anchorY - (rs.lineTops[0] + rs.metrics[0].height * 0.5);
    const minTrackY = anchorY - (rs.lineTops[len - 1] + rs.metrics[len - 1].height * 0.5);
    return { baseTrackY, minOffset: minTrackY - baseTrackY, maxOffset: maxTrackY - baseTrackY };
  }

  function getCurrentScrubOffsetFromRest(activeIdx) {
    const renderer = getRenderer();
    const baseTrackY = renderer.computeTargetTrackY(Math.max(0, activeIdx));
    if (getSettings().isSpotifyMode()) return ctrl.trackY - baseTrackY;
    const len = renderer.state.cards.length;
    if (!len || renderer.state.lineTops.length !== len) return 0;
    const safeIdx = Math.max(0, Math.min(len - 1, activeIdx));
    const restY = renderer.state.lineTops[safeIdx] + baseTrackY;
    const st = ctrl.animState[safeIdx];
    return (st && st.initialized && typeof st.y === 'number') ? (st.y - restY) : 0;
  }

  function clampManualOffsetY(rawOffset, activeIdx) {
    const { minOffset, maxOffset } = getManualOffsetBounds(activeIdx);
    if (rawOffset < minOffset) return minOffset + (rawOffset - minOffset) * 0.25;
    if (rawOffset > maxOffset) return maxOffset + (rawOffset - maxOffset) * 0.25;
    return rawOffset;
  }

  function hardClampManualOffsetY(rawOffset, activeIdx) {
    const { minOffset, maxOffset } = getManualOffsetBounds(activeIdx);
    return Math.max(minOffset, Math.min(maxOffset, rawOffset));
  }

  function renderScrubFrame() {
    ctrl.scrubRafId = null;
    cancelPhysicsLoop();
    const renderer = getRenderer();
    const rs = renderer.state;
    const len = rs.cards.length;
    if (!renderer.dom.viewport || !renderer.dom.track || !len || rs.lineTops.length !== len || rs.vpHeight <= 0) return;

    const isSpotifyMode = getSettings().isSpotifyMode();
    const vpH = rs.vpHeight;
    const activeIdx = Math.max(0, Math.min(len - 1, getCore().getLastActiveIdx()));
    const baseTrackY = renderer.computeTargetTrackY(activeIdx);
    const currentTrackY = baseTrackY + ctrl.manualOffsetY;
    const anchorY = vpH * 0.38;

    const targetTop = anchorY - currentTrackY;
    let lo = 0;
    let hi = len - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const midCenter = rs.lineTops[mid] + rs.metrics[mid].height * 0.5;
      if (midCenter < targetTop) lo = mid + 1;
      else hi = mid;
    }
    let focusApproxIdx = lo;
    if (lo > 0) {
      const dCur = Math.abs((rs.lineTops[lo] + rs.metrics[lo].height * 0.5) - targetTop);
      const dPrev = Math.abs((rs.lineTops[lo - 1] + rs.metrics[lo - 1].height * 0.5) - targetTop);
      if (dPrev < dCur) focusApproxIdx = lo - 1;
    }

    const perf = getSettings().getPerfConfig();
    const win = renderer.syncMountedWindow(focusApproxIdx, perf.windowRadius, {
      anchorIdx: activeIdx,
      cardObserver: ctrl.cardResizeObserver,
      animState: ctrl.animState,
      userInteracting: true,
      manualOffsetY: ctrl.manualOffsetY,
      currentTrackY: ctrl.trackY,
      onManualOffsetRebase: (nextOff) => { ctrl.manualOffsetY = nextOff; }
    });
    const effectiveTrackY = renderer.computeTargetTrackY(activeIdx) + ctrl.manualOffsetY;

    if (isSpotifyMode) {
      ctrl.trackY = effectiveTrackY;
      ctrl.trackVy = 0;
      ctrl.targetTrackY = effectiveTrackY;
      ctrl.trackSettled = false;
      renderer.applyTrackTransform(effectiveTrackY, false);
    } else {
      ctrl.trackY = 0;
      ctrl.trackVy = 0;
      ctrl.targetTrackY = 0;
      ctrl.trackSettled = true;
      renderer.applyTrackTransform(0, true);
    }

    const anchorHeight = rs.metrics[activeIdx]?.height || 44;
    const stepPitch = Math.max(42, anchorHeight + rs.lineGap);
    if (ctrl.animState.length !== len) ctrl.animState = new Array(len);
    const frameCtx = {
      appearance: getAppearance(),
      isLight: !!(typeof document !== 'undefined' && document.body && document.body.classList.contains('theme-light')),
      vpHeight: vpH
    };

    for (let i = win.start; i <= win.end; i++) {
      const card = rs.cards[i];
      if (!card) continue;
      const h = rs.metrics[i].height;
      const screenY = rs.lineTops[i] + effectiveTrackY;
      const lineCenterY = screenY + h * 0.5;
      const distSteps = Math.abs(lineCenterY - anchorY) / stepPitch;
      const scrubOp = Math.max(0.42, 1 - Math.pow(Math.min(1, distSteps / 5.0), 0.85) * 0.55);

      // Reuse slot in-place (zero per-frame object allocations during scrubbing)
      const st = ensureAnimSlot(i);
      st.layoutMode = isSpotifyMode ? 'spotify' : 'normal';
      st.y = screenY; st.startY = screenY; st.targetY = screenY;
      st.moveElapsed = 0; st.moveDelay = 0; st.moveDur = 0; st.moveDone = true;
      st.scale = 1.0; st.vScale = 0; st.targetScale = 1.0;
      st.op = scrubOp; st.startOp = scrubOp; st.targetOp = scrubOp;
      st.opElapsed = 0; st.opDelay = 0; st.opDur = 0; st.opDone = true;
      st.blur = 0; st.startBlur = 0; st.targetBlur = 0;
      st.blurElapsed = 0; st.blurDelay = 0; st.blurDur = 0; st.blurDone = true;
      st.glow = 0; st.targetGlow = 0; st.disableGlow = true;
      st.inViewport = false; st.blurEnabled = false; st.allowEdgeBlur = false; st.settled = true; st.initialized = true;
      renderer.applyCardTop(card, st, isSpotifyMode ? rs.lineTops[i] : 0);
      renderer.applyCardVisualState(card, st, i, ctrl.trackY, ctrl.trackSettled, frameCtx);
    }
  }

  function scheduleScrubRender() {
    if (ctrl.scrubRafId !== null) return;
    ctrl.scrubRafId = requestAnimationFrame(renderScrubFrame);
    recordLoopSnapshot();
  }

  function applyInstantSnapFrame(vp, fn) {
    if (!vp) { fn(); return; }
    const wasSnap = vp.classList.contains('is-instant-snap');
    if (!wasSnap) vp.classList.add('is-instant-snap');
    fn();
    if (!wasSnap) {
      if (ctrl.pendingSnapRafId !== null) {
        cancelAnimationFrame(ctrl.pendingSnapRafId);
        ctrl.pendingSnapRafId = null;
      }
      if (typeof requestAnimationFrame === 'function') {
        ctrl.pendingSnapRafId = requestAnimationFrame(() => {
          ctrl.pendingSnapRafId = null;
          if (getRenderer().dom.viewport === vp || vp.isConnected) vp.classList.remove('is-instant-snap');
        });
      } else {
        vp.classList.remove('is-instant-snap');
      }
    }
  }

  function reflow(instant = true) {
    const renderer = getRenderer();
    if (!renderer.dom.viewport || !renderer.state.cards.length) return;
    if (!renderer.measureMetrics()) return;
    const lastIdx = getCore().getLastActiveIdx();
    if (ctrl.userInteracting) {
      ctrl.manualOffsetY = hardClampManualOffsetY(ctrl.manualOffsetY, Math.max(0, lastIdx));
      renderScrubFrame();
      return;
    }
    ctrl.needsInitialLayout = false;
    if (instant) {
      applyInstantSnapFrame(renderer.dom.viewport, () => {
        applyLayout(lastIdx, { instant: true, prevIdx: lastIdx });
      });
    } else {
      applyLayout(lastIdx, { instant: false, prevIdx: lastIdx });
    }
  }

  function scheduleAutoResume() {
    if (ctrl.resumeTimer) clearTimeout(ctrl.resumeTimer);
    ctrl.resumeTimer = setTimeout(() => {
      ctrl.resumeTimer = null;
      resumeAutoScroll(false);
    }, 2500);
  }

  function setUserScrollingState(active) {
    const flag = !!active;
    ctrl.isUserScrolling = flag;
    ctrl.userInteracting = flag;
    root.isUserScrollingLyrics = flag;
    const dom = getRenderer().dom;
    if (dom.viewport) dom.viewport.classList.toggle('is-user-scrolling', flag);
    if (dom.pill) dom.pill.classList.toggle('visible', flag);
  }

  function onPointerDown(e) {
    const renderer = getRenderer();
    if (!getSettings().getLyricsData().length || !renderer.state.cards.length) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (renderer.state.metricsDirty || renderer.state.vpHeight <= 0) {
      if (!renderer.measureMetrics()) return;
    }
    if (ctrl.resumeTimer) { clearTimeout(ctrl.resumeTimer); ctrl.resumeTimer = null; }
    ctrl.activePointerId = e.pointerId;
    ctrl.startClientY = e.clientY;
    ctrl.startManualOffsetY = ctrl.isUserScrolling
      ? ctrl.manualOffsetY
      : getCurrentScrubOffsetFromRest(getCore().getLastActiveIdx());
    ctrl.scrubMoved = false;
    cancelPhysicsLoop();
    renderer.dom.viewport.classList.add('is-scrubbing');
  }

  function onPointerMove(e) {
    if (ctrl.activePointerId === null || e.pointerId !== ctrl.activePointerId) return;
    const dy = e.clientY - ctrl.startClientY;
    if (!ctrl.scrubMoved && Math.abs(dy) > 5) {
      ctrl.scrubMoved = true;
      ctrl.isScrubbing = true;
      setUserScrollingState(true);
      try { getRenderer().dom.viewport.setPointerCapture(e.pointerId); } catch (err) {}
    }
    if (!ctrl.scrubMoved) return;
    ctrl.manualOffsetY = clampManualOffsetY(ctrl.startManualOffsetY + dy, Math.max(0, getCore().getLastActiveIdx()));
    scheduleScrubRender();
  }

  function onPointerUp(e) {
    if (ctrl.activePointerId === null || e.pointerId !== ctrl.activePointerId) return;
    const wasMoved = ctrl.scrubMoved;
    ctrl.activePointerId = null;
    ctrl.isScrubbing = false;
    const vp = getRenderer().dom.viewport;
    try {
      if (vp && vp.hasPointerCapture && vp.hasPointerCapture(e.pointerId)) {
        vp.releasePointerCapture(e.pointerId);
      }
    } catch (err) {}

    if (!wasMoved) {
      if (!ctrl.userInteracting && vp) vp.classList.remove('is-scrubbing');
      if (ctrl.isUserScrolling) scheduleAutoResume();
      return;
    }

    ctrl.manualOffsetY = hardClampManualOffsetY(ctrl.manualOffsetY, Math.max(0, getCore().getLastActiveIdx()));
    scheduleScrubRender();
    scheduleAutoResume();

    if (ctrl.scrubResetTimer !== null) clearTimeout(ctrl.scrubResetTimer);
    ctrl.scrubResetTimer = setTimeout(() => {
      ctrl.scrubResetTimer = null;
      ctrl.scrubMoved = false;
    }, 60);
  }

  function onWheel(e) {
    const renderer = getRenderer();
    if (!getSettings().getLyricsData().length || !renderer.state.cards.length) return;
    if (renderer.state.metricsDirty || renderer.state.vpHeight <= 0) {
      if (!renderer.measureMetrics()) return;
    }
    if (!ctrl.isUserScrolling) {
      ctrl.manualOffsetY = getCurrentScrubOffsetFromRest(getCore().getLastActiveIdx());
    }
    setUserScrollingState(true);
    renderer.dom.viewport.classList.add('is-scrubbing');
    ctrl.manualOffsetY = hardClampManualOffsetY(ctrl.manualOffsetY - e.deltaY, Math.max(0, getCore().getLastActiveIdx()));
    scheduleScrubRender();
    scheduleAutoResume();
  }

  function onTrackClick(e) {
    if (ctrl.scrubMoved) return;
    const data = getSettings().getLyricsData();
    const card = e.target && typeof e.target.closest === 'function' ? e.target.closest('.lrc-line-card[data-lrc-idx]') : null;
    if (!card) return;
    const idx = Number(card.dataset.lrcIdx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= data.length) return;
    const item = data[idx];
    const snap = getCore().getPlaybackSnapshot();
    if (snap.duration > 0 && item) {
      const seekTarget = isFinite(item.time) ? item.time - getSettings().getOffset() : 0;
      if (typeof root.seekActivePlayback === 'function') root.seekActivePlayback(Math.max(0, seekTarget));
      resumeAutoScroll(false, idx);
      if (typeof root.vibrate === 'function') root.vibrate();
    }
  }

  /* -------- Playback Sync (Single Unified rAF Loop) -------- */
  function syncRealTime(instantScroll = false, frameNow = 0) {
    const settings = getSettings();
    const core = getCore();
    const renderer = getRenderer();
    const data = settings.getLyricsData();
    if (!data.length) return;

    const snap = core.getPlaybackSnapshot();
    const effectiveTime = snap.currentTime + settings.getOffset();
    const aIdx = core.resolveActiveIndex(effectiveTime, { instant: !!instantScroll });
    const prevIdx = core.getLastActiveIdx();

    const inSystemPip = !!(typeof document !== 'undefined' && document.body && document.body.classList.contains('yms-in-pip'));
    const lyricsTabActive = renderer.isLyricsTabActive();
    const allowFullDomUpdate = lyricsTabActive || !!instantScroll;

    if (aIdx !== prevIdx) {
      recordDebug('activeIdxChanges', 1);
      core.setLastActiveIdx(aIdx);
      if (root.YMSDiag && typeof root.YMSDiag.recordLifecycleEvent === 'function') {
        root.YMSDiag.recordLifecycleEvent('lyrics_sync', { from: prevIdx, to: aIdx, instant: !!instantScroll });
      }

      const peek = core.resolvePeekTexts(data, aIdx);
      renderer.setPeekState(peek.current, peek.next);
      renderer.updateYouTubeLyricsDOM(null, { instant: !!instantScroll });

      if (root.YMSFloatingPiP && typeof root.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
        const fpipState = typeof root.YMSFloatingPiP.getState === 'function' ? root.YMSFloatingPiP.getState() : null;
        if (inSystemPip || document.hidden || !!(fpipState && fpipState.active)) {
          if (ctrl.pendingPipNotifyTimer !== null) clearTimeout(ctrl.pendingPipNotifyTimer);
          ctrl.pendingPipNotifyTimer = setTimeout(() => {
            ctrl.pendingPipNotifyTimer = null;
            try {
              if (root.YMSFloatingPiP && typeof root.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
                root.YMSFloatingPiP.notifyLyricsStateChanged('line');
              }
            } catch (e) {}
          }, 0);
        }
      }

      if (!allowFullDomUpdate) {
        ctrl.lyricsViewSyncDirty = true;
        if (inSystemPip) ensureSyncLoop();
        return;
      }

      renderer.cacheWordSpansForLine(aIdx, true);

      const vp = renderer.getEl('viewport', 'lyrics-view');
      if (!ctrl.userInteracting && vp && vp.clientHeight > 0) {
        ctrl.lyricsViewSyncDirty = false;
        ctrl.needsInitialLayout = false;
        if (instantScroll) {
          applyInstantSnapFrame(vp, () => applyLayout(aIdx, { instant: true, prevIdx, frameNow }));
        } else {
          applyLayout(aIdx, { instant: false, prevIdx, frameNow });
        }
      } else if (ctrl.userInteracting) {
        ctrl.lyricsViewSyncDirty = false;
        ctrl.needsInitialLayout = false;
        const rs = renderer.state;
        const sStart = rs.isWindowed ? Math.max(0, rs.windowStart) : 0;
        const sEnd = rs.isWindowed ? Math.min(rs.cards.length - 1, rs.windowEnd) : (rs.cards.length - 1);
        for (let i = sStart; i <= sEnd; i++) {
          if (rs.cards[i]) rs.cards[i].classList.toggle('active', aIdx >= 0 && i === aIdx);
        }
      } else {
        ctrl.lyricsViewSyncDirty = true;
      }
    } else {
      recordDebug('activeIdxSkipped', 1);
      if ((ctrl.lyricsViewSyncDirty || ctrl.needsInitialLayout || renderer.state.metricsDirty) && allowFullDomUpdate && renderer.state.cards.length > 0) {
        const vp = renderer.getEl('viewport', 'lyrics-view');
        if (!ctrl.userInteracting && vp && vp.clientHeight > 0) {
          ctrl.lyricsViewSyncDirty = false;
          ctrl.needsInitialLayout = false;
          renderer.cacheWordSpansForLine(aIdx, false);
          const keepGliding = (ctrl.animRafId !== null || ctrl.physicsPending || !ctrl.trackSettled) && !instantScroll;
          if (keepGliding && renderer.measureMetrics()) {
            applyLayout(aIdx, { instant: false, prevIdx: aIdx, frameNow });
          } else {
            applyInstantSnapFrame(vp, () => applyLayout(aIdx, { instant: true, prevIdx: aIdx, frameNow }));
          }
        }
      }
    }

    const activeIdx = core.getLastActiveIdx();
    if (!allowFullDomUpdate || activeIdx < 0) return;

    if (settings.isWordSyncEnabled()) {
      const lineObj = data[activeIdx];
      const nextLineObj = data[activeIdx + 1];
      if (lineObj && Array.isArray(lineObj.words) && lineObj.words.length > 0 && renderer.state.activeWordSpans.length > 0) {
        const { activeWordIdx, fillPct } = core.resolveWordProgress(lineObj, nextLineObj, effectiveTime);
        renderer.applyWordProgress(activeWordIdx, fillPct, !!instantScroll);
      }
    }
  }

  function shouldRunSyncLoop() {
    const body = (typeof document !== 'undefined') ? document.body : null;
    const inSystemPip = !!(body && body.classList.contains('yms-in-pip'));
    if (document.hidden && !inSystemPip) return false;
    const snap = getCore().getPlaybackSnapshot();
    const onPlayer = !!(body && body.classList.contains('on-player-tab'));
    const onLyrics = getRenderer().isLyricsTabActive();
    return !!(snap.isPlaying && !root.isSeekScrubbing && (onPlayer || onLyrics || inSystemPip));
  }

  function stopSyncLoop() {
    const hadLoop = ctrl.playbackSyncRafId !== null;
    if (ctrl.playbackSyncRafId !== null) {
      cancelAnimationFrame(ctrl.playbackSyncRafId);
      ctrl.playbackSyncRafId = null;
      recordDebug('animCancels', 1);
    }
    ctrl.lastPlaybackSyncTickTs = 0;
    ctrl.lastRafRawTs = 0;
    ctrl.rafWarmupFrames = 0;
    if (hadLoop && root.YMSDiag && typeof root.YMSDiag.setLoopActive === 'function') {
      root.YMSDiag.setLoopActive('playback_sync', false);
    }
    if (ctrl.physicsPending && !ctrl.userInteracting && ctrl.animRafId === null) {
      const isHiddenNow = !!(typeof document !== 'undefined' && (document.hidden || document.body?.classList.contains('app-hidden')));
      if (!isHiddenNow && getRenderer().isLyricsTabActive()) {
        ctrl.animRafId = requestAnimationFrame(stepPhysicsFrame);
        recordDebug('animStarts', 1);
        recordLoopSnapshot();
      }
    }
  }

  function ensureSyncLoop() {
    if (!shouldRunSyncLoop()) {
      stopSyncLoop();
      return;
    }
    if (ctrl.playbackSyncRafId !== null) return;
    if (getRenderer().isLyricsTabActive() && ctrl.animRafId !== null) {
      cancelAnimationFrame(ctrl.animRafId);
      ctrl.animRafId = null;
      ctrl.physicsPending = true;
      recordDebug('animCancels', 1);
    }
    ctrl.lastPlaybackSyncTickTs = 0;
    ctrl.lastRafRawTs = 0;
    ctrl.rafWarmupFrames = 0;
    if (root.YMSDiag && typeof root.YMSDiag.setLoopActive === 'function') {
      root.YMSDiag.setLoopActive('playback_sync', true);
    }
    ctrl.playbackSyncRafId = requestAnimationFrame(unifiedRafLoop);
    recordDebug('animStarts', 1);
    recordLoopSnapshot();
  }

  function unifiedRafLoop(now) {
    ctrl.playbackSyncRafId = null;
    const body = (typeof document !== 'undefined') ? document.body : null;
    const inSystemPip = !!(body && body.classList.contains('yms-in-pip'));
    const isHiddenNow = !!document.hidden || !!(body && body.classList.contains('app-hidden'));
    if (isHiddenNow && !inSystemPip) {
      ctrl.lastRafRawTs = 0;
      ctrl.rafWarmupFrames = 0;
      if (root.YMSDiag && typeof root.YMSDiag.setLoopActive === 'function') {
        root.YMSDiag.setLoopActive('playback_sync', false, { reason: 'hidden' });
      }
      return;
    }

    const snap = getCore().getPlaybackSnapshot();
    const onPlayer = !!(body && body.classList.contains('on-player-tab'));
    const renderer = getRenderer();
    const onLyrics = renderer.isLyricsTabActive();
    const playerTab = renderer.getEl('playerTab', 'tab-player');

    if (!snap.isPlaying || root.isSeekScrubbing || (!onPlayer && !onLyrics && !inSystemPip)) {
      ctrl.lastRafRawTs = 0;
      ctrl.rafWarmupFrames = 0;
      if (root.YMSDiag && typeof root.YMSDiag.setLoopActive === 'function') {
        root.YMSDiag.setLoopActive('playback_sync', false, { reason: 'idle' });
      }
      if (onLyrics && ctrl.physicsPending && !ctrl.userInteracting && ctrl.animRafId === null) {
        ctrl.animRafId = requestAnimationFrame(stepPhysicsFrame);
        recordDebug('animStarts', 1);
        recordLoopSnapshot();
      }
      return;
    }

    const frameNow = now || (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (!inSystemPip && !document.hidden && (onLyrics || onPlayer)) {
      ctrl.rafWarmupFrames++;
      if (ctrl.rafWarmupFrames > 3 && ctrl.lastRafRawTs > 0) {
        const rawGap = frameNow - ctrl.lastRafRawTs;
        if (rawGap > 0 && rawGap < 90 && root.YMSPerf && typeof root.YMSPerf.reportRuntimeFrame === 'function') {
          root.YMSPerf.reportRuntimeFrame(rawGap);
        }
      }
      ctrl.lastRafRawTs = frameNow;
    } else {
      ctrl.lastRafRawTs = 0;
      ctrl.rafWarmupFrames = 0;
    }

    const perf = getSettings().getPerfConfig();
    const targetFps = onLyrics ? perf.syncFps : (inSystemPip ? Math.min(30, perf.syncFps) : perf.waveformFps);
    const minFrameMs = targetFps >= 60 ? 13.5 : (1000 / targetFps) * 0.92;
    const shouldRunSyncTick = !(minFrameMs > 0 && ctrl.lastPlaybackSyncTickTs && (frameNow - ctrl.lastPlaybackSyncTickTs) < minFrameMs);
    const shouldStepPhysics = onLyrics && !ctrl.userInteracting && (ctrl.physicsPending || !ctrl.trackSettled);

    if (!shouldRunSyncTick && !shouldStepPhysics) {
      ctrl.playbackSyncRafId = requestAnimationFrame(unifiedRafLoop);
      return;
    }

    if (shouldRunSyncTick) {
      ctrl.lastPlaybackSyncTickTs = frameNow;
      if (onPlayer && !inSystemPip && snap.duration > 0 && typeof root.updateWaveformProgress === 'function') {
        root.updateWaveformProgress(snap.currentTime / snap.duration);
      }
      const isHalfVinyl = !!(playerTab && playerTab.classList.contains('layout-half-vinyl'));
      const isYtBelowLyrics = onPlayer && !inSystemPip && !!(body && body.classList.contains('source-youtube')) && !isHalfVinyl;
      if (getSettings().getLyricsData().length > 0 && (onLyrics || inSystemPip || (onPlayer && isHalfVinyl) || isYtBelowLyrics)) {
        ctrl.isInsidePlaybackSyncTick = true;
        try {
          syncRealTime(false, frameNow);
        } finally {
          ctrl.isInsidePlaybackSyncTick = false;
        }
      }
    }

    if (onLyrics && !ctrl.userInteracting && ctrl.animRafId === null && (ctrl.physicsPending || !ctrl.trackSettled)) {
      advancePhysicsStep(frameNow);
    }

    ctrl.playbackSyncRafId = requestAnimationFrame(unifiedRafLoop);
  }

  function handleTranslationApplied() {
    const renderer = getRenderer();
    const rs = renderer.state;
    if (renderer.isLyricsTabActive() && rs.metrics.length === rs.cards.length && renderer.computeLineTops()) {
      const keepGliding = !ctrl.userInteracting && (ctrl.animRafId !== null || ctrl.physicsPending || !ctrl.trackSettled);
      if (!keepGliding && !ctrl.userInteracting) {
        const idx = getCore().getLastActiveIdx();
        applyLayout(idx, { instant: false, prevIdx: idx });
      }
    } else {
      rs.metricsDirty = true;
      ctrl.lyricsViewSyncDirty = true;
    }
  }

  function resumeAutoScroll(instant = false, targetIdxOverride = null) {
    const renderer = getRenderer();
    const vp = renderer.getEl('viewport', 'lyrics-view');
    if (!vp) return;
    if (ctrl.resumeTimer) { clearTimeout(ctrl.resumeTimer); ctrl.resumeTimer = null; }
    if (ctrl.scrubRafId !== null) { cancelAnimationFrame(ctrl.scrubRafId); ctrl.scrubRafId = null; }

    const wasInteracting = ctrl.userInteracting;
    ctrl.isScrubbing = false;
    setUserScrollingState(false);
    ctrl.manualOffsetY = 0;
    ctrl.activePointerId = null;
    ctrl.scrubMoved = false;
    vp.classList.remove('is-scrubbing');

    if (!renderer.state.cards.length) return;

    const data = getSettings().getLyricsData();
    const core = getCore();
    if (data.length) {
      const syncedIdx = (typeof targetIdxOverride === 'number' && Number.isInteger(targetIdxOverride))
        ? Math.max(-1, Math.min(data.length - 1, targetIdxOverride))
        : core.findActiveLineIndex(core.getPlaybackSnapshot().currentTime + getSettings().getOffset(), data);
      if (syncedIdx !== core.getLastActiveIdx()) {
        core.setLastActiveIdx(syncedIdx);
        renderer.cacheWordSpansForLine(syncedIdx, true);
        const peek = core.resolvePeekTexts(data, syncedIdx);
        renderer.setPeekState(peek.current, peek.next);
        renderer.updateYouTubeLyricsDOM(null, { instant: true });
      }
    }

    const activeIdx = core.getLastActiveIdx();
    ctrl.needsInitialLayout = false;
    ctrl.lyricsViewSyncDirty = false;
    if (instant) {
      applyInstantSnapFrame(vp, () => {
        applyLayout(activeIdx, { instant: true, prevIdx: (wasInteracting || typeof targetIdxOverride === 'number') ? -1 : activeIdx });
      });
    } else {
      applyLayout(activeIdx, { instant: false, prevIdx: (wasInteracting || typeof targetIdxOverride === 'number') ? -1 : activeIdx });
    }

    if (getSettings().isWordSyncEnabled() && data.length && activeIdx >= 0) {
      const lineObj = data[activeIdx];
      const nextLineObj = data[activeIdx + 1];
      if (lineObj && Array.isArray(lineObj.words) && lineObj.words.length > 0) {
        if (!renderer.state.activeWordSpans.length || renderer.state.cachedWordLineIdx !== activeIdx) {
          renderer.cacheWordSpansForLine(activeIdx, false);
        }
        if (renderer.state.activeWordSpans.length > 0) {
          const effectiveTime = core.getPlaybackSnapshot().currentTime + getSettings().getOffset();
          const { activeWordIdx, fillPct } = core.resolveWordProgress(lineObj, nextLineObj, effectiveTime);
          renderer.applyWordProgress(activeWordIdx, fillPct, !!instant);
        }
      }
    }
  }

  function initController() {
    const renderer = getRenderer();
    const dom = renderer.bindContainers();
    const vp = dom.viewport;
    const track = dom.track;

    if (track && track.dataset && track.dataset.lrcClickBound !== '1') {
      track.dataset.lrcClickBound = '1';
      track.addEventListener('click', onTrackClick);
      debugStats.boundListeners += 1;
    }

    if (!ctrl.fontsReadyBound && typeof document !== 'undefined' && document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
      ctrl.fontsReadyBound = true;
      document.fonts.ready.then(() => {
        renderer.state.metricsDirty = true;
        ctrl.lyricsViewSyncDirty = true;
        if (renderer.isLyricsTabActive() && renderer.state.cards.length > 0) reflow(true);
      }).catch(() => {});
    }

    if (!vp || (vp.dataset && vp.dataset.lrcVirtualBound === '1')) return;
    if (vp.dataset) vp.dataset.lrcVirtualBound = '1';

    vp.addEventListener('pointerdown', onPointerDown, { passive: true });
    vp.addEventListener('pointermove', onPointerMove, { passive: true });
    vp.addEventListener('pointerup', onPointerUp, { passive: true });
    vp.addEventListener('pointercancel', onPointerUp, { passive: true });
    vp.addEventListener('wheel', onWheel, { passive: true });
    debugStats.boundListeners += 5;

    if (typeof root.ResizeObserver === 'function') {
      if (!ctrl.resizeObserver) {
        ctrl.resizeObserver = new root.ResizeObserver(() => {
          const rs = renderer.state;
          const nextW = vp.clientWidth || 320;
          const nextH = vp.clientHeight;
          if (nextH <= 0) return;
          if (!rs.metricsDirty && nextW === rs.vpWidth && nextH === rs.vpHeight && rs.cards.length > 0 && rs.metrics.length === rs.cards.length) return;
          rs.metricsDirty = true;
          if (renderer.isLyricsTabActive() && rs.cards.length > 0) reflow(true);
        });
        ctrl.resizeObserver.observe(vp);
      }
      if (!ctrl.cardResizeObserver) {
        ctrl.cardResizeObserver = new root.ResizeObserver((entries) => {
          const rs = renderer.state;
          if ((typeof document !== 'undefined' && document.hidden) || !rs.cards.length || !rs.metrics.length) return;
          if (!renderer.isLyricsTabActive()) {
            rs.metricsDirty = true;
            rs.lineTopsDirty = true;
            return;
          }
          let changed = false;
          let minChangedIdx = Infinity;
          for (let k = 0; k < entries.length; k++) {
            const el = entries[k].target;
            const idx = Number(el && el.dataset ? el.dataset.lrcIdx : -1);
            if (!Number.isInteger(idx) || idx < 0 || idx >= rs.metrics.length) continue;
            const measuredH = el ? el.offsetHeight : 0;
            if (measuredH > 0 && Math.abs(measuredH - rs.metrics[idx].height) >= 1.5) {
              rs.metrics[idx].height = measuredH;
              rs.metrics[idx].measured = true;
              changed = true;
              if (idx < minChangedIdx) minChangedIdx = idx;
            }
          }
          if (!changed) return;
          const safeAnchor = Math.max(0, Math.min(rs.cards.length - 1, getCore().getLastActiveIdx()));
          const prevBaseTrackY = (rs.lineTops.length === rs.cards.length) ? renderer.computeTargetTrackY(safeAnchor) : 0;
          if (!ctrl.userInteracting && renderer.computeLineTops()) {
            const winStart = Math.max(0, rs.windowStart);
            const winEnd = Math.min(rs.cards.length - 1, rs.windowEnd);
            const nextTrackY = renderer.computeTargetTrackY(safeAnchor);
            const deltaTrackY = nextTrackY - prevBaseTrackY;
            if (getSettings().isSpotifyMode()) {
              for (let i = winStart; i <= winEnd; i++) {
                renderer.applyCardTop(rs.cards[i], ctrl.animState[i], rs.lineTops[i]);
              }
              if (minChangedIdx <= safeAnchor && Math.abs(deltaTrackY) > 0.05) {
                ctrl.trackY += deltaTrackY;
                ctrl.targetTrackY = nextTrackY;
                renderer.applyTrackTransform(ctrl.trackY, ctrl.trackSettled);
              }
            } else {
              for (let i = winStart; i <= winEnd; i++) {
                const st = ctrl.animState[i];
                if (st && st.initialized && st.layoutMode === 'normal') {
                  const nextY = rs.lineTops[i] + nextTrackY;
                  st.targetY = nextY;
                  if (st.moveDone) {
                    st.y = nextY;
                    renderer.applyCardVisualState(rs.cards[i], st, i, ctrl.trackY, ctrl.trackSettled);
                  }
                }
              }
            }
            rs.metricsDirty = false;
          } else {
            rs.metricsDirty = true;
            reflow(true);
          }
        });
      }
    }

    if (!ctrl.peekMarqueeResizeBound && typeof root.addEventListener === 'function') {
      ctrl.peekMarqueeResizeBound = true;
      ctrl.peekMarqueeResizeHandler = () => {
        if (ctrl.peekMarqueeResizeRaf !== null) cancelAnimationFrame(ctrl.peekMarqueeResizeRaf);
        ctrl.peekMarqueeResizeRaf = requestAnimationFrame(() => {
          ctrl.peekMarqueeResizeRaf = null;
          getRenderer().refreshPeekMarquee();
          getRenderer().updateYouTubeLyricsDOM(null, { instant: true });
        });
      };
      root.addEventListener('resize', ctrl.peekMarqueeResizeHandler, { passive: true });
      debugStats.boundListeners += 1;
    }

    if (!ctrl.cleanupBound && typeof root.addEventListener === 'function') {
      ctrl.cleanupBound = true;
      root.addEventListener('pagehide', cleanup);
      debugStats.boundListeners += 1;
    }
  }

  function resetController() {
    cancelPhysicsLoop();
    if (ctrl.resumeTimer) { clearTimeout(ctrl.resumeTimer); ctrl.resumeTimer = null; }
    if (ctrl.scrubRafId !== null) { cancelAnimationFrame(ctrl.scrubRafId); ctrl.scrubRafId = null; }
    if (ctrl.pendingSnapRafId !== null) { cancelAnimationFrame(ctrl.pendingSnapRafId); ctrl.pendingSnapRafId = null; }
    if (ctrl.scrubResetTimer !== null) { clearTimeout(ctrl.scrubResetTimer); ctrl.scrubResetTimer = null; }
    if (ctrl.pendingPipNotifyTimer !== null) { clearTimeout(ctrl.pendingPipNotifyTimer); ctrl.pendingPipNotifyTimer = null; }
    if (ctrl.cardResizeObserver) {
      try { ctrl.cardResizeObserver.disconnect(); } catch (e) {}
    }
    ctrl.isScrubbing = false;
    setUserScrollingState(false);
    ctrl.manualOffsetY = 0;
    ctrl.startManualOffsetY = 0;
    ctrl.activePointerId = null;
    ctrl.scrubMoved = false;
    ctrl.isFastSeekMode = false;
    ctrl.animState = [];
    ctrl.trackY = 0;
    ctrl.trackVy = 0;
    ctrl.targetTrackY = 0;
    ctrl.trackSettled = true;
    const renderer = getRenderer();
    renderer.state.lastDomTrackY = NaN;
    renderer.state.metricsDirty = true;
    renderer.state.lineTopsDirty = true;
    renderer.state.windowStart = 0;
    renderer.state.windowEnd = -1;
    renderer.state.isWindowed = false;
    renderer.state.activeWordSpans = [];
    renderer.state.lastRenderedWordIdx = -1;
    renderer.state.lastRenderedWordPct = -1;
    renderer.state.cachedWordLineIdx = -1;
    if (renderer.dom.track) renderer.dom.track.style.transform = 'translate3d(0, 0, 0)';
    if (renderer.dom.viewport) renderer.dom.viewport.classList.remove('is-scrubbing', 'is-user-scrolling', 'is-instant-snap');
    if (renderer.dom.pill) renderer.dom.pill.classList.remove('visible');
    getAppearance().resetCaches();
  }

  function onTabDeactivated() {
    cancelPhysicsLoop();
    if (ctrl.resumeTimer) { clearTimeout(ctrl.resumeTimer); ctrl.resumeTimer = null; }
    if (ctrl.scrubRafId !== null) { cancelAnimationFrame(ctrl.scrubRafId); ctrl.scrubRafId = null; }
    if (ctrl.pendingSnapRafId !== null) { cancelAnimationFrame(ctrl.pendingSnapRafId); ctrl.pendingSnapRafId = null; }
    if (ctrl.scrubResetTimer !== null) { clearTimeout(ctrl.scrubResetTimer); ctrl.scrubResetTimer = null; }
    ctrl.isScrubbing = false;
    setUserScrollingState(false);
    ctrl.manualOffsetY = 0;
    ctrl.activePointerId = null;
    ctrl.scrubMoved = false;
    const vp = getRenderer().dom.viewport;
    if (vp) vp.classList.remove('is-scrubbing', 'is-instant-snap');
  }

  function cleanup() {
    stopSyncLoop();
    cancelPhysicsLoop();
    if (ctrl.resumeTimer) { clearTimeout(ctrl.resumeTimer); ctrl.resumeTimer = null; }
    if (ctrl.scrubRafId !== null) { cancelAnimationFrame(ctrl.scrubRafId); ctrl.scrubRafId = null; }
    if (ctrl.pendingSnapRafId !== null) { cancelAnimationFrame(ctrl.pendingSnapRafId); ctrl.pendingSnapRafId = null; }
    if (ctrl.scrubResetTimer !== null) { clearTimeout(ctrl.scrubResetTimer); ctrl.scrubResetTimer = null; }
    if (ctrl.pendingPipNotifyTimer !== null) { clearTimeout(ctrl.pendingPipNotifyTimer); ctrl.pendingPipNotifyTimer = null; }
    if (ctrl.peekMarqueeResizeRaf !== null) { cancelAnimationFrame(ctrl.peekMarqueeResizeRaf); ctrl.peekMarqueeResizeRaf = null; }
    if (ctrl.resizeObserver) {
      try { ctrl.resizeObserver.disconnect(); } catch (e) {}
      ctrl.resizeObserver = null;
    }
    if (ctrl.cardResizeObserver) {
      try { ctrl.cardResizeObserver.disconnect(); } catch (e) {}
      ctrl.cardResizeObserver = null;
    }
    const dom = getRenderer().dom;
    if (dom.track && dom.track.dataset && dom.track.dataset.lrcClickBound === '1') {
      dom.track.removeEventListener('click', onTrackClick);
      delete dom.track.dataset.lrcClickBound;
      debugStats.boundListeners = Math.max(0, debugStats.boundListeners - 1);
    }
    if (dom.viewport && dom.viewport.dataset && dom.viewport.dataset.lrcVirtualBound === '1') {
      dom.viewport.removeEventListener('pointerdown', onPointerDown);
      dom.viewport.removeEventListener('pointermove', onPointerMove);
      dom.viewport.removeEventListener('pointerup', onPointerUp);
      dom.viewport.removeEventListener('pointercancel', onPointerUp);
      dom.viewport.removeEventListener('wheel', onWheel);
      delete dom.viewport.dataset.lrcVirtualBound;
      debugStats.boundListeners = Math.max(0, debugStats.boundListeners - 5);
    }
    if (ctrl.cleanupBound && typeof root.removeEventListener === 'function') {
      root.removeEventListener('pagehide', cleanup);
      ctrl.cleanupBound = false;
      debugStats.boundListeners = Math.max(0, debugStats.boundListeners - 1);
    }
    if (ctrl.peekMarqueeResizeBound && ctrl.peekMarqueeResizeHandler && typeof root.removeEventListener === 'function') {
      root.removeEventListener('resize', ctrl.peekMarqueeResizeHandler);
      ctrl.peekMarqueeResizeBound = false;
      ctrl.peekMarqueeResizeHandler = null;
      debugStats.boundListeners = Math.max(0, debugStats.boundListeners - 1);
    }
    ctrl.animState = [];
    ctrl.lyricsViewSyncDirty = false;
    ctrl.needsInitialLayout = false;
    getRenderer().cleanupDOMRefs();
    getAppearance().resetCaches();
  }

  function markViewSyncDirty(flag) {
    ctrl.lyricsViewSyncDirty = !!flag;
  }

  function markNeedsInitialLayout(flag) {
    ctrl.needsInitialLayout = !!flag;
  }

  root.YMSLyricAnimation = {
    ctrl,
    sampleFluidEaseOut,
    stepSpring,
    applyLayout,
    advancePhysicsStep,
    reflow,
    resumeAutoScroll,
    syncRealTime,
    ensureSyncLoop,
    stopSyncLoop,
    isSyncLoopRunning: () => ctrl.playbackSyncRafId !== null,
    initController,
    resetController,
    onTabDeactivated,
    cleanup,
    handleTranslationApplied,
    markViewSyncDirty,
    markNeedsInitialLayout,
    cancelPhysicsLoop,
    _debugEnabled: debugEnabled,
    _recordDebug: recordDebug,
    setDebug,
    getDebugStats,
    resetDebugStats
  };
})(typeof window !== 'undefined' ? window : globalThis);
