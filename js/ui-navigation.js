/* ==========================================================================
   YMS UI Navigation, Touch Gestures, Overlays, Queue Drawer & WebView Lifecycle
   - Horizontal swipe lock for carousels & sliders (zero tab-swipe conflicts)
   - Bottom sheets, modals, Android Back history management & Queue drawer
   - MediaSession OS lock-screen sync, WakeLock, headset disconnect & YMSWebView
   ========================================================================== */
'use strict';

function initGestures() {
  const artZone = document.getElementById('art-touch-zone');
  if (!artZone || artZone.dataset.gesturesInit === '1') return;
  artZone.dataset.gesturesInit = '1';
  let startX = 0, startY = 0, dX = 0, dY = 0, dragging = false, mode = null;

  artZone.addEventListener('touchstart', e => {
    const tx = e.touches[0].clientX;
    if (tx < 26 || tx > window.innerWidth - 26) { dragging = false; return; }
    startX = tx; startY = e.touches[0].clientY; dX = 0; dY = 0;
    dragging = true; mode = null;
    artZone.classList.add('is-gesturing');
  }, { passive: true });

  artZone.addEventListener('touchmove', e => {
    if (!dragging) return;
    dX = e.touches[0].clientX - startX;
    dY = e.touches[0].clientY - startY;
    if (!mode) {
      if (Math.abs(dX) > Math.abs(dY) && Math.abs(dX) > 12) mode = 'h';
      else if (dY > 12 && Math.abs(dY) > Math.abs(dX)) mode = 'v';
    }
    if (playerLayout !== 'half-vinyl') {
      if (mode === 'h') artZone.style.transform = `translate3d(${dX * 0.36}px, 0, 0) scale(0.96)`;
      else if (mode === 'v') artZone.style.transform = `translate3d(0, ${dY * 0.36}px, 0) scale(0.95)`;
    }
  }, { passive: true });

  artZone.addEventListener('touchend', () => {
    if (!dragging) return;
    dragging = false;
    artZone.classList.remove('is-gesturing');
    artZone.style.transform = '';
    if (mode === 'h') {
      if (dX < -52) { vibrate(); if (typeof playNext === 'function') playNext(); }
      else if (dX > 52) { vibrate(); if (typeof playPrev === 'function') playPrev(); }
    } else if (mode === 'v' && dY > 72) {
      vibrate();
      setTab('folders', document.querySelectorAll('.nav-item')[2]);
    }
  }, { passive: true });
  artZone.addEventListener('touchcancel', () => {
    if (!dragging) return;
    dragging = false;
    artZone.classList.remove('is-gesturing');
    artZone.style.transform = '';
  }, { passive: true });

  const playerDock = document.querySelector('#tab-player .player-bottom-dock');
  if (playerDock && playerDock.dataset.swipeLyricsBound !== '1') {
    playerDock.dataset.swipeLyricsBound = '1';
    let pStartX = 0, pStartY = 0, pTracking = false;
    playerDock.addEventListener('touchstart', e => {
      if (!e.touches || e.touches.length !== 1) { pTracking = false; return; }
      const tgt = e.target;
      if (tgt && tgt.closest && tgt.closest('#wave-seek-wrapper, #art-touch-zone, button, input, select, textarea, [role="slider"], .btn-player-more, .btn-glass-pill, #hv-lyric-peek')) {
        pTracking = false;
        return;
      }
      const morePop = document.getElementById('player-more-popover');
      if (morePop && morePop.classList.contains('active')) { pTracking = false; return; }
      pStartX = e.touches[0].clientX;
      pStartY = e.touches[0].clientY;
      pTracking = true;
    }, { passive: true });
    playerDock.addEventListener('touchend', e => {
      if (!pTracking) return;
      pTracking = false;
      const t = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0] : null;
      if (!t) return;
      const dx = t.clientX - pStartX;
      const dy = t.clientY - pStartY;
      if (dy < -58 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        vibrate();
        setTab('lyrics', document.querySelectorAll('.nav-item')[1]);
      }
    }, { passive: true });
    playerDock.addEventListener('touchcancel', () => { pTracking = false; }, { passive: true });
  }

  initMiniPlayerSwipe();
}

function initBottomSheetSwipe() {
  const sheets = document.querySelectorAll('.bottom-sheet');
  sheets.forEach(sheet => {
    if (sheet.dataset.swipeBound === '1') return;
    sheet.dataset.swipeBound = '1';
    let startY = 0, currY = 0, dragging = false;
    sheet.addEventListener('touchstart', e => {
      if (!sheet.classList.contains('active')) return;
      if (e.target && e.target.closest('input, textarea, select, .queue-drag-handle, [data-queue-drag-handle], .queue-item-swipe-wrap.is-swiping')) return;
      const scroller = sheet.querySelector('.pa-pl-sheet-scroll, .pa-batch-list, #lib-options-body, .queue-list-scroll, #yms-settings-sheet-body, .yt-account-sheet-scroll') || sheet;
      if ((scroller.scrollTop || 0) > 2 && !(e.target && e.target.closest('.sheet-drag-handle'))) return;
      startY = e.touches[0].clientY; currY = 0; dragging = true;
    }, { passive: true });
    sheet.addEventListener('touchmove', e => {
      if (!dragging) return;
      const delta = e.touches[0].clientY - startY;
      if (delta > 0) {
        currY = delta;
        sheet.classList.add('is-dragging');
        sheet.style.transform = `translate3d(0, ${delta}px, 0)`;
      }
    }, { passive: true });
    const endSwipe = () => {
      if (!dragging) return;
      dragging = false;
      sheet.classList.remove('is-dragging');
      sheet.style.transform = '';
      if (currY > 85) closeAllOverlays();
      currY = 0;
    };
    sheet.addEventListener('touchend', endSwipe, { passive: true });
    sheet.addEventListener('touchcancel', endSwipe, { passive: true });
  });
}

let _miniPlayerDidSwipe = false;
function initMiniPlayerSwipe() {
  const miniEl = document.getElementById('mini-player');
  if (!miniEl || miniEl.dataset.swipeBound === '1') return;
  miniEl.dataset.swipeBound = '1';
  let startX = 0, startY = 0, dX = 0, dY = 0, tracking = false, axis = '';
  miniEl.addEventListener('touchstart', e => {
    if (!miniEl.classList.contains('visible')) return;
    if (e.target && e.target.closest('button')) return;
    const t = e.touches && e.touches[0];
    if (!t) return;
    startX = t.clientX; startY = t.clientY; dX = 0; dY = 0;
    tracking = true; axis = ''; _miniPlayerDidSwipe = false;
  }, { passive: true });
  miniEl.addEventListener('touchmove', e => {
    if (!tracking) return;
    const t = e.touches && e.touches[0];
    if (!t) return;
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    if (!axis) {
      if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) {
        axis = 'y';
        miniEl.classList.add('is-dragging');
      } else if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
        axis = 'x';
        miniEl.classList.add('is-dragging');
      } else {
        return;
      }
    }
    if (axis === 'y') {
      dY = dy;
      const clamped = dy < 0 ? Math.max(-72, dy * 0.65) : Math.min(36, dy * 0.45);
      const scale = dy < 0 ? (1 + Math.min(0.02, Math.abs(clamped) * 0.0003)) : (1 - Math.min(0.025, clamped * 0.0007));
      miniEl.style.transform = `translate3d(0, ${clamped.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
    } else if (axis === 'x') {
      dX = dx;
      const clampedX = Math.max(-68, Math.min(68, dx * 0.55));
      miniEl.style.transform = `translate3d(${clampedX.toFixed(1)}px, 0, 0)`;
    }
  }, { passive: true });
  const endMiniSwipe = () => {
    if (!tracking) return;
    tracking = false;
    miniEl.classList.remove('is-dragging');
    miniEl.style.transform = '';
    if (axis === 'y' && dY < -36) {
      _miniPlayerDidSwipe = true;
      vibrate();
      const navItems = getUiNavItems();
      setTab('player', navItems[0]);
      setTimeout(() => { _miniPlayerDidSwipe = false; }, 160);
    } else if (axis === 'x' && Math.abs(dX) > 46) {
      _miniPlayerDidSwipe = true;
      vibrate();
      if (dX < 0 && typeof playNext === 'function') {
        if (typeof triggerSkipNudge === 'function') triggerSkipNudge('next');
        playNext();
      } else if (dX > 0 && typeof playPrev === 'function') {
        if (typeof triggerSkipNudge === 'function') triggerSkipNudge('prev');
        playPrev();
      }
      setTimeout(() => { _miniPlayerDidSwipe = false; }, 180);
    } else if (axis && (Math.abs(dY) > 10 || Math.abs(dX) > 10)) {
      _miniPlayerDidSwipe = true;
      setTimeout(() => { _miniPlayerDidSwipe = false; }, 120);
    }
    axis = ''; dX = 0; dY = 0;
  };
  miniEl.addEventListener('touchend', endMiniSwipe, { passive: true });
  miniEl.addEventListener('touchcancel', endMiniSwipe, { passive: true });
}

const NO_TAB_SWIPE_SELECTOR = '.bottom-nav, #mini-player, #art-touch-zone, #wave-seek-wrapper, #player-more-popover, #lyrics-quick-popover, #word-sync-mode-popover, .btn-player-more, .eq-fader-zone, .eq-band-col, .ytm-hscroll, .ytm-home-card, .ytm-artist-card, .ytm-lib-segment, .yt-chips-row, .lrc-tools-group, .alphabet-index, .lib-nav-pills, .pa-cover-strip, .pa-lib-toolbar, .pa-pl-toolbar, .pa-pl-actions-grid, .pa-pl-actions-bar, .pa-pl-hub-actions, .pa-pl-back-bar, .pa-drag-handle, .blur-slider-row, .segmented-group, [role="slider"], [data-no-tab-swipe="1"], input, textarea, select';

function lockHorizontalScrollElement(el) {
  if (!el || el.nodeType !== 1) return;
  if (el.dataset && el.dataset.hswipeLocked === '1') return;
  if (el.dataset) el.dataset.hswipeLocked = '1';
  const stopBubble = (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); };
  el.addEventListener('touchstart', stopBubble, { passive: true });
  el.addEventListener('touchmove', stopBubble, { passive: true });
  el.addEventListener('touchend', stopBubble, { passive: true });
  el.addEventListener('touchcancel', stopBubble, { passive: true });
}

function lockHorizontalScrollContainers(root) {
  const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
  if (!scope) return;
  const explicit = scope.querySelectorAll('.ytm-hscroll, .ytm-lib-segment, .yt-chips-row, .lrc-tools-group, .lib-nav-pills, .pa-cover-strip, .pa-lib-toolbar, [data-no-tab-swipe="1"]');
  explicit.forEach(lockHorizontalScrollElement);
  if (scope !== document && scope.matches && scope.matches('.ytm-hscroll, .ytm-lib-segment, .yt-chips-row, .lrc-tools-group, .lib-nav-pills, .pa-cover-strip, .pa-lib-toolbar, [data-no-tab-swipe="1"]')) {
    lockHorizontalScrollElement(scope);
  }
}
window.YMSLockHorizontalScroll = lockHorizontalScrollContainers;

function isHorizontalGestureBlocked(target, boundary) {
  if (!target || target.nodeType !== 1) return false;
  if (typeof target.closest === 'function' && target.closest(NO_TAB_SWIPE_SELECTOR)) return true;
  let el = target;
  while (el && el !== boundary && el !== document.body && el !== document.documentElement) {
    if (el.id === 'lyrics-view' || el.id === 'lyrics-track' || (el.classList && el.classList.contains('lrc-line-card'))) {
      return false;
    }
    let ox = (el.style && el.style.overflowX) ? el.style.overflowX : '';
    if (!ox && typeof window.getComputedStyle === 'function') {
      try { ox = window.getComputedStyle(el).overflowX || ''; } catch (e) {}
    }
    const isScrollableX = ox === 'auto' || ox === 'scroll' || ox === 'overlay';
    if (isScrollableX && Number(el.scrollWidth) > Number(el.clientWidth) + 1) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

function captureAncestorScrollLefts(target, boundary) {
  const snaps = [];
  let el = target;
  while (el && el !== boundary && el !== document.body && el !== document.documentElement) {
    if (el.id === 'lyrics-view' || el.id === 'lyrics-track' || (el.classList && el.classList.contains('lrc-line-card'))) {
      break;
    }
    if (Number(el.scrollWidth) > Number(el.clientWidth) + 1) {
      snaps.push({ el, left: Number(el.scrollLeft) || 0 });
    }
    el = el.parentElement;
  }
  return snaps;
}

function didAncestorScrollX(snaps) {
  for (let i = 0; i < snaps.length; i++) {
    const s = snaps[i];
    if (s && s.el && Math.abs((Number(s.el.scrollLeft) || 0) - s.left) > 1) return true;
  }
  return false;
}

function initBottomNavScrub() {
  const navEl = document.querySelector('.bottom-nav');
  if (!navEl || (navEl.dataset && navEl.dataset.navScrubInit === '1')) return;
  if (navEl.dataset) navEl.dataset.navScrubInit = '1';

  const getIndicator = () => document.getElementById('nav-active-indicator');

  let pointerId = null;
  let tracking = false;
  let isDragging = false;
  let suppressClickUntil = 0;
  let startX = 0;
  let startY = 0;
  let navLeft = 0;
  let padLeft = 5;
  let slotWidth = 0;
  let itemCount = 5;
  let curActiveIdx = 0;
  let startSlotIdx = 0;
  let items = [];
  let indicatorEl = null;

  const getCurrentActiveIdx = () => {
    const idx = items.findIndex((btn) => btn.classList.contains('active'));
    if (idx !== -1) return idx;
    const raw = parseInt(navEl.style.getPropertyValue('--nav-active-idx') || '0', 10);
    return Number.isFinite(raw) ? Math.max(0, Math.min(items.length - 1, raw)) : 0;
  };

  const releaseCapture = (id) => {
    if (id == null || typeof navEl.releasePointerCapture !== 'function') return;
    try {
      if (typeof navEl.hasPointerCapture !== 'function' || navEl.hasPointerCapture(id)) {
        navEl.releasePointerCapture(id);
      }
    } catch (e) {}
  };

  const computePct = (clientX) => {
    const maxOffset = Math.max(0, slotWidth * (itemCount - 1));
    const dx = clientX - startX;
    const rawX = (startSlotIdx === curActiveIdx)
      ? (curActiveIdx * slotWidth + dx)
      : (clientX - navLeft - padLeft - slotWidth * 0.5);
    const clampedX = Math.max(0, Math.min(maxOffset, rawX));
    return (clampedX / slotWidth) * 100;
  };

  const finishTracking = (shouldCommit, clientX) => {
    const pid = pointerId;
    const wasDragging = isDragging;
    const originIdx = curActiveIdx;
    const ind = indicatorEl || getIndicator();
    let targetIdx = originIdx;

    if (wasDragging && shouldCommit && slotWidth > 0) {
      const pct = computePct(clientX);
      targetIdx = Math.max(0, Math.min(itemCount - 1, Math.round(pct / 100)));
    }

    tracking = false;
    isDragging = false;
    pointerId = null;
    indicatorEl = null;
    releaseCapture(pid);

    if (wasDragging) {
      suppressClickUntil = Date.now() + 260;
      const finalIdx = shouldCommit ? targetIdx : originIdx;
      const reducedMotion = document.body && document.body.classList.contains('yms-reduced-motion');

      if (ind && ind.style) {
        if (reducedMotion) {
          ind.style.transition = '';
          navEl.style.setProperty('--nav-active-idx', String(finalIdx));
          ind.style.transform = '';
        } else {
          // Pure % -> % transition on the isolated GPU layer (zero px/% unit glitch, zero class toggle on .bottom-nav)
          navEl.style.setProperty('--nav-active-idx', String(finalIdx));
          ind.style.transition = 'transform var(--motion-std) var(--ease-premium)';
          ind.style.transform = `translate3d(${finalIdx * 100}%, 0, 0)`;
        }
      } else {
        navEl.style.setProperty('--nav-active-idx', String(finalIdx));
      }

      if (shouldCommit && targetIdx !== originIdx) {
        const targetEl = items[targetIdx];
        const targetTab = targetEl && targetEl.dataset ? targetEl.dataset.tab : null;
        if (targetTab && typeof setTab === 'function') {
          setTab(targetTab, targetEl, { keepIndicatorTransition: true });
        }
      }
    }
  };

  const initInd = getIndicator();
  if (initInd && !initInd.dataset.ymsTransEndBound) {
    initInd.dataset.ymsTransEndBound = '1';
    initInd.addEventListener('transitionend', (e) => {
      if (e.propertyName === 'transform' && !isDragging) {
        initInd.style.transition = '';
        initInd.style.transform = '';
      }
    });
  }

  const onDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (tracking) return;
    items = Array.from(navEl.querySelectorAll('.nav-item'));
    itemCount = items.length;
    if (itemCount < 2) return;

    const rect = navEl.getBoundingClientRect();
    const cs = window.getComputedStyle(navEl);
    padLeft = parseFloat(cs.paddingLeft) || 0;
    const padRight = parseFloat(cs.paddingRight) || padLeft;
    const innerWidth = rect.width - padLeft - padRight;
    if (innerWidth <= 0) return;

    pointerId = e.pointerId;
    tracking = true;
    isDragging = false;
    startX = e.clientX;
    startY = e.clientY;
    navLeft = rect.left;
    slotWidth = innerWidth / itemCount;
    curActiveIdx = getCurrentActiveIdx();
    startSlotIdx = Math.max(0, Math.min(itemCount - 1, Math.floor((e.clientX - navLeft - padLeft) / slotWidth)));
    indicatorEl = getIndicator();
  };

  const onMove = (e) => {
    if (!tracking || e.pointerId !== pointerId || slotWidth <= 0) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (!isDragging) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.6 && Math.abs(dy) > 12) {
        finishTracking(false, e.clientX);
        return;
      }
      isDragging = true;
      if (indicatorEl && indicatorEl.style) {
        indicatorEl.style.transition = 'none';
      }
      if (typeof navEl.setPointerCapture === 'function') {
        try { navEl.setPointerCapture(pointerId); } catch (err) {}
      }
    }

    if (indicatorEl && indicatorEl.style) {
      const pct = computePct(e.clientX);
      indicatorEl.style.transform = `translate3d(${pct.toFixed(3)}%, 0, 0)`;
    }
  };

  const onUp = (e) => {
    if (!tracking || e.pointerId !== pointerId) return;
    finishTracking(true, e.clientX);
  };

  const onCancel = (e) => {
    if (!tracking || e.pointerId !== pointerId) return;
    finishTracking(false, e.clientX);
  };

  navEl.addEventListener('pointerdown', onDown, { passive: true });
  navEl.addEventListener('pointermove', onMove, { passive: true });
  navEl.addEventListener('pointerup', onUp, { passive: true });
  navEl.addEventListener('pointercancel', onCancel, { passive: true });

  navEl.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

function initMainTabSwipeNavigation() {
  initBottomNavScrub();
  const container = document.getElementById('app-container');
  if (!container) return;
  lockHorizontalScrollContainers(document);
  if (container.dataset && container.dataset.tabSwipeInit === '1') return;
  if (container.dataset) container.dataset.tabSwipeInit = '1';

  let startX = 0, startY = 0, tracking = false, blockedGesture = false, activeScrollLocks = [];

  const resetGesture = () => {
    tracking = false;
    blockedGesture = false;
    activeScrollLocks = [];
  };

  container.addEventListener('touchstart', (e) => {
    resetGesture();
    if (!e.touches || e.touches.length !== 1) { blockedGesture = true; return; }
    if (document.querySelector('.modal-dialog.active, .bottom-sheet.active, .player-more-popover.active, .lyrics-quick-popover.active, .word-sync-mode-popover.active')) {
      blockedGesture = true;
      return;
    }
    const target = e.target;
    if (isHorizontalGestureBlocked(target, container)) {
      blockedGesture = true;
      return;
    }
    const tx = e.touches[0].clientX;
    if (tx < 20 || tx > window.innerWidth - 20) {
      blockedGesture = true;
      return;
    }
    activeScrollLocks = captureAncestorScrollLefts(target, container);
    startX = tx;
    startY = e.touches[0].clientY;
    tracking = true;
  }, { passive: true });

  container.addEventListener('touchmove', (e) => {
    if (blockedGesture || !tracking) return;
    if (!e.touches || e.touches.length !== 1) {
      blockedGesture = true;
      tracking = false;
      return;
    }
    if (isHorizontalGestureBlocked(e.target, container) || didAncestorScrollX(activeScrollLocks)) {
      blockedGesture = true;
      tracking = false;
      return;
    }
    const mdx = Math.abs(e.touches[0].clientX - startX);
    const mdy = Math.abs(e.touches[0].clientY - startY);
    if (mdy > 16 && mdy > mdx * 1.15) {
      tracking = false;
    }
  }, { passive: true });

  container.addEventListener('touchend', (e) => {
    if (blockedGesture) { resetGesture(); return; }
    if (!tracking || !e.changedTouches || !e.changedTouches.length) { resetGesture(); return; }
    const scrolledX = didAncestorScrollX(activeScrollLocks);
    const endBlocked = isHorizontalGestureBlocked(e.target, container);
    tracking = false;
    activeScrollLocks = [];
    if (scrolledX || endBlocked) return;

    const dx = e.changedTouches[0].clientX - startX;
    const dy = e.changedTouches[0].clientY - startY;
    if (Math.abs(dx) > 68 && Math.abs(dx) > Math.abs(dy) * 1.45) {
      const activeTab = document.querySelector('.tab-content.active');
      const curName = activeTab ? activeTab.id.replace('tab-', '') : 'player';
      const curIdx = TAB_ORDER.indexOf(curName);
      if (curIdx === -1) return;
      const nextIdx = dx < 0 ? curIdx + 1 : curIdx - 1;
      if (nextIdx >= 0 && nextIdx < TAB_ORDER.length) {
        vibrate();
        setTab(TAB_ORDER[nextIdx]);
      }
    }
  }, { passive: true });

  container.addEventListener('touchcancel', resetGesture, { passive: true });
}

function initVisualViewportKeyboardListener() {
  if (window.visualViewport && !window.__ymsVisualViewportBound) {
    window.__ymsVisualViewportBound = true;
    const initialHeight = window.visualViewport.height;
    window.visualViewport.addEventListener('resize', () => {
      document.body.classList.toggle('keyboard-open', window.visualViewport.height < initialHeight * 0.78);
    });
  }
}

let overlayHistoryCount = 0;
let pendingProgrammaticPopCount = 0;
let pendingOverlayHistoryTimer = null;

function hasAnyActiveOverlayDom() {
  return !!document.querySelector('.bottom-sheet.active, .modal-dialog.active, .player-more-popover.active, .lyrics-quick-popover.active, .word-sync-mode-popover.active');
}

function scheduleOverlayHistorySync() {
  if (pendingOverlayHistoryTimer) {
    clearTimeout(pendingOverlayHistoryTimer);
    pendingOverlayHistoryTimer = null;
  }
  pendingOverlayHistoryTimer = setTimeout(() => {
    pendingOverlayHistoryTimer = null;
    if (!hasAnyActiveOverlayDom() && overlayHistoryCount > 0) {
      overlayHistoryCount = 0;
      pendingProgrammaticPopCount++;
      try { history.back(); } catch (e) { pendingProgrammaticPopCount = Math.max(0, pendingProgrammaticPopCount - 1); }
      setTimeout(() => {
        if (pendingProgrammaticPopCount > 0) pendingProgrammaticPopCount--;
      }, 320);
    }
  }, 0);
}

function pushOverlayState(tag) {
  if (pendingOverlayHistoryTimer) {
    clearTimeout(pendingOverlayHistoryTimer);
    pendingOverlayHistoryTimer = null;
  }
  try {
    if (overlayHistoryCount > 0) {
      history.replaceState({ ymsOverlay: tag }, '');
    } else {
      history.pushState({ ymsOverlay: tag }, '');
      overlayHistoryCount = 1;
    }
  } catch (e) {}
}

function resetMainTitleMarquee(container, trackEl, cloneEl) {
  if (container) container.classList.remove('is-overflowing');
  if (trackEl) {
    trackEl.classList.remove('scroll-marquee');
    trackEl.style.removeProperty('--title-marquee-shift');
    trackEl.style.removeProperty('--title-marquee-dur');
  }
  if (cloneEl && cloneEl.textContent !== '') cloneEl.textContent = '';
}

function checkTitleMarquee(titleText) {
  const container = document.getElementById('marquee-container');
  const trackEl = document.getElementById('title-marquee-track');
  const titleEl = document.getElementById('title');
  const cloneEl = document.getElementById('title-marquee-clone');
  const miniWrapper = document.getElementById('mini-title-wrapper');
  const miniTitleEl = document.getElementById('mini-title');

  const hasExplicitText = (typeof titleText === 'string');
  const resolvedTitle = hasExplicitText
    ? titleText
    : (titleEl ? (titleEl.textContent || '') : '');

  if (titleEl && container) {
    const reducedMotion = !!(document.body && document.body.classList.contains('yms-reduced-motion'));
    const isHidden = !!(typeof document !== 'undefined' && document.hidden);
    const inPiP = !!(document.body && document.body.classList.contains('yms-in-pip'));
    const containerW = container.clientWidth || container.offsetWidth || 0;
    const prev = container._ymsMarqueeState;
    const alreadySynced = prev &&
      prev.title === resolvedTitle &&
      prev.width === containerW &&
      prev.reducedMotion === reducedMotion &&
      prev.inPiP === inPiP &&
      titleEl.textContent === resolvedTitle &&
      (!prev.overflow || (trackEl && trackEl.classList.contains('scroll-marquee')));

    if (!alreadySynced) {
      if (titleEl.textContent !== resolvedTitle) titleEl.textContent = resolvedTitle;
      resetMainTitleMarquee(container, trackEl, cloneEl);

      const titleW = Math.max(titleEl.scrollWidth || 0, titleEl.offsetWidth || 0);
      const isOverflow = !reducedMotion && !isHidden && !inPiP && containerW > 0 && titleW > containerW + 2;
      if (isOverflow && trackEl) {
        const gapPx = 44;
        const shiftPx = Math.ceil(titleW + gapPx);
        const durSec = Math.max(8.0, Math.min(28.0, (shiftPx / 28) / 0.72));
        if (cloneEl) cloneEl.textContent = resolvedTitle;
        trackEl.style.setProperty('--title-marquee-shift', `${shiftPx}px`);
        trackEl.style.setProperty('--title-marquee-dur', `${durSec.toFixed(2)}s`);
        trackEl.classList.add('scroll-marquee');
        container.classList.add('is-overflowing');
      }
      container._ymsMarqueeState = {
        title: resolvedTitle,
        width: containerW,
        reducedMotion,
        inPiP,
        overflow: isOverflow
      };
    }
  }
  if (miniTitleEl && miniWrapper) {
    const wrapW = miniWrapper.offsetWidth || 0;
    const prevRawTitle = miniTitleEl._ymsRawTitle;
    if (prevRawTitle !== resolvedTitle || miniTitleEl._ymsWrapWidth !== wrapW) {
      miniTitleEl.innerText = resolvedTitle;
      miniTitleEl.classList.remove('scroll-marquee');
      if (wrapW > 0 && miniTitleEl.offsetWidth > wrapW) {
        miniTitleEl.innerText = `${resolvedTitle}   •   ${resolvedTitle}   •   `;
        miniTitleEl.classList.add('scroll-marquee');
      }
      miniTitleEl._ymsRawTitle = resolvedTitle;
      miniTitleEl._ymsWrapWidth = wrapW;
      if (prevRawTitle && prevRawTitle !== resolvedTitle && typeof triggerMiniPlayerTrackSwap === 'function') {
        triggerMiniPlayerTrackSwap();
      }
    }
  }
}

const TAB_ORDER = ['player', 'lyrics', 'folders', 'youtube', 'settings'];
const tabHistory = [];
let _cachedTabContents = null;
let _cachedNavItems = null;
let _cachedAppContainerEl = null;
let lastDynamicThemeSrc = '';
let lastDynamicThemePalette = null;

function getUiTabContents() {
  if (!_cachedTabContents || !_cachedTabContents.length || !_cachedTabContents[0].isConnected) {
    _cachedTabContents = Array.from(document.querySelectorAll('.tab-content'));
  }
  return _cachedTabContents;
}

function getUiNavItems() {
  if (!_cachedNavItems || !_cachedNavItems.length || !_cachedNavItems[0].isConnected) {
    _cachedNavItems = Array.from(document.querySelectorAll('.nav-item'));
  }
  return _cachedNavItems;
}

const DYN_PALETTE_CACHE_MAX = 24;
const _dynamicPaletteCache = new Map();
let _dynBgActiveBuffer = 'a';
let _lastDynStageSignature = '';
let _dynBgCrossfadeRaf = 0;

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(Number(n) || 0)));
}

function rgbToHsl(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h /= 6;
    if (h < 0) h += 1;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s <= 0) {
    const v = clampByte(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    clampByte(hue2rgb(p, q, h + 1 / 3) * 255),
    clampByte(hue2rgb(p, q, h) * 255),
    clampByte(hue2rgb(p, q, h - 1 / 3) * 255)
  ];
}

function relativeLuminance(r, g, b) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function wcagContrastRatio(lumA, lumB) {
  const hi = Math.max(lumA, lumB);
  const lo = Math.min(lumA, lumB);
  return (hi + 0.05) / (lo + 0.05);
}

function calibrateDarkModeAccent(r, g, b) {
  let [h, s, l] = rgbToHsl(r, g, b);
  if (s < 0.14) {
    // Low-saturation cover: tint softly toward refined cool silver-slate so UI stays calm & cohesive
    h = 0.62;
    s = 0.15;
  } else if (s > 0.70) {
    // Gently desaturate harsh neon colors so accents stay harmonious and comfortable
    s = Math.min(0.74, 0.70 + (s - 0.70) * 0.14);
  }
  l = Math.max(0.54, Math.min(0.76, l));

  // Target >= 5.5:1 WCAG contrast on dark surface (#12141b -> luminance ~0.009) while avoiding blinding white (> 0.68 lum)
  const DARK_SURFACE_LUM = 0.0115;
  let rgb = hslToRgb(h, s, l);
  let lum = relativeLuminance(rgb[0], rgb[1], rgb[2]);
  for (let i = 0; i < 12; i++) {
    const ratio = wcagContrastRatio(lum, DARK_SURFACE_LUM);
    if (ratio < 5.5 && l < 0.84) {
      l = Math.min(0.84, l + 0.03);
    } else if (lum > 0.68 && l > 0.44) {
      l = Math.max(0.44, l - 0.03);
    } else {
      break;
    }
    rgb = hslToRgb(h, s, l);
    lum = relativeLuminance(rgb[0], rgb[1], rgb[2]);
  }
  const onPrimary = lum >= 0.24 ? '#11131a' : '#ffffff';
  return { rgb, onPrimary, lum };
}

const DYN_ORB_COUNT = 6;
const DEFAULT_MUTED_PALETTE = Object.freeze({
  primary: [122, 130, 150],
  secondary: [74, 82, 102],
  orbs: [
    [48, 62, 98],
    [76, 46, 86],
    [32, 74, 84],
    [22, 26, 42],
    [68, 54, 46],
    [44, 40, 74]
  ]
});

function cloneDefaultMutedPalette() {
  return {
    primary: DEFAULT_MUTED_PALETTE.primary.slice(),
    secondary: DEFAULT_MUTED_PALETTE.secondary.slice(),
    orbs: DEFAULT_MUTED_PALETTE.orbs.map(c => c.slice())
  };
}

function calibrateOrbColor(r, g, b, roleIdx = 0) {
  let [h, s, l] = rgbToHsl(r, g, b);
  if (s < 0.08) {
    // Monochrome cover -> layered cool slate, smoky charcoal & subtle warm ash depth
    const monoShifts = [0.61, 0.72, 0.56, 0.65, 0.58, 0.68];
    h = monoShifts[roleIdx % monoShifts.length];
    s = 0.08 + (roleIdx % 3) * 0.03;
    const monoLs = [0.24, 0.19, 0.22, 0.15, 0.21, 0.17];
    l = Math.max(0.12, Math.min(0.28, monoLs[roleIdx % monoLs.length] + (l - 0.3) * 0.16));
    return hslToRgb(h, s, l);
  }
  // Keep album color identity faithful yet softly blended (no candy/neon glare)
  if (s > 0.44) {
    s = Math.min(0.58, 0.44 + (s - 0.44) * 0.30);
  } else if (s < 0.26) {
    s = Math.min(0.32, s * 1.15);
  }
  // Soft deep-cinema lightness so all 6 album colors weave gently behind dark/AMOLED UI
  const targetMinL = roleIdx === 3 ? 0.13 : 0.17;
  const targetMaxL = roleIdx === 0 ? 0.35 : (roleIdx === 3 ? 0.26 : 0.32);
  if (l < 0.18) {
    l = l * 0.55 + 0.14;
  } else if (l > 0.54) {
    l = 0.30 + (l - 0.54) * 0.10;
  } else {
    l = l * 0.70 + 0.07;
  }
  l = Math.max(targetMinL, Math.min(targetMaxL, l));
  return hslToRgb(h, s, l);
}

function _hueDeltaAbs(a, b) {
  const d = Math.abs(a - b) % 1;
  return d > 0.5 ? 1 - d : d;
}

function _ensureSixOrbs(orbs) {
  const base = Array.isArray(orbs) && orbs.length > 0
    ? orbs.slice(0, DYN_ORB_COUNT).map(c => Array.isArray(c) ? c.slice() : [36, 42, 58])
    : DEFAULT_MUTED_PALETTE.orbs.map(c => c.slice());
  while (base.length < DYN_ORB_COUNT) {
    const src = base[base.length % Math.max(1, orbs ? orbs.length : 1)] || base[base.length - 1];
    const [bh, bs, bl] = rgbToHsl(src[0], src[1], src[2]);
    const nudge = (base.length % 2 === 0) ? 0.045 : -0.045;
    base.push(hslToRgb(bh, bs, Math.max(0.14, Math.min(0.34, bl + nudge))));
  }
  return base;
}

function _prepareDistinctMistPalette(orbs) {
  // Keep every color faithful to the album palette; never synthesize a foreign hue
  const rawHsls = _ensureSixOrbs(orbs).map(rgb => rgbToHsl(rgb[0], rgb[1], rgb[2]));
  const distinct = [];
  for (let i = 0; i < rawHsls.length; i++) {
    let [h, s, l] = rawHsls[i];
    if (s > 0.56) s = 0.56;
    const minL = i === 3 ? 0.13 : 0.17;
    const maxL = i === 0 ? 0.35 : (i === 3 ? 0.26 : 0.32);
    l = Math.max(minL, Math.min(maxL, l));
    if (i > 0) {
      // If a slot repeats a very similar color, keep the exact hue and nudge lightness softly for depth
      const tooClose = distinct.some(d => _hueDeltaAbs(d[0], h) < 0.045 && Math.abs(d[2] - l) < 0.035);
      if (tooClose) {
        const delta = (i % 2 === 0) ? 0.045 : -0.045;
        l = Math.max(minL, Math.min(maxL, l + delta));
      }
    }
    distinct.push([h, s, l]);
  }
  const c = distinct.map(hsl => hslToRgb(hsl[0], hsl[1], hsl[2]));
  // Quiet tinted shadow floor anchors the viewport edges behind all 6 drifting color plates
  const floor = hslToRgb(distinct[0][0], Math.min(0.24, distinct[0][1] * 0.45), 0.065);
  return { c, floor };
}

function _hashSeedFromColors(orbs) {
  let h = 2166136261;
  for (let i = 0; i < orbs.length; i++) {
    const c = orbs[i];
    h ^= (c[0] & 255); h = Math.imul(h, 16777619);
    h ^= (c[1] & 255); h = Math.imul(h, 16777619);
    h ^= (c[2] & 255); h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

let _lastDynOrbsInput = null;
let _lastDynSatBucket = -1;

function _applySaturationToRgb(rgb, satRatio) {
  const s = Math.max(0, Math.min(2.5, Number.isFinite(satRatio) ? satRatio : 1.05));
  const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  return [
    Math.max(0, Math.min(255, Math.round(lum + (rgb[0] - lum) * s))),
    Math.max(0, Math.min(255, Math.round(lum + (rgb[1] - lum) * s))),
    Math.max(0, Math.min(255, Math.round(lum + (rgb[2] - lum) * s)))
  ];
}

function _getDynBgSaturationRatio() {
  if (typeof window !== 'undefined' && typeof window.bgSaturation === 'number' && isFinite(window.bgSaturation)) {
    return Math.max(0, Math.min(2.5, window.bgSaturation / 100));
  }
  return 1.05;
}

function _renderMistPlateCanvas(canvas, rgb, seedOffset, plateIdx) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const w = canvas.width || 72;
  const h = canvas.height || 72;
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) return;
  const imgData = ctx.createImageData(w, h);
  const data = imgData.data;

  // Fill more of the tighter 72x72 canvas box with soft organic lobes so visible clouds stay huge while GPU overdraw drops ~45%
  const rot1 = ((seedOffset + plateIdx * 137) % 628) * 0.01;
  const rot2 = rot1 + 1.05;
  const cos1 = Math.cos(rot1), sin1 = Math.sin(rot1);
  const cos2 = Math.cos(rot2), sin2 = Math.sin(rot2);
  const invSx1 = 1 / (0.43 * 0.43);
  const invSy1 = 1 / (0.33 * 0.33);
  const invSx2 = 1 / (0.37 * 0.37);
  const invSy2 = 1 / (0.44 * 0.44);
  const off2X = Math.cos(rot1 + 0.6) * 0.14;
  const off2Y = Math.sin(rot1 + 0.6) * 0.12;
  const baseR = rgb[0], baseG = rgb[1], baseB = rgb[2];
  const peakAlpha = plateIdx === 0 ? 0.72 : (plateIdx === 3 ? 0.58 : (plateIdx >= 4 ? 0.56 : 0.64));
  const invW = 1 / w;
  const invH = 1 / h;

  let idx = 0;
  for (let py = 0; py < h; py++) {
    const ny = (py + 0.5) * invH;
    // Fade smoothly to 0 near outer ~18% border so canvas rectangle edges are completely invisible
    const ey = Math.min(1, ny * 2.5, (1 - ny) * 2.5);
    const edgeY = ey * ey * (3 - 2 * ey);
    for (let px = 0; px < w; px++) {
      const nx = (px + 0.5) * invW;
      const ex = Math.min(1, nx * 2.5, (1 - nx) * 2.5);
      const edgeMask = edgeY * ex * ex * (3 - 2 * ex);

      // Gentle low-frequency warp breaks up geometric oval symmetry
      const wx = nx - 0.5 + Math.sin(ny * 4.4 + seedOffset * 0.21 + plateIdx) * 0.055;
      const wy = ny - 0.5 + Math.cos(nx * 4.1 - seedOffset * 0.17 + plateIdx * 1.7) * 0.055;

      const rx1 = wx * cos1 + wy * sin1;
      const ry1 = -wx * sin1 + wy * cos1;
      const g1 = Math.exp(-(rx1 * rx1 * invSx1 + ry1 * ry1 * invSy1) * 1.02);

      const dx2 = wx - off2X;
      const dy2 = wy - off2Y;
      const rx2 = dx2 * cos2 + dy2 * sin2;
      const ry2 = -dx2 * sin2 + dy2 * cos2;
      const g2 = Math.exp(-(rx2 * rx2 * invSx2 + ry2 * ry2 * invSy2) * 1.12) * 0.76;

      const density = Math.min(1, (g1 + g2 * (1 - g1 * 0.48)) * edgeMask);
      // Deterministic micro-dither removes 8-bit dark gradient banding on AMOLED panels
      let n = (px * 374761393 + py * 668265263 + (seedOffset + plateIdx * 97) * 1442695041) | 0;
      n = ((n ^ (n >>> 13)) * 1274126177) | 0;
      const dither = (((n ^ (n >>> 16)) & 255) / 255 - 0.5) * 2.6;

      const outR = baseR + dither;
      const outG = baseG + dither;
      const outB = baseB + dither;
      data[idx]     = outR < 0 ? 0 : (outR > 255 ? 255 : outR);
      data[idx + 1] = outG < 0 ? 0 : (outG > 255 ? 255 : outG);
      data[idx + 2] = outB < 0 ? 0 : (outB > 255 ? 255 : outB);
      data[idx + 3] = Math.max(0, Math.min(255, Math.round(Math.pow(density, 1.05) * peakAlpha * 255)));
      idx += 4;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

function renderDynamicMeshLayer(layer, pal) {
  if (!layer || !pal || !Array.isArray(pal.c) || pal.c.length < DYN_ORB_COUNT) return;
  const seed = _hashSeedFromColors(pal.rawC || pal.c);
  for (let i = 0; i < DYN_ORB_COUNT; i++) {
    const canvas = layer.querySelector(`.dyn-mist-${i + 1}`);
    if (canvas) {
      _renderMistPlateCanvas(canvas, pal.c[i], seed & 4095, i);
    }
  }
}

function _setRootVarCached(rootEl, name, val) {
  if (typeof setRootCssVarIfChanged === 'function') {
    setRootCssVarIfChanged(rootEl, name, val);
  } else if (rootEl && rootEl.style) {
    rootEl.style.setProperty(name, String(val));
  }
}

function updateDynamicBgStage(orbs, immediate = false) {
  if (typeof document === 'undefined') return;
  const safeOrbs = Array.isArray(orbs) && orbs.length >= 4
    ? _ensureSixOrbs(orbs)
    : DEFAULT_MUTED_PALETTE.orbs;
  const satRatio = _getDynBgSaturationRatio();
  const satBucket = Math.round(satRatio * 50);
  const signature = safeOrbs.map(c => c.join(',')).join('|') + '@' + satBucket;
  if (signature === _lastDynStageSignature) return;

  _lastDynOrbsInput = safeOrbs.map(c => c.slice());
  _lastDynSatBucket = satBucket;

  const basePal = _prepareDistinctMistPalette(safeOrbs);
  // Pre-bake saturation directly into canvas RGB so CSS needs zero per-frame filter FBO
  const pal = {
    rawC: basePal.c,
    c: basePal.c.map(rgb => _applySaturationToRgb(rgb, satRatio)),
    floor: _applySaturationToRgb(basePal.floor, satRatio)
  };
  const docRoot = document.documentElement;
  if (docRoot && docRoot.style) {
    for (let i = 0; i < DYN_ORB_COUNT; i++) {
      _setRootVarCached(docRoot, `--dyn-bg-c${i + 1}`, pal.c[i].join(', '));
    }
    _setRootVarCached(docRoot, '--dyn-bg-floor', pal.floor.join(', '));
  }

  const stage = document.getElementById('dyn-bg-stage');
  if (!stage) return;
  const layerA = stage.querySelector('.dyn-bg-layer-a');
  const layerB = stage.querySelector('.dyn-bg-layer-b');
  if (!layerA || !layerB) return;

  _lastDynStageSignature = signature;

  const applyColorsToLayer = (layer) => {
    for (let i = 0; i < DYN_ORB_COUNT; i++) {
      layer.style.setProperty(`--dyn-c${i + 1}`, pal.c[i].join(', '));
    }
    renderDynamicMeshLayer(layer, pal);
  };

  if (immediate || typeof requestAnimationFrame !== 'function') {
    const activeLayer = _dynBgActiveBuffer === 'a' ? layerA : layerB;
    const idleLayer = _dynBgActiveBuffer === 'a' ? layerB : layerA;
    applyColorsToLayer(activeLayer);
    activeLayer.classList.add('is-active');
    idleLayer.classList.remove('is-active');
    if (typeof syncDynamicBgMotion === 'function') syncDynamicBgMotion();
    return;
  }

  const nextBuf = _dynBgActiveBuffer === 'a' ? 'b' : 'a';
  const incomingLayer = nextBuf === 'a' ? layerA : layerB;
  const outgoingLayer = nextBuf === 'a' ? layerB : layerA;

  applyColorsToLayer(incomingLayer);
  if (_dynBgCrossfadeRaf) cancelAnimationFrame(_dynBgCrossfadeRaf);
  _dynBgCrossfadeRaf = requestAnimationFrame(() => {
    _dynBgCrossfadeRaf = 0;
    incomingLayer.classList.add('is-active');
    outgoingLayer.classList.remove('is-active');
    _dynBgActiveBuffer = nextBuf;
    if (typeof syncDynamicBgMotion === 'function') syncDynamicBgMotion();
  });
}

window.refreshDynamicBgSaturation = function () {
  if (!_lastDynOrbsInput) return;
  const satBucket = Math.round(_getDynBgSaturationRatio() * 50);
  if (satBucket === _lastDynSatBucket) return;
  updateDynamicBgStage(_lastDynOrbsInput, true);
};

function deriveFallbackPaletteFromKey(keyStr) {
  const s = String(keyStr || 'yms-default');
  if (!keyStr || s === 'yms-default' || s.includes('default-cover.svg')) {
    return cloneDefaultMutedPalette();
  }
  let hash = 2166136261;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const h1 = ((hash >>> 0) % 360) / 360;
  const h2 = (h1 + 0.08) % 1;
  const h3 = (h1 + 0.92) % 1;
  const h4 = (h1 + 0.16) % 1;
  const h5 = (h1 + 0.84) % 1;
  const h6 = (h1 + 0.24) % 1;
  const p = hslToRgb(h1, 0.32, 0.54);
  const sec = hslToRgb(h2, 0.26, 0.44);
  const orbs = [
    calibrateOrbColor(...hslToRgb(h1, 0.34, 0.24), 0),
    calibrateOrbColor(...hslToRgb(h2, 0.30, 0.20), 1),
    calibrateOrbColor(...hslToRgb(h3, 0.28, 0.19), 2),
    calibrateOrbColor(...hslToRgb(h4, 0.24, 0.17), 3),
    calibrateOrbColor(...hslToRgb(h5, 0.26, 0.21), 4),
    calibrateOrbColor(...hslToRgb(h6, 0.22, 0.18), 5)
  ];
  return { primary: p, secondary: sec, orbs };
}

function applyCachedDynamicPalette(pal) {
  if (!pal) return;
  lastDynamicThemePalette = pal;
  const [r, g, b] = pal.primary;
  const [secR, secG, secB] = pal.secondary;
  const isAmoled = document.body.classList.contains('theme-amoled');
  const isLight = document.body.classList.contains('theme-light');
  const isStandardDark = !isAmoled && !isLight;

  const calibrated = isStandardDark ? calibrateDarkModeAccent(r, g, b) : null;
  const uiRgb = calibrated ? calibrated.rgb : [r, g, b];

  if (window.artworkPalette) {
    window.artworkPalette.primary = uiRgb;
    window.artworkPalette.secondary = [secR, secG, secB];
  }

  const root = document.documentElement;
  if (root && root.style) {
    _setRootVarCached(root, '--cover-primary-rgb', `${r}, ${g}, ${b}`);
    _setRootVarCached(root, '--cover-secondary-rgb', `${secR}, ${secG}, ${secB}`);

    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC === 0 ? 0 : (maxC - minC) / maxC;
    const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
    const lumWeight = 1 - Math.abs(lum - 0.52) * 0.45;
    const glowIntensity = Math.max(0.78, Math.min(1.14, 0.80 + sat * 0.26 + lumWeight * 0.08));
    _setRootVarCached(root, '--vinyl-glow-intensity', glowIntensity.toFixed(3));
  }

  if (isDynamicArtEnabled && isStandardDark) {
    _setRootVarCached(root, '--primary', `rgb(${uiRgb[0]}, ${uiRgb[1]}, ${uiRgb[2]})`);
    _setRootVarCached(root, '--primary-rgb', `${uiRgb[0]}, ${uiRgb[1]}, ${uiRgb[2]}`);
    _setRootVarCached(root, '--on-primary', calibrated.onPrimary);
    _setRootVarCached(root, '--primary-container', `rgba(${uiRgb[0]}, ${uiRgb[1]}, ${uiRgb[2]}, 0.24)`);
  }

  const orbColors = Array.isArray(pal.orbs) && pal.orbs.length >= 4
    ? _ensureSixOrbs(pal.orbs)
    : [
        calibrateOrbColor(r, g, b, 0),
        calibrateOrbColor(secR, secG, secB, 1),
        calibrateOrbColor(Math.round((r + secR) * 0.5), Math.round((g + secG) * 0.5), Math.round((b + secB) * 0.5), 2),
        calibrateOrbColor(Math.round(secR * 0.78), Math.round(secG * 0.78), Math.round(secB * 0.78), 3),
        calibrateOrbColor(Math.round(r * 0.68 + secR * 0.32), Math.round(g * 0.68 + secG * 0.32), Math.round(b * 0.68 + secB * 0.32), 4),
        calibrateOrbColor(Math.round(r * 0.32 + secR * 0.68), Math.round(g * 0.32 + secG * 0.68), Math.round(b * 0.32 + secB * 0.68), 5)
      ];
  updateDynamicBgStage(orbColors);

  if (!_cachedAppContainerEl || !_cachedAppContainerEl.isConnected) {
    _cachedAppContainerEl = document.querySelector('.app-container');
  }
  if (_cachedAppContainerEl && _cachedAppContainerEl.style.background) {
    _cachedAppContainerEl.style.background = '';
  }
  if (typeof applyBackgroundSettingsToDOM === 'function') {
    applyBackgroundSettingsToDOM();
  }
}

const _ymsStaggerState = new WeakMap();
const _ymsPrefersReduced = () => {
  try {
    if (document.body && document.body.classList.contains('yms-reduced-motion')) return true;
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) {
    return false;
  }
};

function _isStaggerVisible(el) {
  if (!el || el.nodeType !== 1 || el.hidden) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' && el.type === 'file') return false;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE') return false;
  const st = el.style;
  if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
  return el.offsetParent !== null || (window.getComputedStyle && window.getComputedStyle(el).position === 'fixed');
}

function _pushVisibleUnique(out, seen, el, limit) {
  if (!el || out.length >= limit || seen.has(el) || !_isStaggerVisible(el)) return;
  seen.add(el);
  out.push(el);
}

function _pushFirstChildren(out, seen, root, limit, allowDescendOnce) {
  if (!root || out.length >= limit) return;
  const kids = [];
  for (let i = 0; i < root.children.length; i++) {
    const ch = root.children[i];
    if (_isStaggerVisible(ch)) kids.push(ch);
  }
  if (allowDescendOnce && kids.length === 1 && kids[0].children && kids[0].children.length > 1) {
    _pushFirstChildren(out, seen, kids[0], limit, false);
    return;
  }
  for (let i = 0; i < kids.length && out.length < limit; i++) {
    _pushVisibleUnique(out, seen, kids[i], limit);
  }
}

function collectStaggerTargets(hostEl, mode) {
  const out = [];
  const seen = new Set();
  const MAX = 5;
  if (!hostEl) return out;

  if (mode === 'player') {
    _pushVisibleUnique(out, seen, hostEl.querySelector('.now-playing-header'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('.art-container-outer'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('.track-meta-poweramp'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('.hv-bottom-meta'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('.wave-seek-wrapper'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('.controls-modern-dock'), MAX);
  } else if (mode === 'lyrics') {
    _pushVisibleUnique(out, seen, hostEl.querySelector('.lyrics-toolbar-compact'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('#lyrics-stage-wrapper'), MAX);
  } else if (mode === 'folders') {
    _pushVisibleUnique(out, seen, hostEl.querySelector('#pa-lib-toolbar-slot'), MAX);
    const list = hostEl.querySelector('#song-list');
    _pushFirstChildren(out, seen, list, MAX, true);
  } else if (mode === 'folders-sub') {
    _pushVisibleUnique(out, seen, document.getElementById('pa-lib-toolbar-slot'), MAX);
    _pushFirstChildren(out, seen, hostEl, MAX, true);
  } else if (mode === 'youtube') {
    const activePane = hostEl.querySelector('.yt-subtab-pane.active');
    _pushFirstChildren(out, seen, activePane, MAX, true);
  } else if (mode === 'youtube-sub') {
    _pushFirstChildren(out, seen, hostEl, MAX, true);
  } else if (mode === 'settings') {
    const detail = hostEl.querySelector('#settings-detail-view.active');
    if (detail) {
      _pushFirstChildren(out, seen, detail.querySelector('.settings-panel.active'), MAX, true);
    } else {
      const home = hostEl.querySelector('#settings-home-view');
      if (home) {
        _pushVisibleUnique(out, seen, home.querySelector('#settings-status-card'), MAX);
        _pushVisibleUnique(out, seen, home.querySelector('.settings-quick-grid'), MAX);
        _pushVisibleUnique(out, seen, home.querySelector('.settings-hub-card'), MAX);
      }
    }
  } else if (mode === 'settings-detail') {
    _pushFirstChildren(out, seen, hostEl.querySelector('.settings-panel.active'), MAX, true);
  } else if (mode === 'settings-home') {
    _pushVisibleUnique(out, seen, hostEl.querySelector('#settings-status-card'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('.settings-quick-grid'), MAX);
    _pushVisibleUnique(out, seen, hostEl.querySelector('.settings-hub-card'), MAX);
  } else {
    _pushFirstChildren(out, seen, hostEl, MAX, true);
  }
  return out;
}

const _YMS_CONFLICT_SLIDE_CLASSES = [
  'slide-from-right',
  'slide-from-left',
  'pa-view-enter-right',
  'pa-view-enter-left',
  'yt-view-enter-right',
  'yt-view-enter-left',
  'is-entering',
  'entering'
];

function _stripConflictSlideClasses(el) {
  if (!el || !el.classList) return;
  for (let i = 0; i < _YMS_CONFLICT_SLIDE_CLASSES.length; i++) {
    el.classList.remove(_YMS_CONFLICT_SLIDE_CLASSES[i]);
  }
}

function clearStaggeredEnter(hostEl) {
  if (!hostEl) return;
  const st = _ymsStaggerState.get(hostEl);
  if (st) {
    if (st.timer) clearTimeout(st.timer);
    if (Array.isArray(st.items)) {
      for (let i = 0; i < st.items.length; i++) {
        const it = st.items[i];
        if (it && it.classList) {
          it.classList.remove('yms-stagger-item');
          if (it.style) {
            it.style.removeProperty('--stagger-i');
            it.style.removeProperty('--stagger-x');
            it.style.removeProperty('--stagger-y');
          }
        }
      }
    }
    st.timer = null;
    st.items = [];
    st.gen = (st.gen || 0) + 1;
  }
  if (hostEl.classList) hostEl.classList.remove('yms-stagger-host');
}
window.clearStaggeredEnter = clearStaggeredEnter;

function triggerStaggeredEnter(hostEl, mode, dir = 'up') {
  if (!hostEl || !hostEl.classList) return;
  clearStaggeredEnter(hostEl);
  if (_ymsPrefersReduced()) return;

  // Strip competing horizontal slide classes from host and nested slide wrappers so animations never double-run or replay
  _stripConflictSlideClasses(hostEl);
  const nestedSlides = hostEl.querySelectorAll('.pa-view-enter-right, .pa-view-enter-left, .yt-view-enter-right, .yt-view-enter-left');
  for (let i = 0; i < nestedSlides.length; i++) {
    _stripConflictSlideClasses(nestedSlides[i]);
  }

  const targets = collectStaggerTargets(hostEl, mode);
  if (!targets.length) return;

  const xMag = 12;
  let sx = '0px';
  let sy = '8px';
  if (dir === 'right') {
    sx = xMag + 'px';
    sy = '4px';
  } else if (dir === 'left') {
    sx = -xMag + 'px';
    sy = '4px';
  }

  const prev = _ymsStaggerState.get(hostEl) || { gen: 0, timer: null, items: [] };
  const gen = prev.gen + 1;

  for (let i = 0; i < targets.length; i++) {
    const it = targets[i];
    _stripConflictSlideClasses(it);
    if (it.style) {
      it.style.setProperty('--stagger-i', String(Math.min(i, 3)));
      it.style.setProperty('--stagger-x', sx);
      it.style.setProperty('--stagger-y', sy);
    }
    it.classList.add('yms-stagger-item');
  }

  const timer = setTimeout(() => {
    const cur = _ymsStaggerState.get(hostEl);
    if (!cur || cur.gen !== gen) return;
    clearStaggeredEnter(hostEl);
  }, 260);

  _ymsStaggerState.set(hostEl, { gen, timer, items: targets });
}
window.triggerStaggeredEnter = triggerStaggeredEnter;

function setTab(name, el, opts = {}) {
  const targetTab = document.getElementById('tab-' + name);
  if (targetTab && targetTab.classList.contains('active')) return;

  const tabs = getUiTabContents();
  const navItems = getUiNavItems();
  if (name !== 'player' && typeof closePlayerMoreMenu === 'function') {
    closePlayerMoreMenu();
  }
  if (name !== 'lyrics' && typeof closeLyricsQuickPopover === 'function') {
    closeLyricsQuickPopover();
  }
  if (name !== 'lyrics' && typeof closeWordSyncModePopover === 'function') {
    closeWordSyncModePopover();
  }
  const prevActive = tabs.find(t => t.classList.contains('active'));
  const prevName = prevActive ? prevActive.id.replace('tab-', '') : 'player';
  const prevIdx = TAB_ORDER.indexOf(prevName);
  const nextIdx = TAB_ORDER.indexOf(name);
  const slideDir = (name === 'lyrics')
    ? 'up'
    : (prevIdx !== -1 && nextIdx !== -1 && prevIdx !== nextIdx)
      ? (nextIdx > prevIdx ? 'right' : 'left')
      : 'up';

  if (!opts.isBackNav && prevName && prevName !== name && TAB_ORDER.includes(prevName)) {
    if (name === 'player') {
      tabHistory.length = 0;
    } else if (tabHistory[tabHistory.length - 1] !== prevName) {
      tabHistory.push(prevName);
      if (tabHistory.length > 8) tabHistory.shift();
    }
  }

  if (!el) {
    el = document.querySelector(`.nav-item[data-tab="${name}"]`) ||
         navItems.find(b => b.dataset && b.dataset.tab === name);
  }

  for (let i = 0; i < tabs.length; i++) {
    clearStaggeredEnter(tabs[i]);
    tabs[i].classList.remove('active', 'slide-from-right', 'slide-from-left');
  }
  for (let i = 0; i < navItems.length; i++) {
    navItems[i].classList.remove('active');
  }
  if (targetTab) {
    targetTab.classList.add('active');
  }
  if (el) el.classList.add('active');
  if (nextIdx !== -1) {
    const bottomNavEl = document.querySelector('.bottom-nav');
    if (!opts.keepIndicatorTransition) {
      const indEl = document.getElementById('nav-active-indicator');
      if (indEl && indEl.style && (indEl.style.transform || indEl.style.transition)) {
        indEl.style.transition = '';
        indEl.style.transform = '';
      }
    }
    if (bottomNavEl && bottomNavEl.style) {
      bottomNavEl.style.setProperty('--nav-active-idx', String(nextIdx));
    }
  }

  const isPlayer = (name === 'player');
  document.body.classList.toggle('on-player-tab', isPlayer);
  document.body.classList.toggle('on-lyrics-tab', name === 'lyrics');
  document.body.classList.toggle('on-folders-tab', name === 'folders');
  document.body.classList.toggle('on-youtube-tab', name === 'youtube');
  document.body.classList.toggle('on-settings-tab', name === 'settings');
  if (typeof applyBackgroundSettingsToDOM === 'function') {
    applyBackgroundSettingsToDOM();
  }
  if (isPlayer) {
    if (typeof updateYouTubeDockGeometry === 'function') {
      updateYouTubeDockGeometry();
      requestAnimationFrame(updateYouTubeDockGeometry);
    }
    if (typeof shouldRunVisualizer === 'function' && shouldRunVisualizer() && typeof startVisualizerLoop === 'function') {
      startVisualizerLoop();
    }
  } else {
    if (typeof stopVisualizerLoop === 'function') stopVisualizerLoop(true);
  }

  if (typeof YMSVinylRotation !== 'undefined' && typeof YMSVinylRotation.sync === 'function') {
    YMSVinylRotation.sync();
  }
  if (typeof refreshPeekLyricMarquee === 'function') {
    refreshPeekLyricMarquee();
  }

  if (typeof updateAlphaIndexVisibility === 'function') updateAlphaIndexVisibility(name);

  updateMiniPlayerVisibility();
  if (typeof updateUnifiedMultiSelectBarUI === 'function') updateUnifiedMultiSelectBarUI();

  if (prevName === 'lyrics' && name !== 'lyrics' && typeof onLyricsTabDeactivated === 'function') {
    onLyricsTabDeactivated();
  }

  if (name === 'lyrics') {
    if (typeof resumeAutoScroll === 'function') resumeAutoScroll(true);
    if (typeof syncLyricsRealTime === 'function') syncLyricsRealTime(true);
    if (typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
  } else if (isPlayer) {
    if (typeof syncActiveWaveformProgress === 'function') syncActiveWaveformProgress();
    if (Array.isArray(window.lrcData) && window.lrcData.length > 0 && typeof syncLyricsRealTime === 'function') {
      syncLyricsRealTime(true);
    }
    if (typeof refreshYouTubePlayerLyrics === 'function') refreshYouTubePlayerLyrics(true);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (typeof refreshPeekLyricMarquee === 'function') refreshPeekLyricMarquee();
        checkTitleMarquee();
      });
    } else {
      checkTitleMarquee();
    }
    if (typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
  } else if (name === 'folders') {
    const songListEl = document.getElementById('song-list');
    const needsRender = !!window._libViewDirty || (songListEl && songListEl.children.length === 0 && (typeof allSongs !== 'undefined' && allSongs.length > 0));
    if (needsRender && typeof renderLibraryView === 'function') {
      window._libViewDirty = false;
      window._libNeedsPlayingHighlightSync = false;
      renderLibraryView();
    } else if (window._libNeedsPlayingHighlightSync && typeof updateLibraryNowPlayingState === 'function') {
      window._libNeedsPlayingHighlightSync = false;
      updateLibraryNowPlayingState();
    }
    if (typeof syncLibNavIndicator === 'function') {
      syncLibNavIndicator(true);
    }
  } else if (name === 'settings' && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
    YMSSettings.refreshAll();
  } else if (name === 'youtube' && typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.onTabActivated === 'function') {
    window.YouTubeLibraryModule.onTabActivated();
  }

  if (targetTab && !opts.skipAnimation && !(document.body && document.body.classList.contains('yms-in-pip'))) {
    triggerStaggeredEnter(targetTab, name, slideDir);
  }
}

function expandToFullPlayer(e) {
  if (e) e.stopPropagation();
  if (_miniPlayerDidSwipe) return;
  vibrate();
  const navItems = getUiNavItems();
  setTab('player', navItems[0]);
}

let _lastMiniProgressRatio = -1;
let _miniPlayerSwapTimer = null;

function updateMiniPlayerProgress(ratio, force = false) {
  const miniEl = typeof miniPlayer !== 'undefined' && miniPlayer ? miniPlayer : document.getElementById('mini-player');
  if (!miniEl) return;
  if (!force && !miniEl.classList.contains('visible')) return;
  let nextRatio = Number(ratio);
  if (!isFinite(nextRatio)) {
    const dur = typeof getActivePlaybackDuration === 'function' ? getActivePlaybackDuration() : 0;
    const curr = typeof getActivePlaybackCurrentTime === 'function' ? getActivePlaybackCurrentTime() : 0;
    nextRatio = dur > 0 ? curr / dur : 0;
  }
  const clamped = Math.max(0, Math.min(1, nextRatio || 0));
  if (!force && clamped > 0 && clamped < 1 && Math.abs(clamped - _lastMiniProgressRatio) < 0.0015) return;
  if (!force && clamped === _lastMiniProgressRatio) return;
  _lastMiniProgressRatio = clamped;
  miniEl.style.setProperty('--mini-progress', clamped.toFixed(4));
}

function triggerMiniPlayerTrackSwap() {
  const miniEl = typeof miniPlayer !== 'undefined' && miniPlayer ? miniPlayer : document.getElementById('mini-player');
  if (!miniEl || !miniEl.classList.contains('visible')) return;
  if (document.body && document.body.classList.contains('yms-reduced-motion')) return;
  if (_miniPlayerSwapTimer) {
    clearTimeout(_miniPlayerSwapTimer);
    _miniPlayerSwapTimer = null;
  }
  miniEl.classList.remove('is-track-swapping');
  void miniEl.offsetWidth;
  miniEl.classList.add('is-track-swapping');
  _miniPlayerSwapTimer = setTimeout(() => {
    miniEl.classList.remove('is-track-swapping');
    _miniPlayerSwapTimer = null;
  }, 260);
}

function updateMiniPlayerVisibility() {
  const miniEl = typeof miniPlayer !== 'undefined' && miniPlayer ? miniPlayer : document.getElementById('mini-player');
  if (!miniEl) return;
  const activeEl = getUiTabContents().find(t => t.classList.contains('active'));
  const activeId = activeEl ? activeEl.id : 'tab-player';
  const hasActiveTrack = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.hasActiveTrack()) ||
    (typeof curIndex === 'number' && curIndex !== -1) ||
    !!(typeof window !== 'undefined' && window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative && window.NativeAudioBridgeState.trackKey);
  const showMini = (hasActiveTrack && activeId !== 'tab-player');
  if (miniEl.classList.contains('visible') !== showMini) miniEl.classList.toggle('visible', showMini);
  if (document.body && document.body.classList.contains('has-mini-player') !== showMini) {
    document.body.classList.toggle('has-mini-player', showMini);
  }
  if (showMini) updateMiniPlayerProgress(undefined, true);
}

let _dynamicThemeCanvas = null;
let _dynamicThemeCtx = null;

function extractFourOrbsFromPixels(data) {
  const buckets = new Map();
  let sumR = 0, sumG = 0, sumB = 0, totalCount = 0;
  let bestSatR = 0, bestSatG = 0, bestSatB = 0, maxSat = -1;

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 32) continue;
    const pr = data[i], pg = data[i + 1], pb = data[i + 2];
    const br = (pr * 299 + pg * 587 + pb * 114) / 1000;
    const maxC = Math.max(pr, pg, pb);
    const minC = Math.min(pr, pg, pb);
    const sat = maxC === 0 ? 0 : (maxC - minC) / maxC;

    if (br > 16 && br < 242) {
      sumR += pr; sumG += pg; sumB += pb; totalCount++;
      if (sat > maxSat) {
        maxSat = sat;
        bestSatR = pr; bestSatG = pg; bestSatB = pb;
      }
    }

    // 4-bit quantized color clustering for fast 4-color dominant palette extraction
    const qr = pr >> 4, qg = pg >> 4, qb = pb >> 4;
    const bKey = (qr << 8) | (qg << 4) | qb;
    let entry = buckets.get(bKey);
    if (!entry) {
      entry = { r: 0, g: 0, b: 0, n: 0, scoreSum: 0 };
      buckets.set(bKey, entry);
    }
    const midLumWeight = 1 - Math.abs(br / 255 - 0.48) * 0.72;
    const pixelWeight = (0.35 + sat * 1.45) * Math.max(0.25, midLumWeight);
    entry.r += pr;
    entry.g += pg;
    entry.b += pb;
    entry.n += 1;
    entry.scoreSum += pixelWeight;
  }

  if (totalCount === 0) {
    return cloneDefaultMutedPalette();
  }

  let r = Math.round(sumR / totalCount);
  let g = Math.round(sumG / totalCount);
  let b = Math.round(sumB / totalCount);
  if (maxSat > 0.22) {
    r = Math.round(r * 0.55 + bestSatR * 0.45);
    g = Math.round(g * 0.55 + bestSatG * 0.45);
    b = Math.round(b * 0.55 + bestSatB * 0.45);
  }

  const ranked = Array.from(buckets.values())
    .map((entry) => ({
      rgb: [Math.round(entry.r / entry.n), Math.round(entry.g / entry.n), Math.round(entry.b / entry.n)],
      weight: entry.scoreSum
    }))
    .sort((a, bItem) => bItem.weight - a.weight);

  const selectedRaw = [];
  const colorDist = (c1, c2) => {
    const dr = c1[0] - c2[0], dg = c1[1] - c2[1], db = c1[2] - c2[2];
    return Math.sqrt(dr * dr * 0.30 + dg * dg * 0.59 + db * db * 0.11);
  };

  for (const minDist of [46, 30, 18, 11]) {
    for (let i = 0; i < ranked.length && selectedRaw.length < DYN_ORB_COUNT; i++) {
      const candidate = ranked[i].rgb;
      const farEnough = selectedRaw.every(existing => colorDist(existing, candidate) >= minDist);
      if (farEnough) selectedRaw.push(candidate);
    }
    if (selectedRaw.length >= DYN_ORB_COUNT) break;
  }

  if (!selectedRaw.length) selectedRaw.push([r, g, b]);
  const origCount = selectedRaw.length;
  while (selectedRaw.length < DYN_ORB_COUNT) {
    // Reuse existing colors from the album palette with a subtle lightness shift only (no hue rotation)
    const base = selectedRaw[selectedRaw.length % origCount];
    const [bh, bs, bl] = rgbToHsl(base[0], base[1], base[2]);
    const shiftLum = Math.max(0.15, Math.min(0.34, bl + (selectedRaw.length % 2 === 0 ? 0.05 : -0.05)));
    selectedRaw.push(hslToRgb(bh, bs, shiftLum));
  }

  const orbs = selectedRaw.slice(0, DYN_ORB_COUNT).map((rgb, idx) => calibrateOrbColor(rgb[0], rgb[1], rgb[2], idx));

  // Choose secondary color farthest from primary
  let sec = selectedRaw[1] || [r, g, b];
  let bestSecDist = -1;
  for (let i = 0; i < selectedRaw.length; i++) {
    const c = selectedRaw[i];
    const d = colorDist(c, [r, g, b]);
    if (d > bestSecDist) {
      bestSecDist = d;
      sec = c;
    }
  }
  if (bestSecDist < 36) {
    sec = [
      Math.min(255, Math.round(r * 0.72 + 55)),
      Math.min(255, Math.round(g * 0.85 + 45)),
      Math.min(255, Math.round(b * 1.15 + 35))
    ];
  }

  return {
    primary: [r, g, b],
    secondary: sec,
    orbs
  };
}

function compactPaletteCacheKey(imgSrc) {
  const s = String(imgSrc || '');
  if (s.length <= 200) return s;
  let hash = 2166136261;
  const step = Math.max(1, Math.floor(s.length / 96));
  for (let i = 0; i < s.length; i += step) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `p:${(hash >>> 0).toString(36)}:${s.length}`;
}

function setPaletteCacheEntry(key, palette) {
  if (!key || !palette) return;
  if (_dynamicPaletteCache.has(key)) {
    _dynamicPaletteCache.delete(key);
  } else if (_dynamicPaletteCache.size >= DYN_PALETTE_CACHE_MAX) {
    const oldestKey = _dynamicPaletteCache.keys().next().value;
    if (oldestKey !== undefined) _dynamicPaletteCache.delete(oldestKey);
  }
  _dynamicPaletteCache.set(key, palette);
}

function applyDynamicTheme(imgEl, targetToken = playbackToken) {
  if (!imgEl || !imgEl.src) return;
  const imgSrc = imgEl.src;
  const isFallbackDefault = (typeof isDefaultCover === 'function' && isDefaultCover(imgSrc)) || String(imgSrc).includes('default-cover.svg');
  if (isFallbackDefault) {
    const muted = cloneDefaultMutedPalette();
    lastDynamicThemeSrc = 'yms-default';
    lastDynamicThemePalette = muted;
    applyCachedDynamicPalette(muted);
    return;
  }
  const cacheKey = compactPaletteCacheKey(imgSrc);
  if (cacheKey === lastDynamicThemeSrc && lastDynamicThemePalette) {
    applyCachedDynamicPalette(lastDynamicThemePalette);
    return;
  }
  if (_dynamicPaletteCache.has(cacheKey)) {
    const cachedPal = _dynamicPaletteCache.get(cacheKey);
    if (cachedPal && Array.isArray(cachedPal.orbs) && cachedPal.orbs.length >= DYN_ORB_COUNT) {
      setPaletteCacheEntry(cacheKey, cachedPal);
      lastDynamicThemeSrc = cacheKey;
      lastDynamicThemePalette = cachedPal;
      applyCachedDynamicPalette(cachedPal);
      return;
    }
  }

  const activeToken = targetToken;
  const img = new Image();
  if (/^https?:\/\//i.test(imgSrc)) {
    img.crossOrigin = 'anonymous';
  }
  const applyFallback = () => {
    img.onload = null;
    img.onerror = null;
    if (activeToken !== playbackToken) return;
    const fb = deriveFallbackPaletteFromKey(cacheKey);
    setPaletteCacheEntry(cacheKey, fb);
    lastDynamicThemeSrc = cacheKey;
    lastDynamicThemePalette = fb;
    applyCachedDynamicPalette(fb);
  };
  img.onerror = applyFallback;
  img.onload = () => {
    img.onload = null;
    img.onerror = null;
    if (activeToken !== playbackToken) return;
    try {
      if (!_dynamicThemeCanvas) {
        _dynamicThemeCanvas = document.createElement('canvas');
        _dynamicThemeCanvas.width = 32;
        _dynamicThemeCanvas.height = 32;
        _dynamicThemeCtx = _dynamicThemeCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = _dynamicThemeCtx;
      if (!ctx) return;
      ctx.clearRect(0, 0, 32, 32);
      ctx.drawImage(img, 0, 0, 32, 32);
      const data = ctx.getImageData(0, 0, 32, 32).data;
      const extracted = extractFourOrbsFromPixels(data);
      setPaletteCacheEntry(cacheKey, extracted);
      lastDynamicThemeSrc = cacheKey;
      lastDynamicThemePalette = extracted;
      applyCachedDynamicPalette(extracted);
    } catch (e) {
      applyFallback();
    }
  };
  img.src = imgSrc;
}

function openBottomSheet(songIdx, e) {
  if (e) e.stopPropagation();
  const s = allSongs[songIdx];
  if (!s) return;
  closeAllOverlays();
  window.selectedSheetSongIdx = songIdx;
  const titleEl = document.getElementById('sheet-song-title');
  if (titleEl) titleEl.innerText = s.title;
  const subEl = document.getElementById('sheet-song-sub');
  if (subEl) {
    const dur = s.duration > 0 ? ` • ${fmtTime(s.duration)}` : '';
    const spec = typeof formatAudioSpecShort === 'function' ? formatAudioSpecShort(s) : (s.format || 'AUDIO');
    subEl.innerText = `${s.artist} • ${spec}${dur}${s.missing ? ' • Mất tệp' : ''}`;
  }
  pushOverlayState('sheet');
  document.getElementById('sheet-backdrop')?.classList.add('active');
  document.getElementById('bottom-sheet')?.classList.add('active');
  vibrate();
}

const YMS_OVERLAY_IDS = [
  'player-more-backdrop',
  'player-more-popover',
  'lyrics-quick-backdrop',
  'lyrics-quick-popover',
  'word-sync-mode-backdrop',
  'word-sync-mode-popover',
  'sheet-backdrop',
  'bottom-sheet',
  'metadata-modal',
  'file-info-modal',
  'queue-sheet',
  'yms-settings-sheet',
  'yms-confirm-modal',
  'webview-bridge-modal',
  'coloros-pip-guide-modal',
  'playlist-picker-modal',
  'playlist-context-sheet',
  'playlist-editor-modal',
  'playlist-batch-add-modal',
  'yt-account-sheet',
  'yt-playlist-add-modal',
  'lib-options-sheet',
  'pl-track-context-sheet'
];

function syncPlayerMoreMenuState() {
  const lang = (typeof currentLang !== 'undefined' && currentLang === 'en') ? 'en' : 'vi';
  const favBtn = document.getElementById('btn-fav');
  const isFav = !!(favBtn && favBtn.classList.contains('fav-active'));
  if (favBtn) favBtn.setAttribute('aria-pressed', isFav ? 'true' : 'false');

  const shuf = (typeof isShuffle !== 'undefined') ? !!isShuffle : false;
  const shufBtn = document.getElementById('btn-shuffle');
  const shufLabel = document.getElementById('player-more-shuffle-label');
  if (shufBtn) {
    shufBtn.classList.toggle('active', shuf);
    shufBtn.setAttribute('aria-pressed', shuf ? 'true' : 'false');
  }
  if (shufLabel) {
    shufLabel.textContent = shuf
      ? (lang === 'en' ? 'Shuffle On' : 'Đang trộn')
      : (lang === 'en' ? 'Shuffle' : 'Trộn bài');
  }

  const rep = (typeof repeatMode !== 'undefined') ? (Number(repeatMode) || 0) : 0;
  const repBtn = document.getElementById('btn-repeat');
  const repBadge = document.getElementById('player-more-repeat-badge');
  const repLabel = document.getElementById('player-more-repeat-label');
  if (repBtn) {
    repBtn.classList.toggle('active', rep > 0);
    repBtn.setAttribute('aria-pressed', rep > 0 ? 'true' : 'false');
  }
  if (repBadge) {
    repBadge.hidden = (rep !== 2);
  }
  if (repLabel) {
    if (rep === 2) repLabel.textContent = lang === 'en' ? 'Repeat 1' : 'Lặp 1 bài';
    else if (rep === 1) repLabel.textContent = lang === 'en' ? 'Repeat All' : 'Lặp tất cả';
    else repLabel.textContent = lang === 'en' ? 'Repeat' : 'Lặp lại';
  }
  const modeDot = document.getElementById('player-more-mode-dot');
  if (modeDot) {
    modeDot.hidden = !(shuf || rep > 0);
  }
}

function positionPlayerMorePopover() {
  const popover = document.getElementById('player-more-popover');
  const btn = document.getElementById('btn-player-more');
  if (!popover) return;

  const vw = window.innerWidth || document.documentElement.clientWidth || 360;
  const vh = window.innerHeight || document.documentElement.clientHeight || 640;
  const sideMargin = vw < 340 ? 12 : 14;
  const popWidth = popover.offsetWidth || Math.min(vw - sideMargin * 2, 332);
  const popHeight = popover.offsetHeight || 168;

  const navEl = document.querySelector('.bottom-nav');
  let bottomLimit = vh - 86;
  if (navEl && typeof navEl.getBoundingClientRect === 'function') {
    const navRect = navEl.getBoundingClientRect();
    if (navRect && navRect.height > 0 && navRect.top > 0) {
      bottomLimit = Math.min(vh - 12, navRect.top - 10);
    }
  }
  const topLimit = 14;

  const btnRect = (btn && typeof btn.getBoundingClientRect === 'function') ? btn.getBoundingClientRect() : null;
  const hasRect = !!(btnRect && (btnRect.width > 0 || btnRect.height > 0));
  const anchorX = hasRect ? (btnRect.left + btnRect.width / 2) : (vw / 2);

  const left = Math.max(sideMargin, Math.min(vw - popWidth - sideMargin, anchorX - popWidth / 2));
  const originX = Math.max(16, Math.min(popWidth - 16, anchorX - left));

  let top = Math.max(topLimit, bottomLimit - popHeight);
  let placement = 'above';
  let originY = '100%';

  if (hasRect) {
    const gap = 10;
    const aboveTop = btnRect.top - popHeight - gap;
    const belowTop = btnRect.bottom + gap;
    if (aboveTop >= topLimit) {
      top = Math.min(aboveTop, Math.max(topLimit, bottomLimit - popHeight));
      placement = 'above';
      originY = '100%';
    } else if (belowTop + popHeight <= bottomLimit) {
      top = belowTop;
      placement = 'below';
      originY = '0%';
    } else {
      const spaceAbove = btnRect.top - topLimit;
      const spaceBelow = bottomLimit - btnRect.bottom;
      if (spaceAbove >= spaceBelow) {
        top = Math.max(topLimit, Math.min(aboveTop, bottomLimit - popHeight));
        placement = 'above';
        originY = '100%';
      } else {
        top = Math.max(topLimit, Math.min(belowTop, bottomLimit - popHeight));
        placement = 'below';
        originY = '0%';
      }
    }
  }

  popover.dataset.placement = placement;
  popover.style.setProperty('--pm-left', `${Math.round(left)}px`);
  popover.style.setProperty('--pm-top', `${Math.round(top)}px`);
  popover.style.setProperty('--pm-origin-x', `${Math.round(originX)}px`);
  popover.style.setProperty('--pm-origin-y', originY);
}

function openPlayerMoreMenu() {
  const tabPlayer = document.getElementById('tab-player');
  if (tabPlayer && (!tabPlayer.classList.contains('active') || tabPlayer.classList.contains('layout-half-vinyl'))) {
    return false;
  }
  if (document.body.classList.contains('yms-in-pip')) return false;

  const popover = document.getElementById('player-more-popover');
  const backdrop = document.getElementById('player-more-backdrop');
  const btn = document.getElementById('btn-player-more');
  if (!popover) return false;

  syncPlayerMoreMenuState();
  positionPlayerMorePopover();
  pushOverlayState('player-more');

  popover.classList.add('active');
  popover.setAttribute('aria-hidden', 'false');
  if (backdrop) {
    backdrop.classList.add('active');
    backdrop.setAttribute('aria-hidden', 'false');
  }
  if (btn) {
    btn.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');
  }
  if (!window.__ymsPlayerMoreResizeBound) {
    window.__ymsPlayerMoreResizeBound = true;
    window.addEventListener('resize', () => {
      const p = document.getElementById('player-more-popover');
      if (p && p.classList.contains('active')) positionPlayerMorePopover();
    }, { passive: true });
  }
  return true;
}

function closePlayerMoreMenu(opts = {}) {
  const popover = document.getElementById('player-more-popover');
  const backdrop = document.getElementById('player-more-backdrop');
  const btn = document.getElementById('btn-player-more');
  const wasActive = !!(popover && popover.classList.contains('active'));

  if (popover) {
    popover.classList.remove('active');
    popover.setAttribute('aria-hidden', 'true');
  }
  if (backdrop) {
    backdrop.classList.remove('active');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  if (btn) {
    btn.classList.remove('active');
    btn.setAttribute('aria-expanded', 'false');
  }

  if (!opts.skipHistorySync) {
    if (opts.fromPopState) {
      overlayHistoryCount = 0;
      if (pendingOverlayHistoryTimer) {
        clearTimeout(pendingOverlayHistoryTimer);
        pendingOverlayHistoryTimer = null;
      }
    } else if (wasActive && overlayHistoryCount > 0) {
      scheduleOverlayHistorySync();
    }
  }
  return wasActive;
}

function togglePlayerMoreMenu() {
  const popover = document.getElementById('player-more-popover');
  if (popover && popover.classList.contains('active')) {
    closePlayerMoreMenu();
    return false;
  }
  return openPlayerMoreMenu();
}

function positionLyricsQuickPopover() {
  const popover = document.getElementById('lyrics-quick-popover');
  const btn = document.getElementById('btn-lrc-quick-settings');
  if (!popover) return;

  const vw = window.innerWidth || document.documentElement.clientWidth || 360;
  const sideMargin = vw < 340 ? 12 : 14;
  const popWidth = popover.offsetWidth || Math.min(vw - sideMargin * 2, 272);
  const btnRect = (btn && typeof btn.getBoundingClientRect === 'function') ? btn.getBoundingClientRect() : null;
  const hasRect = !!(btnRect && (btnRect.width > 0 || btnRect.height > 0));

  const rightPx = hasRect ? Math.max(sideMargin, Math.round(vw - btnRect.right)) : sideMargin;
  const topPx = hasRect ? Math.round(btnRect.bottom + 8) : 64;
  const originX = hasRect
    ? Math.max(16, Math.min(popWidth - 16, Math.round(popWidth - (btnRect.width / 2))))
    : Math.round(popWidth - 20);

  popover.style.setProperty('--lq-left', 'auto');
  popover.style.setProperty('--lq-right', `${rightPx}px`);
  popover.style.setProperty('--lq-top', `${topPx}px`);
  popover.style.setProperty('--lq-origin-x', `${originX}px`);
}

function openLyricsQuickPopover() {
  const tabLyrics = document.getElementById('tab-lyrics');
  if (tabLyrics && !tabLyrics.classList.contains('active')) return false;
  if (document.body && document.body.classList.contains('yms-in-pip')) return false;

  const popover = document.getElementById('lyrics-quick-popover');
  const backdrop = document.getElementById('lyrics-quick-backdrop');
  const btn = document.getElementById('btn-lrc-quick-settings');
  if (!popover) return false;

  positionLyricsQuickPopover();
  pushOverlayState('lyrics-quick');

  popover.classList.add('active');
  popover.setAttribute('aria-hidden', 'false');
  if (backdrop) {
    backdrop.classList.add('active');
    backdrop.setAttribute('aria-hidden', 'false');
  }
  if (btn) {
    btn.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');
  }
  if (!window.__ymsLyricsQuickResizeBound) {
    window.__ymsLyricsQuickResizeBound = true;
    window.addEventListener('resize', () => {
      const p = document.getElementById('lyrics-quick-popover');
      if (p && p.classList.contains('active')) positionLyricsQuickPopover();
    }, { passive: true });
  }
  return true;
}

function closeLyricsQuickPopover(opts = {}) {
  const popover = document.getElementById('lyrics-quick-popover');
  const backdrop = document.getElementById('lyrics-quick-backdrop');
  const btn = document.getElementById('btn-lrc-quick-settings');
  const wasActive = !!(popover && popover.classList.contains('active'));

  if (popover) {
    popover.classList.remove('active');
    popover.setAttribute('aria-hidden', 'true');
  }
  if (backdrop) {
    backdrop.classList.remove('active');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  if (btn) {
    btn.classList.remove('active');
    btn.setAttribute('aria-expanded', 'false');
  }

  if (!opts.skipHistorySync) {
    if (opts.fromPopState) {
      overlayHistoryCount = 0;
      if (pendingOverlayHistoryTimer) {
        clearTimeout(pendingOverlayHistoryTimer);
        pendingOverlayHistoryTimer = null;
      }
    } else if (wasActive && overlayHistoryCount > 0) {
      scheduleOverlayHistorySync();
    }
  }
  return wasActive;
}

function toggleLyricsQuickPopover() {
  const popover = document.getElementById('lyrics-quick-popover');
  if (popover && popover.classList.contains('active')) {
    closeLyricsQuickPopover();
    return false;
  }
  return openLyricsQuickPopover();
}

let _suppressWordSyncClickUntil = 0;

function positionWordSyncModePopover() {
  const popover = document.getElementById('word-sync-mode-popover');
  const btn = document.getElementById('btn-word-sync-chip');
  if (!popover) return;

  const vw = window.innerWidth || document.documentElement.clientWidth || 360;
  const sideMargin = vw < 340 ? 12 : 14;
  const popWidth = popover.offsetWidth || Math.min(vw - sideMargin * 2, 232);
  const btnRect = (btn && typeof btn.getBoundingClientRect === 'function') ? btn.getBoundingClientRect() : null;
  const hasRect = !!(btnRect && (btnRect.width > 0 || btnRect.height > 0));

  let leftPx = sideMargin;
  let topPx = 64;
  let originX = Math.round(popWidth / 2);
  if (hasRect) {
    const center = btnRect.left + btnRect.width / 2;
    leftPx = Math.round(Math.max(sideMargin, Math.min(vw - popWidth - sideMargin, center - popWidth / 2)));
    topPx = Math.round(btnRect.bottom + 8);
    originX = Math.round(Math.max(16, Math.min(popWidth - 16, center - leftPx)));
  }

  popover.style.setProperty('--lq-left', `${leftPx}px`);
  popover.style.setProperty('--lq-right', 'auto');
  popover.style.setProperty('--lq-top', `${topPx}px`);
  popover.style.setProperty('--lq-origin-x', `${originX}px`);
}

function openWordSyncModePopover() {
  const tabLyrics = document.getElementById('tab-lyrics');
  if (tabLyrics && !tabLyrics.classList.contains('active')) return false;
  if (document.body && document.body.classList.contains('yms-in-pip')) return false;

  const popover = document.getElementById('word-sync-mode-popover');
  const backdrop = document.getElementById('word-sync-mode-backdrop');
  const btn = document.getElementById('btn-word-sync-chip');
  if (!popover) return false;

  closeLyricsQuickPopover({ skipHistorySync: true });
  if (typeof updateWordSyncButtonsUI === 'function') updateWordSyncButtonsUI();
  positionWordSyncModePopover();
  pushOverlayState('word-sync-mode');

  popover.classList.add('active');
  popover.setAttribute('aria-hidden', 'false');
  if (backdrop) {
    backdrop.classList.add('active');
    backdrop.setAttribute('aria-hidden', 'false');
  }
  if (btn) btn.setAttribute('aria-expanded', 'true');

  if (!window.__ymsWordSyncPopoverResizeBound) {
    window.__ymsWordSyncPopoverResizeBound = true;
    window.addEventListener('resize', () => {
      const p = document.getElementById('word-sync-mode-popover');
      if (p && p.classList.contains('active')) positionWordSyncModePopover();
    }, { passive: true });
  }
  return true;
}

function closeWordSyncModePopover(opts = {}) {
  const popover = document.getElementById('word-sync-mode-popover');
  const backdrop = document.getElementById('word-sync-mode-backdrop');
  const btn = document.getElementById('btn-word-sync-chip');
  const wasActive = !!(popover && popover.classList.contains('active'));

  if (popover) {
    popover.classList.remove('active');
    popover.setAttribute('aria-hidden', 'true');
  }
  if (backdrop) {
    backdrop.classList.remove('active');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  if (btn) btn.setAttribute('aria-expanded', 'false');

  if (!opts.skipHistorySync) {
    if (opts.fromPopState) {
      overlayHistoryCount = 0;
      if (pendingOverlayHistoryTimer) {
        clearTimeout(pendingOverlayHistoryTimer);
        pendingOverlayHistoryTimer = null;
      }
    } else if (wasActive && overlayHistoryCount > 0) {
      overlayHistoryCount = Math.max(0, overlayHistoryCount - 1);
      scheduleOverlayHistorySync();
    }
  }
  return wasActive;
}

function initWordSyncLongPress() {
  const btn = document.getElementById('btn-word-sync-chip');
  if (!btn || btn.dataset.longPressBound === '1') return;
  btn.dataset.longPressBound = '1';

  let pressTimer = null;
  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let didTrigger = false;

  const cancelPress = () => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
    btn.classList.remove('is-long-pressing');
    activePointerId = null;
  };

  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    cancelPress();
    didTrigger = false;
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    btn.classList.add('is-long-pressing');
    pressTimer = setTimeout(() => {
      pressTimer = null;
      didTrigger = true;
      _suppressWordSyncClickUntil = Date.now() + 550;
      btn.classList.remove('is-long-pressing');
      if (typeof vibrate === 'function') vibrate();
      openWordSyncModePopover();
    }, 420);
  });

  btn.addEventListener('pointermove', (e) => {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
      cancelPress();
    }
  });

  btn.addEventListener('pointerup', () => {
    if (didTrigger) {
      _suppressWordSyncClickUntil = Date.now() + 450;
    }
    cancelPress();
  });
  btn.addEventListener('pointercancel', cancelPress);
  btn.addEventListener('pointerleave', () => {
    if (!didTrigger) cancelPress();
  });
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });
}

function closeAllOverlays(fromPopState = false) {
  closePlayerMoreMenu({ fromPopState, skipHistorySync: true });
  closeLyricsQuickPopover({ fromPopState, skipHistorySync: true });
  closeWordSyncModePopover({ fromPopState, skipHistorySync: true });

  YMS_OVERLAY_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.classList.remove('active');
      if (el.classList.contains('bottom-sheet')) el.style.transform = '';
    }
  });
  document.querySelectorAll('.bottom-sheet.active, .modal-dialog.active').forEach(el => {
    el.classList.remove('active');
    if (el.classList.contains('bottom-sheet')) el.style.transform = '';
  });

  if (fromPopState) {
    overlayHistoryCount = 0;
    if (pendingOverlayHistoryTimer) {
      clearTimeout(pendingOverlayHistoryTimer);
      pendingOverlayHistoryTimer = null;
    }
  } else if (overlayHistoryCount > 0) {
    scheduleOverlayHistorySync();
  }
}

function sheetPlayNext() {
  if (selectedSheetSongIdx !== -1 && typeof playByIndex === 'function') playByIndex(selectedSheetSongIdx);
  closeAllOverlays();
}

async function sheetEnqueueNext() {
  const idx = selectedSheetSongIdx;
  closeAllOverlays();
  if (idx !== -1 && allSongs[idx] && typeof UnifiedPlaybackController !== 'undefined') {
    const added = await UnifiedPlaybackController.enqueueTracks([buildUnifiedTrackDescriptorFromLocal(allSongs[idx])], true);
    if (added) showToast(`Phát tiếp: "${allSongs[idx].title}"`);
    vibrate();
  }
}

async function sheetEnqueueLast() {
  const idx = selectedSheetSongIdx;
  closeAllOverlays();
  if (idx !== -1 && allSongs[idx] && typeof UnifiedPlaybackController !== 'undefined') {
    const added = await UnifiedPlaybackController.enqueueTracks([buildUnifiedTrackDescriptorFromLocal(allSongs[idx])], false);
    if (added) showToast(`Đã thêm "${allSongs[idx].title}"`);
    vibrate();
  }
}

function sheetRemoveFromLibrary() {
  const idx = selectedSheetSongIdx;
  closeAllOverlays();
  if (idx !== -1 && allSongs[idx]) {
    const title = allSongs[idx].title;
    if (typeof deleteLibrarySongsByKeys === 'function') deleteLibrarySongsByKeys([allSongs[idx].key]);
    showToast(`Đã xóa "${title}"`);
    vibrate();
  }
}

function sheetToggleFav() {
  if (selectedSheetSongIdx !== -1 && allSongs[selectedSheetSongIdx]) {
    const key = allSongs[selectedSheetSongIdx].fileName;
    const added = !favorites.has(key);
    added ? favorites.add(key) : favorites.delete(key);
    safeSetStorage('yms_favs', JSON.stringify(Array.from(favorites)));
    if (selectedSheetSongIdx === curIndex && typeof updateFavUI === 'function') updateFavUI(key);
    showToast(added ? 'Đã thích' : 'Đã bỏ thích');
  }
  closeAllOverlays();
  if (typeof renderLibraryView === 'function') renderLibraryView();
}

function sheetViewLyrics() {
  if (selectedSheetSongIdx !== -1 && typeof playByIndex === 'function') playByIndex(selectedSheetSongIdx);
  closeAllOverlays();
  setTab('lyrics', document.querySelectorAll('.nav-item')[1]);
}

function sheetViewInfo() {
  closeAllOverlays();
  if (selectedSheetSongIdx !== -1 && allSongs[selectedSheetSongIdx]) {
    const s = allSongs[selectedSheetSongIdx];
    const renderBody = (songItem) => {
      const sizeMb = songItem.size ? `${(songItem.size / (1024 * 1024)).toFixed(2)} MB` : 'Không rõ';
      const durStr = songItem.duration > 0 ? fmtTime(songItem.duration) : 'Không rõ';
      const infoBody = document.getElementById('file-info-body');
      if (!infoBody) return;
      infoBody.innerHTML = `
        <div><b>Tên bài hát:</b> ${escapeHtml(songItem.title)}</div>
        <div><b>Nghệ sĩ:</b> ${escapeHtml(songItem.artist)}</div>
        <div><b>Album:</b> ${escapeHtml(songItem.album)}</div>
        <div><b>Thể loại:</b> ${escapeHtml(songItem.genre || 'Chưa phân loại')}${songItem.year ? ` (${escapeHtml(songItem.year)})` : ''}</div>
        <div><b>Định dạng:</b> ${escapeHtml(songItem.format || 'AUDIO')} (${((songItem.sampleRate || 44100) / 1000).toFixed(1)} kHz${songItem.bitDepth ? ` • ${songItem.bitDepth}-bit` : (songItem.bitrate ? ` • ${songItem.bitrate} kbps` : '')})</div>
        <div><b>Thời lượng:</b> ${durStr}</div>
        <div><b>Dung lượng:</b> ${sizeMb}</div>
        <div><b>Thư mục:</b> ${escapeHtml(songItem.folderPath || songItem.folder)}</div>
        <div><b>Tệp gốc:</b> ${escapeHtml(songItem.fileName)}</div>
        <div><b>Trạng thái:</b> ${songItem.missing ? '<span style="color:#ff8a8a; font-weight:800;">Mất đường dẫn hoặc không tìm thấy tệp</span>' : '<span style="color:#6ee787; font-weight:800;">Khả dụng • Zero-Copy</span>'}</div>
        <div><b>Nguồn phát:</b> ${songItem.uri ? `Trực tiếp từ URI gốc (${escapeHtml(songItem.sourceType === 'mediastore' ? 'MediaStore' : 'SAF')}) — Không sao chép` : 'Liên kết thư mục thiết bị — Không sao chép'}</div>
        ${songItem.uri ? `<div style="font-size:11px; color:var(--outline); margin-top:4px;"><b>URI:</b> ${escapeHtml(songItem.uri)}</div>` : ''}
      `;
    };
    renderBody(s);
    pushOverlayState('modal');
    document.getElementById('sheet-backdrop')?.classList.add('active');
    const modalEl = document.getElementById('file-info-modal');
    if (modalEl) modalEl.classList.add('active');
    if (s.uri && String(s.uri).startsWith('content://') && !s._nativeMetaHydrated && typeof window.hydrateNativeTrackMetadataLazy === 'function') {
      window.hydrateNativeTrackMetadataLazy(s).then((res) => {
        if (res && res.updated && modalEl && modalEl.classList.contains('active')) {
          renderBody(res.song);
        }
      });
    }
  }
}

/* --------------------------------------------------------------------------
   MEDIA SESSION, WAKE LOCK & NATIVE WEBVIEW LIFECYCLE
   -------------------------------------------------------------------------- */
let wvMediaSessionEnabled = ((typeof safeGetStorage === 'function') ? safeGetStorage('yms_wv_mediasession', 'true') : 'true') !== 'false';
let wvHeadsetPauseEnabled = ((typeof safeGetStorage === 'function') ? safeGetStorage('yms_wv_headset_pause', 'true') : 'true') !== 'false';
let wvWakeLockEnabled = ((typeof safeGetStorage === 'function') ? safeGetStorage('yms_wv_wakelock', 'false') : 'false') === 'true';
let wvWakeLockSentinel = null;
let lastMediaSessionTrackKey = '';
let lastMediaSessionPosUpdate = 0;

function isAppPlayingNow() {
  const activeSrc = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getActiveSource === 'function')
    ? UnifiedPlaybackController.getActiveSource()
    : 'local';
  const ytPlaying = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.isYouTubePlaying());
  const nativeLocalPlaying = activeSrc !== 'youtube' &&
    !!(window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative && window.NativeAudioBridgeState.isPlaying);
  return nativeLocalPlaying || (typeof audio !== 'undefined' && audio ? !audio.paused : false) || ytPlaying;
}

function getCurrentUnifiedTrackSnapshot() {
  const isYt = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube');
  if (isYt && typeof YouTubeEngine !== 'undefined') {
    const yt = YouTubeEngine.getCurrentTrack();
    if (!yt) return null;
    const clean = typeof extractCleanSongQueryFromYouTube === 'function'
      ? extractCleanSongQueryFromYouTube(yt.title, yt.channelTitle)
      : { artist: yt.channelTitle || 'YouTube Music' };
    return {
      key: `yt:${yt.videoId}`,
      source: 'youtube',
      videoId: yt.videoId,
      title: yt.title || 'YouTube Music',
      artist: yt.channelTitle || clean.artist || 'YouTube Music',
      album: 'YouTube Music',
      coverUrl: yt.thumbnail || `https://i.ytimg.com/vi/${yt.videoId}/hqdefault.jpg`,
      duration: Number(YouTubeEngine.getDuration() || yt.duration || 0),
      position: Number(YouTubeEngine.getCurrentTime() || 0),
      isFavorite: favorites.has(`yt:${yt.videoId}`)
    };
  }
  if (typeof curIndex === 'number' && curIndex >= 0 && curIndex < allSongs.length) {
    const s = allSongs[curIndex];
    const domArt = (typeof artImg !== 'undefined' && artImg && artImg.src && !artImg.src.startsWith('blob:')) ? artImg.src : (s.coverUrl || defaultSvgCover);
    const nativeArt = (typeof getCachedNativeArtworkForSong === 'function') ? getCachedNativeArtworkForSong(s) : '';
    const nonSvgDomArt = (!String(domArt).startsWith('blob:') && !String(domArt).startsWith('data:image/svg')) ? domArt : '';
    const fallbackNativeArt = nativeArt || nonSvgDomArt || (s.uri && String(s.uri).startsWith('content://') ? String(s.uri) : '');
    const dur = (typeof getActivePlaybackDuration === 'function')
      ? Number(getActivePlaybackDuration() || 0)
      : ((typeof audio !== 'undefined' && audio && isFinite(audio.duration)) ? audio.duration : (s.duration || 0));
    const pos = (typeof getActivePlaybackCurrentTime === 'function')
      ? Number(getActivePlaybackCurrentTime() || 0)
      : ((typeof audio !== 'undefined' && audio && isFinite(audio.currentTime)) ? audio.currentTime : 0);
    return {
      key: s.key || s.fileName,
      source: 'local',
      title: s.title || 'Unknown',
      artist: s.artist || 'Nghệ sĩ chưa biết',
      album: s.album || s.folder || 'YMS Music',
      coverUrl: domArt,
      nativeCoverUrl: fallbackNativeArt,
      artworkSig: nativeArt ? `${s.coverFp || s.key}:${nativeArt.length}` : String(fallbackNativeArt || domArt),
      duration: Number(dur),
      position: Number(pos),
      isFavorite: favorites.has(s.fileName)
    };
  }
  return null;
}

let _lastWebViewBroadcastSig = '';
let _lastWebViewBroadcastPayload = '';
function broadcastPlaybackToNativeWebView(isPlaying) {
  const bridge = typeof getAndroidBridge === 'function' ? getAndroidBridge() : null;
  const hasRn = !!(window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function');
  const hasIos = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ymsBridge);
  if (!bridge && !hasRn && !hasIos) return;

  const snap = getCurrentUnifiedTrackSnapshot();
  const sig = snap
    ? `${isPlaying ? 1 : 0}|${snap.key}|${Math.floor(snap.position)}|${Math.floor(snap.duration)}|${snap.isFavorite ? 1 : 0}|${snap.artworkSig || ''}`
    : `${isPlaying ? 1 : 0}|none`;

  let payload = _lastWebViewBroadcastPayload;
  if (sig !== _lastWebViewBroadcastSig || !payload) {
    _lastWebViewBroadcastSig = sig;
    payload = JSON.stringify({
      isPlaying: !!isPlaying,
      hasTrack: !!snap,
      source: snap ? snap.source : 'none',
      title: snap ? snap.title : '',
      artist: snap ? snap.artist : '',
      album: snap ? snap.album : '',
      coverUrl: snap ? (snap.nativeCoverUrl || snap.coverUrl) : '',
      duration: snap ? snap.duration : 0,
      position: snap ? snap.position : 0,
      isFavorite: snap ? snap.isFavorite : false
    });
    _lastWebViewBroadcastPayload = payload;
  }

  if (bridge) {
    try {
      if (typeof bridge.onPlaybackStateChanged === 'function') bridge.onPlaybackStateChanged(payload);
      else if (typeof bridge.updateNotification === 'function') bridge.updateNotification(payload);
    } catch (e) {}
  }
  try {
    if (hasRn) window.ReactNativeWebView.postMessage(payload);
    else if (hasIos) window.webkit.messageHandlers.ymsBridge.postMessage(payload);
  } catch (e) {}
}

function isCapacitorAndroidMediaActive() {
  try {
    return typeof window !== 'undefined' &&
      window.YMSNative &&
      typeof window.YMSNative.isAvailable === 'function' &&
      window.YMSNative.isAvailable();
  } catch (e) {
    return false;
  }
}

function syncWebViewMediaSession(isPlaying, forceMetadata = false) {
  broadcastPlaybackToNativeWebView(isPlaying);
  if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.syncAllPlaybackSurfaces === 'function') {
    try {
      window.YMSFloatingPiP.syncAllPlaybackSurfaces(!!forceMetadata, {
        startIfNeeded: !!isPlaying,
        reason: forceMetadata ? 'playback_ui_sync' : 'playback_tick'
      });
    } catch (e) {}
  } else if (typeof window.YMSFloatingPiP !== 'undefined' && typeof window.YMSFloatingPiP.syncNativeMediaService === 'function') {
    try { window.YMSFloatingPiP.syncNativeMediaService(!!forceMetadata, !!isPlaying); } catch (e) {}
  }
  if (!('mediaSession' in navigator)) return;

  if (isCapacitorAndroidMediaActive()) {
    try {
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = null;
    } catch (e) {}
    return;
  }

  if (!wvMediaSessionEnabled) {
    try { navigator.mediaSession.playbackState = 'none'; } catch (e) {}
    return;
  }

  const snap = getCurrentUnifiedTrackSnapshot();
  if (!snap) {
    try { navigator.mediaSession.playbackState = 'none'; } catch (e) {}
    return;
  }

  try {
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
  } catch (e) {}

  if (forceMetadata || snap.key !== lastMediaSessionTrackKey) {
    lastMediaSessionTrackKey = snap.key;
    const artSrc = (snap.coverUrl && !snap.coverUrl.startsWith('data:image/svg'))
      ? snap.coverUrl
      : defaultSvgCover;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: snap.title,
        artist: snap.artist,
        album: snap.album,
        artwork: [
          { src: artSrc, sizes: '96x96', type: 'image/jpeg' },
          { src: artSrc, sizes: '256x256', type: 'image/jpeg' },
          { src: artSrc, sizes: '512x512', type: 'image/jpeg' }
        ]
      });
    } catch (e) {}
  }

  if ('setPositionState' in navigator.mediaSession && snap.duration > 0) {
    try {
      const rate = (snap.source === 'youtube' && typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getPlaybackRate === 'function')
        ? Number(YouTubeEngine.getPlaybackRate() || 1.0)
        : ((typeof audio !== 'undefined' && audio && Number.isFinite(audio.playbackRate) && audio.playbackRate > 0)
          ? Number(audio.playbackRate)
          : 1.0);
      navigator.mediaSession.setPositionState({
        duration: snap.duration,
        playbackRate: Math.min(3.0, Math.max(0.25, rate)),
        position: Math.max(0, Math.min(snap.duration, snap.position))
      });
    } catch (e) {}
  }
}

function registerMediaSessionHandlers() {
  if (!('mediaSession' in navigator)) return;
  if (isCapacitorAndroidMediaActive()) {
    try {
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = null;
      const clearActions = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto', 'seekbackward', 'seekforward', 'stop'];
      for (let i = 0; i < clearActions.length; i++) {
        try { navigator.mediaSession.setActionHandler(clearActions[i], null); } catch (err) {}
      }
    } catch (e) {}
    return;
  }
  const handlers = [
    ['play', () => { if (!isAppPlayingNow() && typeof togglePlay === 'function') togglePlay(); }],
    ['pause', () => { if (isAppPlayingNow() && typeof togglePlay === 'function') togglePlay(); }],
    ['previoustrack', () => { if (typeof playPrev === 'function') playPrev(); }],
    ['nexttrack', () => { if (typeof playNext === 'function') playNext(); }],
    ['seekto', (details) => {
      if (details && typeof details.seekTime === 'number' && typeof seekActivePlayback === 'function') {
        seekActivePlayback(details.seekTime);
        syncWebViewMediaSession(isAppPlayingNow(), false);
      }
    }],
    ['seekbackward', (details) => {
      if (typeof seekActivePlayback === 'function' && typeof getActivePlaybackCurrentTime === 'function') {
        const offset = (details && details.seekOffset) || 10;
        seekActivePlayback(Math.max(0, getActivePlaybackCurrentTime() - offset));
      }
    }],
    ['seekforward', (details) => {
      if (typeof seekActivePlayback === 'function' && typeof getActivePlaybackCurrentTime === 'function') {
        const offset = (details && details.seekOffset) || 10;
        seekActivePlayback(getActivePlaybackCurrentTime() + offset);
      }
    }],
    ['stop', () => {
      if (typeof audio !== 'undefined' && audio && !audio.paused) audio.pause();
      if (typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
      if (typeof syncPlaybackUI === 'function') syncPlaybackUI(false);
    }]
  ];
  for (const [action, fn] of handlers) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch (e) {}
  }
}

let playbackUIHooksInstalled = false;
let _mediaSessionTimer = null;
let _lastSyncedSessionDuration = -1;
function registerPlaybackUIHooks() {
  if (playbackUIHooksInstalled) return;
  playbackUIHooksInstalled = true;

  if (typeof window.syncPlaybackUI === 'function' && !window.syncPlaybackUI.__ymsWebViewHooked) {
    const _origSyncPlaybackUI = window.syncPlaybackUI;
    window.syncPlaybackUI = function(isPlaying) {
      const changed = _origSyncPlaybackUI(isPlaying);
      updateWakeLockForPlayback(isPlaying);
      if (changed !== false && !window._ymsApplyingNativeSnapshot) {
        syncWebViewMediaSession(isPlaying, true);
      }
      return changed;
    };
    window.syncPlaybackUI.__ymsWebViewHooked = true;
  }

  if (_mediaSessionTimer) clearInterval(_mediaSessionTimer);
  _mediaSessionTimer = setInterval(() => {
    if (!wvMediaSessionEnabled || !isAppPlayingNow()) return;
    const inNativeAndroid = isCapacitorAndroidMediaActive();
    const inPip = document.body.classList.contains('yms-in-pip');
    if (document.hidden && !inNativeAndroid && !inPip) return;
    const snap = getCurrentUnifiedTrackSnapshot();
    const usingNativeExo = inNativeAndroid &&
      snap &&
      snap.source === 'local' &&
      typeof window !== 'undefined' &&
      window.NativeAudioBridgeState &&
      window.NativeAudioBridgeState.usingNative;
    // Native Media3 MediaSessionManager already drives Notification, Lockscreen & Seekbar for local ExoPlayer.
    if (usingNativeExo) return;
    const durChanged = !!(snap && snap.duration > 0 && Math.abs(snap.duration - _lastSyncedSessionDuration) > 0.5);
    if (durChanged) {
      _lastSyncedSessionDuration = snap.duration;
      lastMediaSessionPosUpdate = Date.now();
      syncWebViewMediaSession(true, true);
      return;
    }
    const now = Date.now();
    const minIntervalMs = (inNativeAndroid && !document.hidden && !inPip) ? 2500 : 950;
    if (now - lastMediaSessionPosUpdate >= minIntervalMs) {
      lastMediaSessionPosUpdate = now;
      syncWebViewMediaSession(true, false);
    }
  }, 1000);
}

async function updateWakeLockForPlayback(isPlaying) {
  if (!('wakeLock' in navigator)) return;
  if (wvWakeLockEnabled && isPlaying && !document.hidden) {
    if (!wvWakeLockSentinel) {
      try {
        wvWakeLockSentinel = await navigator.wakeLock.request('screen');
        wvWakeLockSentinel.addEventListener('release', () => { wvWakeLockSentinel = null; });
      } catch (e) {}
    }
  } else if (wvWakeLockSentinel) {
    try { await wvWakeLockSentinel.release(); } catch (e) {}
    wvWakeLockSentinel = null;
  }
}

function setWebViewMediaSessionEnabled(enabled) {
  wvMediaSessionEnabled = !!enabled;
  safeSetStorage('yms_wv_mediasession', String(wvMediaSessionEnabled));
  syncWebViewMediaSession(isAppPlayingNow(), true);
  showToast(wvMediaSessionEnabled ? 'Khóa màn hình: Bật' : 'Khóa màn hình: Tắt');
  vibrate();
}

function setWebViewHeadsetPauseEnabled(enabled) {
  wvHeadsetPauseEnabled = !!enabled;
  safeSetStorage('yms_wv_headset_pause', String(wvHeadsetPauseEnabled));
  showToast(wvHeadsetPauseEnabled ? 'Rút tai nghe: Bật' : 'Rút tai nghe: Tắt');
  vibrate();
}

function setWebViewWakeLockEnabled(enabled) {
  wvWakeLockEnabled = !!enabled;
  safeSetStorage('yms_wv_wakelock', String(wvWakeLockEnabled));
  updateWakeLockForPlayback(isAppPlayingNow());
  showToast(wvWakeLockEnabled ? 'Giữ sáng: Bật' : 'Giữ sáng: Tắt');
  vibrate();
}

window.onHeadsetDisconnected = window.onAudioBecomingNoisy = function() {
  if (!wvHeadsetPauseEnabled) return;
  const nativeWasPlaying = !!(window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative && window.NativeAudioBridgeState.isPlaying);
  if (isAppPlayingNow() || nativeWasPlaying) {
    if (nativeWasPlaying && window.NativeAudioBridgeState) {
      window.NativeAudioBridgeState.isPlaying = false;
      if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
        window.YMSNativeBridge.sendMediaCommand('pause').catch(() => {});
      }
    }
    if (typeof audio !== 'undefined' && audio && !audio.paused) audio.pause();
    if (typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
    if (typeof syncPlaybackUI === 'function') syncPlaybackUI(false);
    showToast('Đã tạm dừng (rút tai nghe)');
  }
};

let webViewDevicesBound = false;
function initWebViewAudioDevicesAndUnlock() {
  if (typeof document !== 'undefined' && document.body) {
    const isAndroidWv = /; wv\)|Android.*Version\/[0-9.]+/i.test(navigator.userAgent || '') || isCapacitorAndroidMediaActive();
    document.body.classList.toggle('is-android-webview', !!isAndroidWv);
  }
  if (webViewDevicesBound) return;
  webViewDevicesBound = true;

  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    let lastAudioOutCount = null;
    const checkAudioOutputs = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outs = devices.filter(d => d.kind === 'audiooutput').length;
        if (lastAudioOutCount !== null && outs < lastAudioOutCount) {
          window.onHeadsetDisconnected();
        }
        lastAudioOutCount = outs;
      } catch (e) {}
    };
    checkAudioOutputs();
    navigator.mediaDevices.addEventListener('devicechange', checkAudioOutputs);
  }

  if (window.YMSNativeBridge) {
    if (typeof window.YMSNativeBridge.onAudioBecomingNoisy === 'function') {
      window.YMSNativeBridge.onAudioBecomingNoisy(() => {
        if (typeof window.onAudioBecomingNoisy === 'function') window.onAudioBecomingNoisy();
      });
    }
    if (typeof window.YMSNativeBridge.onNetworkChange === 'function' && typeof updateNetworkBadge === 'function') {
      window.YMSNativeBridge.onNetworkChange((status) => {
        if (status && typeof status.connected === 'boolean') {
          updateNetworkBadge(status.connected);
          if (typeof updateYouTubeOfflineBanner === 'function') updateYouTubeOfflineBanner();
        }
      });
    }
    if (typeof window.YMSNativeBridge.getNetworkStatus === 'function' && typeof updateNetworkBadge === 'function') {
      window.YMSNativeBridge.getNetworkStatus().then((status) => {
        if (status && typeof status.connected === 'boolean') {
          updateNetworkBadge(status.connected);
        }
      }).catch(() => {});
    }
  }

  document.addEventListener('pointerdown', function unlockWebViewAudio() {
    if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  }, { passive: true });

  window.addEventListener('popstate', () => {
    if (pendingProgrammaticPopCount > 0) {
      pendingProgrammaticPopCount--;
      return;
    }
    if (overlayHistoryCount > 0) overlayHistoryCount--;
    window.handleAndroidBack(true);
  });

  if (!window.YMSResumeCoordinator) {
    document.addEventListener('visibilitychange', () => {
      const isHidden = !!document.hidden;
      if (document.body) document.body.classList.toggle('app-hidden', isHidden);
      if (isHidden) {
        if (typeof savePlaybackStateNow === 'function') savePlaybackStateNow();
      } else {
        if (document.body && document.body.classList.contains('on-player-tab')) {
          checkTitleMarquee();
        }
        if (typeof refreshPeekLyricMarquee === 'function') refreshPeekLyricMarquee();
      }
    });
    if (typeof savePlaybackStateNow === 'function') {
      window.addEventListener('pagehide', savePlaybackStateNow);
      window.addEventListener('beforeunload', savePlaybackStateNow);
    }
  }

  if (!window.__ymsTitleMarqueeResizeBound) {
    window.__ymsTitleMarqueeResizeBound = true;
    window.addEventListener('resize', () => {
      if (document.body && document.body.classList.contains('on-player-tab') && !document.hidden) {
        checkTitleMarquee();
      }
    }, { passive: true });
    if (window.YMSDiag) window.YMSDiag.registerListener('ui:resize');
  }
}

window.onNativeMediaCommand = function(cmd) {
  if (cmd && typeof cmd === 'object') {
    const act = String(cmd.action || cmd.command || '').trim().toLowerCase();
    if ((act === 'seek' || act === 'seekto') && Number.isFinite(Number(cmd.position))) {
      if (typeof seekActivePlayback === 'function') seekActivePlayback(Number(cmd.position));
      return;
    }
    cmd = act;
  }
  const c = String(cmd || '').trim().toLowerCase();
  if (!c) return;
  if (c === 'play') { if (!isAppPlayingNow() && typeof togglePlay === 'function') togglePlay(); }
  else if (c === 'pause') { if (isAppPlayingNow() && typeof togglePlay === 'function') togglePlay(); }
  else if (c === 'toggle' || c === 'playpause') { if (typeof togglePlay === 'function') togglePlay(); }
  else if (c === 'next') { if (typeof playNext === 'function') playNext(); }
  else if (c === 'prev' || c === 'previous') { if (typeof playPrev === 'function') playPrev(); }
  else if (c === 'shuffle') { if (typeof toggleShuffle === 'function') toggleShuffle(); }
  else if (c === 'repeat') { if (typeof toggleRepeat === 'function') toggleRepeat(); }
  else if (c === 'fav' || c === 'favorite') { if (typeof toggleFavorite === 'function') toggleFavorite(); }
  else if (c === 'stop') {
    if (window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative) {
      window.NativeAudioBridgeState.isPlaying = false;
      if (window.YMSNativeBridge && typeof window.YMSNativeBridge.sendMediaCommand === 'function') {
        window.YMSNativeBridge.sendMediaCommand('stop').catch(() => {});
      }
    }
    if (typeof audio !== 'undefined' && audio && !audio.paused) audio.pause();
    if (typeof YouTubeEngine !== 'undefined') YouTubeEngine.pause();
    if (typeof syncPlaybackUI === 'function') syncPlaybackUI(false);
  } else if (c.startsWith('seek:')) {
    const sec = parseFloat(c.slice(5));
    if (isFinite(sec) && typeof seekActivePlayback === 'function') seekActivePlayback(sec);
  }
};

window.onWebViewPause = function() {
  if (window.YMSResumeCoordinator && typeof window.YMSResumeCoordinator.handlePause === 'function') {
    window.YMSResumeCoordinator.handlePause('webview_pause');
    return;
  }
  if (document.body) document.body.classList.add('app-hidden');
  if (typeof stopVisualizerLoop === 'function') stopVisualizerLoop(true);
  if (typeof stopPlaybackSyncLoop === 'function') stopPlaybackSyncLoop();
  if (typeof YMSVinylRotation !== 'undefined' && typeof YMSVinylRotation.sync === 'function') YMSVinylRotation.sync();
};

window.onWebViewResume = function() {
  if (window.YMSResumeCoordinator && typeof window.YMSResumeCoordinator.handleResume === 'function') {
    window.YMSResumeCoordinator.handleResume('webview_resume');
    return;
  }
  if (document.body) document.body.classList.remove('app-hidden');
  updateNetworkBadge();
  if (typeof updateYouTubeOfflineBanner === 'function') updateYouTubeOfflineBanner();
  if (typeof window.reconcileWithNativePlaybackState === 'function') {
    window.reconcileWithNativePlaybackState('webview_resume');
  }
  if (typeof shouldRunVisualizer === 'function' && shouldRunVisualizer() && typeof startVisualizerLoop === 'function') {
    startVisualizerLoop();
  }
  if (typeof YMSVinylRotation !== 'undefined' && typeof YMSVinylRotation.sync === 'function') YMSVinylRotation.sync();
  if (typeof refreshPeekLyricMarquee === 'function') refreshPeekLyricMarquee();
  if (document.body && document.body.classList.contains('on-player-tab')) checkTitleMarquee();
  if (typeof ensurePlaybackSyncLoop === 'function') ensurePlaybackSyncLoop();
  if (wvWakeLockEnabled && isAppPlayingNow()) {
    updateWakeLockForPlayback(true);
  }
  if (typeof window.YouTubeOAuthModule !== 'undefined' && typeof window.YouTubeOAuthModule.onAppResume === 'function') {
    window.YouTubeOAuthModule.onAppResume();
  }
};

window.onWebViewLowMemory = function() {
  if (typeof activeCoverUrls !== 'undefined' && activeCoverUrls) {
    for (const url of Array.from(activeCoverUrls)) {
      if (typeof isActivePlayerCoverUrl === 'function' && !isActivePlayerCoverUrl(url)) {
        try { URL.revokeObjectURL(url); } catch (e) {}
        activeCoverUrls.delete(url);
      }
    }
  }
  if (document.hidden && typeof isAppPlayingNow === 'function' && !isAppPlayingNow() &&
      typeof activeHqCoverBlobUrl !== 'undefined' && activeHqCoverBlobUrl && String(activeHqCoverBlobUrl).startsWith('blob:')) {
    try { URL.revokeObjectURL(activeHqCoverBlobUrl); } catch (e) {}
    activeHqCoverBlobUrl = null;
    window.activeHqCoverBlobUrl = null;
  }
  if (typeof coverThumbCache !== 'undefined' && coverThumbCache) coverThumbCache.clear();
  if (typeof pendingCoverQueue !== 'undefined' && pendingCoverQueue) pendingCoverQueue.clear();
  _allSongsLookupCache = new Map();
  _allSongsLookupLen = -1;
  _allSongsLookupFirstKey = '';
  _allSongsLookupLastKey = '';
  if (Array.isArray(allSongs)) {
    for (let i = 0; i < allSongs.length; i++) {
      const s = allSongs[i];
      if (s && s.coverUrl && s.coverUrl.startsWith('blob:') && !(typeof activeCoverUrls !== 'undefined' && activeCoverUrls.has(s.coverUrl))) {
        s.coverUrl = defaultSvgCover;
      }
    }
  }
};

window.handleAndroidBack = function(fromPopState = false) {
  const activeSheets = Array.from(document.querySelectorAll('.bottom-sheet.active'));
  const activeDialogs = Array.from(document.querySelectorAll('.modal-dialog.active'));

  // 1 & 2. Overlays: Bottom Sheet & Dialog / Popup
  // If a Dialog is layered over a Bottom Sheet (e.g. Sign-Out confirm over YT Account Sheet), close only the Dialog first
  if (activeDialogs.length > 0 && activeSheets.length > 0) {
    activeDialogs.forEach(d => {
      d.classList.remove('active');
    });
    return true;
  }
  if (activeSheets.length > 0) {
    closeAllOverlays(fromPopState === true);
    return true;
  }
  if (activeDialogs.length > 0) {
    closeAllOverlays(fromPopState === true);
    return true;
  }
  const activeMorePopover = document.getElementById('player-more-popover');
  if (activeMorePopover && activeMorePopover.classList.contains('active')) {
    closePlayerMoreMenu({ fromPopState: fromPopState === true });
    return true;
  }
  const activeLyricsPopover = document.getElementById('lyrics-quick-popover');
  if (activeLyricsPopover && activeLyricsPopover.classList.contains('active')) {
    closeLyricsQuickPopover({ fromPopState: fromPopState === true });
    return true;
  }
  const activeWordSyncPopover = document.getElementById('word-sync-mode-popover');
  if (activeWordSyncPopover && activeWordSyncPopover.classList.contains('active')) {
    closeWordSyncModePopover({ fromPopState: fromPopState === true });
    return true;
  }

  // 3 & 4. Search Overlay / Tab Sub-views & 5. Multi-select
  const settingsTab = document.getElementById('tab-settings');
  if (settingsTab && settingsTab.classList.contains('active') && typeof YMSSettings !== 'undefined') {
    if (YMSSettings.handleBack()) return true;
  }

  const ytTab = document.getElementById('tab-youtube');
  if (ytTab && ytTab.classList.contains('active') && typeof window.YouTubeLibraryModule !== 'undefined') {
    if (window.YouTubeLibraryModule.handleBack()) return true;
  }

  const libTab = document.getElementById('tab-folders');
  if (libTab && libTab.classList.contains('active')) {
    const searchWrap = document.getElementById('lib-search-wrap');
    // Step 5 (Multi-select inside active view) is checked before leaving detail/search view so user doesn't lose selection context unexpectedly,
    // while Search Overlay closes before leaving category/tab
    if (typeof currentLibCategory !== 'undefined' && currentLibCategory === 'playlists') {
      if (typeof isPlaylistMultiSelectMode !== 'undefined' && isPlaylistMultiSelectMode && typeof exitPlaylistMultiSelectMode === 'function') {
        exitPlaylistMultiSelectMode(false);
        return true;
      }
      if (typeof isPlaylistHubMultiSelectMode !== 'undefined' && isPlaylistHubMultiSelectMode && typeof exitPlaylistHubMultiSelectMode === 'function') {
        exitPlaylistHubMultiSelectMode(false);
        return true;
      }
      if (searchWrap && searchWrap.classList.contains('open') && typeof clearLibrarySearch === 'function') {
        clearLibrarySearch(true);
        return true;
      }
      if (typeof activePlaylistDetailId !== 'undefined' && activePlaylistDetailId && typeof closePlaylistDetailView === 'function') {
        closePlaylistDetailView();
        return true;
      }
    } else {
      if (typeof isLocalMultiSelectMode !== 'undefined' && isLocalMultiSelectMode && typeof exitLocalMultiSelectMode === 'function') {
        exitLocalMultiSelectMode(false);
        return true;
      }
      if (searchWrap && searchWrap.classList.contains('open') && typeof clearLibrarySearch === 'function') {
        clearLibrarySearch(true);
        return true;
      }
      if (typeof activeLibGroupDetail !== 'undefined' && activeLibGroupDetail && typeof closeLocalCategoryDetail === 'function') {
        closeLocalCategoryDetail();
        return true;
      }
    }
  }

  // 6. Quay lại tab trước (falling back to 'player' root)
  const activeTab = document.querySelector('.tab-content.active');
  const activeTabName = activeTab ? activeTab.id.replace('tab-', '') : 'player';
  if (activeTabName !== 'player') {
    let prevTab = 'player';
    while (tabHistory.length > 0) {
      const candidate = tabHistory.pop();
      if (candidate && candidate !== activeTabName && document.getElementById('tab-' + candidate)) {
        prevTab = candidate;
        break;
      }
    }
    setTab(prevTab, null, { isBackNav: true });
    return true;
  }

  // 7. Thoát ứng dụng
  return false;
};

window.onBackPressed = window.androidGoBack = function() {
  return window.handleAndroidBack();
};

/* --------------------------------------------------------------------------
   UP NEXT / CURRENT QUEUE DRAWER (O(1) Indexed Lookup)
   -------------------------------------------------------------------------- */
let _allSongsLookupCache = new Map();
let _allSongsLookupLen = -1;
let _allSongsLookupFirstKey = '';
let _allSongsLookupLastKey = '';

function getLocalSongsLookupMap() {
  const list = Array.isArray(allSongs) ? allSongs : [];
  const len = list.length;
  const firstK = len > 0 && list[0] ? (list[0].key || list[0].fileName || '') : '';
  const lastK = len > 0 && list[len - 1] ? (list[len - 1].key || list[len - 1].fileName || '') : '';
  if (len !== _allSongsLookupLen || firstK !== _allSongsLookupFirstKey || lastK !== _allSongsLookupLastKey || window._ymsSongLookupDirty) {
    const map = new Map();
    for (let i = 0; i < len; i++) {
      const s = list[i];
      if (!s) continue;
      if (s.key) map.set(s.key, s);
      if (s.fileName && !map.has(s.fileName)) map.set(s.fileName, s);
    }
    _allSongsLookupCache = map;
    _allSongsLookupLen = len;
    _allSongsLookupFirstKey = firstK;
    _allSongsLookupLastKey = lastK;
    window._ymsSongLookupDirty = false;
  }
  return _allSongsLookupCache;
}
window.getLocalSongsLookupMap = getLocalSongsLookupMap;

function getResolvedActiveQueueList() {
  const qState = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getQueueState)
    ? UnifiedPlaybackController.getQueueState()
    : { source: 'local', items: [], index: -1, playlistId: null, playlistTitle: '' };

  if (qState.items && qState.items.length > 0) {
    const isYtPl = !!(qState.playlistId && String(qState.playlistId).startsWith('ytpl:'));
    const songLookup = getLocalSongsLookupMap();
    const qLen = qState.items.length;
    const mapped = new Array(qLen);
    for (let i = 0; i < qLen; i++) {
      const it = qState.items[i];
      if (it.source === 'youtube' || (!it.source && it.videoId)) {
        const vid = typeof extractYouTubeVideoId === 'function' ? extractYouTubeVideoId(it.videoId || '') : (it.videoId || '');
        mapped[i] = {
          source: 'youtube',
          videoId: vid || it.videoId || '',
          title: it.title || 'YouTube Track',
          artist: it.channelTitle || it.artist || 'YouTube Music',
          coverUrl: it.thumbnail || (vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : defaultSvgCover),
          duration: it.duration || 0,
          unplayable: !!(it.unavailable || it.embeddable === false || !vid),
          raw: it
        };
      } else {
        const localMatch = (it.key ? songLookup.get(it.key) : null) || (it.fileName ? songLookup.get(it.fileName) : null);
        mapped[i] = {
          source: 'local',
          key: it.key || it.fileName,
          songRef: localMatch || null,
          title: (localMatch && localMatch.title) || it.title || 'Local Track',
          artist: (localMatch && localMatch.artist) || it.artist || 'Nghệ sĩ chưa biết',
          coverUrl: (localMatch && localMatch.coverUrl) || defaultSvgCover,
          duration: (localMatch && localMatch.duration) || it.duration || 0,
          unplayable: !!(localMatch && localMatch.missing),
          raw: it
        };
      }
    }
    return {
      mode: isYtPl ? 'yt_playlist' : (qState.playlistId ? 'playlist' : qState.source),
      playlistId: qState.playlistId,
      playlistTitle: qState.playlistTitle || '',
      activeIdx: qState.index,
      items: mapped
    };
  }

  const len = allSongs.length;
  return {
    mode: 'local_library',
    playlistId: null,
    playlistTitle: '',
    activeIdx: curIndex,
    totalCount: len,
    isDirectLocal: true,
    items: null
  };
}

function openQueueDrawer() {
  closeAllOverlays();
  renderQueueDrawer(false, false);
  pushOverlayState('sheet');
  document.getElementById('sheet-backdrop')?.classList.add('active');
  document.getElementById('queue-sheet')?.classList.add('active');
  const listEl = document.getElementById('queue-list-container');
  if (listEl) {
    requestAnimationFrame(() => {
      const activeRow = listEl.querySelector('.queue-item-row.active');
      if (activeRow) activeRow.scrollIntoView({ block: 'center', behavior: 'auto' });
    });
  }
}

let _lastRenderedQueueState = null;
let _lastQueueShowAll = false;
let _queueSuppressClickUntil = 0;

function bindQueueDrawerGestures(listEl) {
  if (!listEl || listEl.dataset.queueGesturesBound === '1') return;
  listEl.dataset.queueGesturesBound = '1';

  // Drag handle reorder
  let dragState = null;
  listEl.addEventListener('touchstart', (e) => {
    const handle = e.target && e.target.closest ? e.target.closest('[data-queue-drag-handle]') : null;
    if (!handle || !e.touches || e.touches.length !== 1) return;
    const wrap = handle.closest('.queue-item-swipe-wrap[data-q-idx]');
    if (!wrap) return;
    e.stopPropagation();
    const fromIdx = Number(wrap.dataset.qIdx);
    const wraps = Array.from(listEl.querySelectorAll('.queue-item-swipe-wrap[data-q-idx]'));
    const rects = wraps.map(el => ({
      el,
      idx: Number(el.dataset.qIdx),
      midY: el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2
    }));
    dragState = {
      wrap,
      fromIdx,
      targetIdx: fromIdx,
      startY: e.touches[0].clientY,
      startScroll: listEl.scrollTop,
      wraps,
      rects
    };
    wrap.classList.add('is-dragging');
    listEl.classList.add('is-reordering');
    vibrate();
  }, { passive: true });

  listEl.addEventListener('touchmove', (e) => {
    if (!dragState || !e.touches || e.touches.length !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    const touchY = e.touches[0].clientY;
    const listRect = listEl.getBoundingClientRect();
    if (touchY < listRect.top + 44 && listEl.scrollTop > 0) {
      listEl.scrollTop = Math.max(0, listEl.scrollTop - 8);
    } else if (touchY > listRect.bottom - 44) {
      listEl.scrollTop += 8;
    }
    const dy = (touchY - dragState.startY) + (listEl.scrollTop - dragState.startScroll);
    dragState.wrap.style.transform = `translate3d(0, ${dy}px, 0) scale(1.015)`;

    let closest = dragState.fromIdx;
    let bestDist = Infinity;
    for (let i = 0; i < dragState.wraps.length; i++) {
      const w = dragState.wraps[i];
      w.classList.remove('drop-target-above', 'drop-target-below');
      if (w === dragState.wrap) continue;
      const r = w.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const d = Math.abs(touchY - mid);
      if (d < bestDist) {
        bestDist = d;
        closest = Number(w.dataset.qIdx);
      }
    }
    dragState.targetIdx = closest;
    if (closest !== dragState.fromIdx) {
      const targetWrap = listEl.querySelector(`.queue-item-swipe-wrap[data-q-idx="${closest}"]`);
      if (targetWrap) {
        targetWrap.classList.add(closest > dragState.fromIdx ? 'drop-target-below' : 'drop-target-above');
      }
    }
  }, { passive: false });

  const finishDrag = () => {
    if (!dragState) return;
    const { wrap, fromIdx, targetIdx, wraps } = dragState;
    dragState = null;
    wrap.classList.remove('is-dragging');
    wrap.style.transform = '';
    listEl.classList.remove('is-reordering');
    wraps.forEach(w => w.classList.remove('drop-target-above', 'drop-target-below'));
    _queueSuppressClickUntil = Date.now() + 260;
    if (fromIdx !== targetIdx && typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.reorderQueueItem === 'function') {
      if (UnifiedPlaybackController.reorderQueueItem(fromIdx, targetIdx)) {
        vibrate();
        renderQueueDrawer(_lastQueueShowAll, true);
      }
    }
  };
  listEl.addEventListener('touchend', finishDrag, { passive: true });
  listEl.addEventListener('touchcancel', finishDrag, { passive: true });

  // Horizontal swipe-left delete
  let swipeState = null;
  listEl.addEventListener('touchstart', (e) => {
    if (dragState || !e.touches || e.touches.length !== 1) { swipeState = null; return; }
    if (e.target && e.target.closest && e.target.closest('[data-queue-drag-handle]')) { swipeState = null; return; }
    const row = e.target && e.target.closest ? e.target.closest('.queue-item-row[data-q-idx]') : null;
    if (!row) { swipeState = null; return; }
    const wrap = row.closest('.queue-item-swipe-wrap[data-q-idx]');
    if (!wrap) { swipeState = null; return; }
    swipeState = {
      row,
      wrap,
      idx: Number(row.dataset.qIdx),
      isCurrent: row.classList.contains('active'),
      startX: e.touches[0].clientX,
      startY: e.touches[0].clientY,
      dx: 0,
      locked: ''
    };
  }, { passive: true });

  listEl.addEventListener('touchmove', (e) => {
    if (!swipeState || !e.touches || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - swipeState.startX;
    const dy = e.touches[0].clientY - swipeState.startY;
    if (!swipeState.locked) {
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
        swipeState.locked = (dx < -8 && Math.abs(dx) > Math.abs(dy) * 1.15) ? 'h' : 'v';
        if (swipeState.locked === 'h') {
          swipeState.wrap.classList.add('is-swiping');
          swipeState.row.classList.add('is-swiping');
        }
      }
    }
    if (swipeState.locked !== 'h') return;
    e.preventDefault();
    e.stopPropagation();
    const clamped = Math.max(-116, Math.min(0, dx));
    swipeState.dx = clamped;
    swipeState.row.style.transform = `translate3d(${clamped}px, 0, 0)`;
    swipeState.wrap.classList.toggle('swipe-armed', clamped <= -76 && !swipeState.isCurrent);
  }, { passive: false });

  const finishSwipe = () => {
    if (!swipeState) return;
    const { row, wrap, idx, dx, locked, isCurrent } = swipeState;
    swipeState = null;
    wrap.classList.remove('is-swiping', 'swipe-armed');
    row.classList.remove('is-swiping');
    if (locked === 'h') {
      _queueSuppressClickUntil = Date.now() + 260;
      if (dx <= -76) {
        if (isCurrent) {
          row.style.transform = '';
          if (typeof showToast === 'function') showToast('Đang phát, không xóa được');
          return;
        }
        if (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.removeQueueItem === 'function') {
          if (UnifiedPlaybackController.removeQueueItem(idx)) {
            vibrate();
            if (typeof showToast === 'function') showToast('Đã xóa khỏi hàng chờ');
            renderQueueDrawer(_lastQueueShowAll, true);
            return;
          }
        }
      }
      row.style.transform = '';
    }
  };
  listEl.addEventListener('touchend', finishSwipe, { passive: true });
  listEl.addEventListener('touchcancel', finishSwipe, { passive: true });
}

function renderQueueDrawer(showAll = false, preserveScroll = false) {
  const listEl = document.getElementById('queue-list-container');
  const subEl = document.getElementById('queue-sheet-sub');
  const clearBtn = document.getElementById('btn-queue-clear-upcoming');
  if (!listEl) return;

  const savedScrollTop = preserveScroll ? listEl.scrollTop : 0;
  _lastQueueShowAll = !!showAll;

  const q = getResolvedActiveQueueList();
  const totalItems = q.isDirectLocal ? q.totalCount : (q.items ? q.items.length : 0);

  const QUEUE_WINDOW_MAX = 140;
  const useWindow = !showAll && totalItems > QUEUE_WINDOW_MAX;
  const startOffset = useWindow ? Math.max(0, Math.min(totalItems - QUEUE_WINDOW_MAX, (q.activeIdx >= 0 ? q.activeIdx - 32 : 0))) : 0;
  const endOffset = useWindow ? Math.min(totalItems, startOffset + QUEUE_WINDOW_MAX) : totalItems;

  if (q.isDirectLocal) {
    q.items = allSongs;
  }
  _lastRenderedQueueState = q;

  if (clearBtn) {
    const upcomingCount = Math.max(0, totalItems - (q.activeIdx >= 0 ? q.activeIdx + 1 : 0));
    clearBtn.disabled = upcomingCount <= 0;
  }

  const modeLabel = q.mode === 'yt_playlist'
    ? (q.playlistTitle ? `Playlist YouTube: ${q.playlistTitle}` : 'Playlist YouTube')
    : (q.mode === 'playlist'
      ? (q.playlistTitle ? `Playlist: ${q.playlistTitle}` : 'Playlist YMS')
      : (q.mode === 'youtube' ? 'Hàng đợi YouTube Music' : (q.playlistTitle || 'Thư viện nhạc trên máy')));
  if (subEl) subEl.innerText = `${modeLabel} • ${totalItems} bài hát`;

  if (!totalItems) {
    listEl.innerHTML = '<div style="text-align:center; padding:24px; color:var(--outline); font-size:13px;">Chưa có bài hát nào trong hàng đợi.</div>';
    return;
  }

  if (listEl.dataset.queueDelegated !== '1') {
    listEl.dataset.queueDelegated = '1';
    listEl.addEventListener('click', async (ev) => {
      if (Date.now() < _queueSuppressClickUntil) return;
      if (ev.target && ev.target.closest && ev.target.closest('[data-queue-drag-handle]')) return;
      if (ev.target && ev.target.closest && ev.target.closest('[data-queue-show-all]')) {
        renderQueueDrawer(true, true);
        return;
      }
      const row = ev.target && ev.target.closest ? ev.target.closest('.queue-item-row[data-q-idx]') : null;
      if (!row || !_lastRenderedQueueState) return;
      const idx = Number(row.dataset.qIdx);
      const qStateNow = _lastRenderedQueueState;
      const item = qStateNow.items[idx];
      if (!item) return;
      vibrate();
      closeAllOverlays();
      if (qStateNow.mode === 'local_library') {
        if (typeof playByIndex === 'function') playByIndex(item.id ?? idx);
      } else if (typeof UnifiedPlaybackController !== 'undefined') {
        const rawList = qStateNow.items.map(x => x.raw);
        await UnifiedPlaybackController.playUnifiedItem(item.raw, rawList, idx, qStateNow.playlistId, qStateNow.playlistTitle);
      }
    });
  }
  bindQueueDrawerGestures(listEl);

  const songLookup = q.isDirectLocal ? null : getLocalSongsLookupMap();
  const safeDefaultCover = escapeHtml(defaultSvgCover);
  const htmlParts = [];
  const bindList = [];

  for (let idx = startOffset; idx < endOffset; idx++) {
    const rawOrItem = q.items[idx];
    const isDirect = q.isDirectLocal;
    const isCurrent = (idx === q.activeIdx);
    const title = rawOrItem.title || 'Local Track';
    const artist = rawOrItem.artist || 'Nghệ sĩ chưa biết';
    const dur = rawOrItem.duration || 0;
    const unplayable = isDirect ? !!rawOrItem.missing : !!rawOrItem.unplayable;
    const source = isDirect ? 'local' : rawOrItem.source;
    const coverUrl = rawOrItem.coverUrl || defaultSvgCover;
    const badge = source === 'youtube'
      ? '<span class="source-badge yt">YT</span>'
      : '<span class="source-badge local">LOCAL</span>';
    const durText = dur > 0 ? ` • ${fmtTime(dur)}` : '';

    htmlParts.push(
      `<div class="queue-item-swipe-wrap" data-q-idx="${idx}">` +
        `<div class="queue-swipe-bg" aria-hidden="true">${isCurrent ? 'Đang phát' : 'Xóa'}</div>` +
        `<div class="queue-item-row ${isCurrent ? 'active' : ''}${unplayable ? ' is-unplayable' : ''}" data-q-idx="${idx}"${unplayable ? ' style="opacity:0.55"' : ''}>` +
          `<div class="queue-item-main">` +
            `<span class="queue-item-num" style="color:${isCurrent ? 'var(--primary)' : 'var(--outline)'};">${isCurrent ? ymsIcon('play', 11) : (idx + 1)}</span>` +
            `<img class="queue-item-thumb" src="${escapeHtml(coverUrl)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${safeDefaultCover}'" alt="">` +
            `<div class="queue-item-text">` +
              `<div class="queue-item-title" style="color:${isCurrent ? 'var(--primary)' : 'var(--on-surface)'};">${escapeHtml(title)}</div>` +
              `<div class="queue-item-sub">` +
                `${badge}` +
                `<span class="queue-item-artist">${escapeHtml(artist)}${durText}</span>` +
              `</div>` +
            `</div>` +
          `</div>` +
          `<div class="queue-drag-handle" data-queue-drag-handle="1" aria-label="Giữ để sắp xếp" title="Giữ để sắp xếp">` +
            `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="5" y1="8" x2="19" y2="8"/><line x1="5" y1="12" x2="19" y2="12"/><line x1="5" y1="16" x2="19" y2="16"/></svg>` +
          `</div>` +
        `</div>` +
      `</div>`
    );

    if (source === 'local') {
      const localMatch = isDirect ? rawOrItem : (rawOrItem.songRef || (songLookup ? songLookup.get(rawOrItem.key) : null));
      if (localMatch && (localMatch.coverFp || localMatch.uri)) {
        bindList.push({ pos: idx - startOffset, song: localMatch });
      }
    }
  }

  if (useWindow && endOffset < totalItems) {
    htmlParts.push(`<button type="button" class="btn-tool" data-queue-show-all="1" style="width:100%; padding:10px; margin-top:8px;">Hiển thị toàn bộ hàng đợi (${totalItems} bài)</button>`);
  }

  listEl.innerHTML = htmlParts.join('');

  if (bindList.length && typeof bindSongCoverImg === 'function') {
    const children = listEl.children;
    for (let k = 0; k < bindList.length; k++) {
      const b = bindList[k];
      const wrap = children[b.pos];
      const rowImg = wrap ? wrap.querySelector('.queue-item-thumb') : null;
      if (rowImg) bindSongCoverImg(rowImg, b.song);
    }
  }

  if (preserveScroll) {
    listEl.scrollTop = savedScrollTop;
  } else {
    setTimeout(() => {
      const activeRow = listEl.querySelector('.queue-item-row.active');
      if (activeRow) activeRow.scrollIntoView({ block: 'center', behavior: 'auto' });
    }, 40);
  }
}

window.YMSWebView = {
  handleBack: () => window.handleAndroidBack(),
  mediaCommand: (cmd) => window.onNativeMediaCommand(cmd),
  headsetDisconnected: () => window.onHeadsetDisconnected(),
  onPause: () => window.onWebViewPause(),
  onResume: () => window.onWebViewResume(),
  onLowMemory: () => window.onWebViewLowMemory(),
  syncSaf: () => (typeof syncNativeLibrary === 'function' ? syncNativeLibrary(false) : undefined),
  scanMediaStore: () => (typeof scanNativeMediaStore === 'function' ? scanNativeMediaStore(false) : undefined),
  getPlaybackState: () => getCurrentUnifiedTrackSnapshot()
};

/* --------------------------------------------------------------------------
   STATIC TEMPLATE HYDRATION & CENTRALIZED EVENT DELEGATION
   -------------------------------------------------------------------------- */
function mountStaticTemplates() {
  const artZone = document.getElementById('art-touch-zone');
  const tonearmTpl = document.getElementById('tpl-tonearm-svg');
  if (artZone && tonearmTpl && tonearmTpl.content && !artZone.querySelector('.vinyl-arm')) {
    const frag = document.importNode(tonearmTpl.content, true);
    const armBase = artZone.querySelector('.vinyl-arm-base');
    if (armBase && armBase.parentNode === artZone) {
      armBase.insertAdjacentElement('afterend', frag.firstElementChild);
    } else {
      artZone.appendChild(frag);
    }
  }
}

const YMS_DELEGATED_ACTIONS = {
  // Player & YouTube Dock
  confirmYouTubeInteractiveFrame: () => { if (typeof confirmYouTubeInteractiveFrame === 'function') confirmYouTubeInteractiveFrame(); },
  togglePlayerMoreMenu: () => { togglePlayerMoreMenu(); },
  closePlayerMoreMenu: () => { closePlayerMoreMenu(); },
  playerMoreAddToPlaylist: () => {
    closePlayerMoreMenu();
    if (typeof openAddCurrentToPlaylist === 'function') openAddCurrentToPlaylist();
  },
  playerMoreOpenQueue: () => {
    closePlayerMoreMenu();
    if (typeof openQueueDrawer === 'function') openQueueDrawer();
  },
  playerMoreOpenEq: () => {
    closePlayerMoreMenu();
    if (typeof openEqSettings === 'function') openEqSettings();
  },
  addCurrentToPlaylist: () => { if (typeof openAddCurrentToPlaylist === 'function') openAddCurrentToPlaylist(); },
  openQueueDrawer: () => { if (typeof openQueueDrawer === 'function') openQueueDrawer(); },
  toggleFavorite: () => { if (typeof toggleFavorite === 'function') toggleFavorite(); },
  playPrev: (el) => {
    if (typeof triggerSkipNudge === 'function') triggerSkipNudge('prev', el);
    if (typeof playPrev === 'function') playPrev();
  },
  togglePlay: () => { if (typeof togglePlay === 'function') togglePlay(); },
  playNext: (el) => {
    if (typeof triggerSkipNudge === 'function') triggerSkipNudge('next', el);
    if (typeof playNext === 'function') playNext();
  },
  openEqSettings: () => { if (typeof openEqSettings === 'function') openEqSettings(); },
  toggleRepeat: () => { if (typeof toggleRepeat === 'function') toggleRepeat(); },
  toggleShuffle: () => { if (typeof toggleShuffle === 'function') toggleShuffle(); },
  expandToFullPlayer: (_el, _p, event) => { if (typeof expandToFullPlayer === 'function') expandToFullPlayer(event); },
  setTab: (el, param) => {
    const navTarget = el && el.classList && el.classList.contains('nav-item') ? el : null;
    if (typeof setTab === 'function') setTab(param, navTarget);
  },

  // Lyrics
  toggleLyricsQuickPopover: () => { toggleLyricsQuickPopover(); },
  closeLyricsQuickPopover: () => { closeLyricsQuickPopover(); },
  closeWordSyncModePopover: () => { closeWordSyncModePopover(); },
  selectWordSyncGranularity: (_el, param) => {
    if (typeof setWordSyncGranularity === 'function') setWordSyncGranularity(param);
    closeWordSyncModePopover();
  },
  toggleLyricAnimButton: () => {
    const cur = (typeof isLyricAnimEnabled !== 'undefined') ? !!isLyricAnimEnabled : false;
    if (typeof toggleLyricAnim === 'function') toggleLyricAnim(!cur);
  },
  toggleWordSyncButton: () => {
    if (Date.now() < _suppressWordSyncClickUntil) return;
    const cur = (typeof window.isWordSyncEnabled === 'boolean') ? window.isWordSyncEnabled : true;
    if (typeof toggleWordByWordSync === 'function') toggleWordByWordSync(!cur);
  },
  adjustOffset: (_el, param) => { if (typeof adjustOffset === 'function') adjustOffset(parseFloat(param)); },
  resetOffset: () => { if (typeof resetOffset === 'function') resetOffset(); },
  toggleTranslation: () => { if (typeof toggleTranslation === 'function') toggleTranslation(); },
  changeFontSize: (_el, param) => { if (typeof changeFontSize === 'function') changeFontSize(parseInt(param, 10)); },
  resumeAutoScroll: () => { if (typeof resumeAutoScroll === 'function') resumeAutoScroll(false); },

  // Library
  toggleLibrarySearchBar: () => { if (typeof toggleLibrarySearchBar === 'function') toggleLibrarySearchBar(); },
  openLibrarySourceSheet: () => { if (typeof openLibrarySourceSheet === 'function') openLibrarySourceSheet(); },
  reconnectDirectoryPermission: () => { if (typeof reconnectDirectoryPermission === 'function') reconnectDirectoryPermission(); },
  rescanLibraryIncremental: () => { if (typeof rescanLibraryIncremental === 'function') rescanLibraryIncremental(); },
  pruneMissingLibraryTracks: () => { if (typeof pruneMissingLibraryTracks === 'function') pruneMissingLibraryTracks(); },
  cancelActiveScan: () => { if (typeof cancelActiveScan === 'function') cancelActiveScan(); },
  setLibCategory: (el, param) => { if (typeof setLibCategory === 'function') setLibCategory(param, el); },
  debouncedFilterSongs: () => { if (typeof debouncedFilterSongs === 'function') debouncedFilterSongs(); },
  clearLibrarySearch: (_el, param) => { if (typeof clearLibrarySearch === 'function') clearLibrarySearch(param === 'true'); },
  handleFallbackLocalFiles: (el) => { if (typeof handleFallbackLocalFiles === 'function') handleFallbackLocalFiles(el.files); },

  // Settings
  settingsSearchInput: (el) => { if (typeof YMSSettings !== 'undefined' && YMSSettings.onSearchInput) YMSSettings.onSearchInput(el.value); },
  settingsSearchClearBlur: (el) => {
    if (typeof YMSSettings !== 'undefined' && YMSSettings.clearSearch) YMSSettings.clearSearch();
    if (el && typeof el.blur === 'function') el.blur();
  },
  settingsClearSearch: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.clearSearch) YMSSettings.clearSearch(); },
  settingsOpenGroup: (_el, param) => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openGroup) YMSSettings.openGroup(param); },
  settingsCloseGroup: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.closeGroup) YMSSettings.closeGroup(); },
  settingsCycleTheme: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.cycleTheme) YMSSettings.cycleTheme(); },
  settingsToggleQuickDynArt: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.toggleQuickDynArt) YMSSettings.toggleQuickDynArt(); },
  settingsToggleQuickNavLabels: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.toggleQuickNavLabels) YMSSettings.toggleQuickNavLabels(); },
  settingsOpenLayoutSheet: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openLayoutSheet) YMSSettings.openLayoutSheet(); },
  settingsOpenQuickEq: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openQuickEq) YMSSettings.openQuickEq(); },
  settingsOpenVizSheet: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openVizSheet) YMSSettings.openVizSheet(); },
  setThemeMode: (_el, param) => { if (typeof setThemeMode === 'function') setThemeMode(param); },
  toggleDynamicArt: (el) => { if (typeof toggleDynamicArt === 'function') toggleDynamicArt(!!el.checked); },
  setPlayerLayout: (_el, param) => { if (typeof setPlayerLayout === 'function') setPlayerLayout(param); },
  toggleVinylCoverRotate: (el) => { if (typeof toggleVinylCoverRotate === 'function') toggleVinylCoverRotate(!!el.checked); },
  toggleNavLabels: (el) => { if (typeof setNavShowLabels === 'function') setNavShowLabels(!!el.checked); },
  setPlayerCoverSize: (el, param) => {
    if (typeof setPlayerCoverSize === 'function') {
      setPlayerCoverSize(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setWaveformHeight: (el, param) => {
    if (typeof setWaveformHeight === 'function') {
      setWaveformHeight(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  resetWaveformHeight: () => {
    if (typeof resetWaveformHeight === 'function') resetWaveformHeight(false);
  },
  setBlurIntensity: (el, param) => {
    if (typeof setBlurIntensity === 'function') {
      setBlurIntensity(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setBgGradientIntensity: (el, param) => {
    if (typeof setBgGradientIntensity === 'function') {
      setBgGradientIntensity(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setBgGradientColorMode: (_el, param) => {
    if (typeof setBgGradientColorMode === 'function') setBgGradientColorMode(param);
  },
  setBgGradientCustomColor: (el, param) => {
    if (typeof setBgGradientCustomColor === 'function') {
      setBgGradientCustomColor(param !== undefined && param !== '' ? param : el.value);
    }
  },
  toggleBgGradForLists: (el) => {
    if (typeof toggleBgGradForLists === 'function') toggleBgGradForLists(!!el.checked);
  },
  toggleAmoledGradient: (el) => {
    if (typeof toggleAmoledGradient === 'function') toggleAmoledGradient(!!el.checked);
  },
  setBgIntensity: (el, param) => {
    if (typeof setBgIntensity === 'function') {
      setBgIntensity(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setBgSaturation: (el, param) => {
    if (typeof setBgSaturation === 'function') {
      setBgSaturation(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setBgMode: (_el, param) => {
    if (typeof setBgMode === 'function') setBgMode(param);
  },
  toggleDynamicBg: (el) => {
    if (typeof toggleDynamicBg === 'function') toggleDynamicBg(!!el.checked);
  },
  setDynBgSpeed: (el, param) => {
    if (typeof setDynBgSpeed === 'function') {
      setDynBgSpeed(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setDynBgVisibility: (el, param) => {
    if (typeof setDynBgVisibility === 'function') {
      setDynBgVisibility(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setDynBgBeatSync: (el) => {
    if (typeof setDynBgBeatSync === 'function') {
      setDynBgBeatSync(!!el.checked);
    }
  },
  setBgScope: (_el, param) => {
    if (typeof setBgScope === 'function') setBgScope(param);
  },
  toggleBgAdvanced: () => {
    if (typeof toggleBgAdvanced === 'function') toggleBgAdvanced();
  },
  toggleYtLyricsAdvanced: () => {
    if (typeof toggleYtLyricsAdvanced === 'function') toggleYtLyricsAdvanced();
  },
  restoreBackgroundDefaults: () => {
    if (typeof restoreBackgroundDefaults === 'function') restoreBackgroundDefaults(false);
  },
  setVisualizerStyle: (_el, param) => { if (typeof setVisualizerStyle === 'function') setVisualizerStyle(param); },
  setEqEnabled: (el) => { if (typeof setEqEnabled === 'function') setEqEnabled(!!el.checked); },
  settingsOpenEqPresetSheet: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openEqPresetSheet) YMSSettings.openEqPresetSheet(); },
  applyEqPreset: (_el, param) => { if (typeof applyEqPreset === 'function') applyEqPreset(param); },
  toggleLyricAnimCheckbox: (el) => { if (typeof toggleLyricAnim === 'function') toggleLyricAnim(!!el.checked); },
  setLyricAnimSpeed: (el, param) => {
    if (typeof setLyricAnimSpeed === 'function') {
      setLyricAnimSpeed(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  toggleWordByWordSync: (el) => { if (typeof toggleWordByWordSync === 'function') toggleWordByWordSync(!!el.checked); },
  setAutoTranslate: (el) => { if (typeof setAutoTranslate === 'function') setAutoTranslate(!!el.checked); },
  settingsOpenFontSizeSheet: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openFontSizeSheet) YMSSettings.openFontSizeSheet(); },
  setYouTubeLyricsAlign: (_el, param) => { if (typeof setYouTubeLyricsAlign === 'function') setYouTubeLyricsAlign(param); },
  setYouTubeLyricsOffsetX: (el, param) => {
    if (typeof setYouTubeLyricsOffsetX === 'function') {
      setYouTubeLyricsOffsetX(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setYouTubeLyricsOffsetY: (el, param) => {
    if (typeof setYouTubeLyricsOffsetY === 'function') {
      setYouTubeLyricsOffsetY(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  setYouTubeLyricsFontSize: (el, param) => {
    if (typeof setYouTubeLyricsFontSize === 'function') {
      setYouTubeLyricsFontSize(param !== undefined && param !== '' ? Number(param) : el.value);
    }
  },
  fpipUpdateSetting: (el, param) => {
    if (window.YMSFloatingPiP && typeof window.YMSFloatingPiP.updateSetting === 'function') {
      window.YMSFloatingPiP.updateSetting(param, !!el.checked);
    }
  },
  fpipUpdateSettingVal: (_el, param) => {
    if (!param) return;
    const colonIdx = param.indexOf(':');
    if (colonIdx === -1) return;
    const key = param.slice(0, colonIdx);
    const val = param.slice(colonIdx + 1);
    if (window.YMSFloatingPiP && typeof window.YMSFloatingPiP.updateSetting === 'function') {
      window.YMSFloatingPiP.updateSetting(key, val);
    }
  },
  fpipEnterSystemPipNow: () => { if (window.YMSFloatingPiP && window.YMSFloatingPiP.enterSystemPipNow) window.YMSFloatingPiP.enterSystemPipNow(); },
  fpipLaunchExternalDocPiP: () => { if (window.YMSFloatingPiP && window.YMSFloatingPiP.launchExternalDocPiP) window.YMSFloatingPiP.launchExternalDocPiP(); },
  fpipToggleSystemPip: (el) => { if (window.YMSFloatingPiP && window.YMSFloatingPiP.toggleSystemPip) window.YMSFloatingPiP.toggleSystemPip(!!el.checked); },
  settingsYouTubePrimaryAction: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.handleYouTubePrimaryAction) YMSSettings.handleYouTubePrimaryAction(); },
  settingsManageYouTubeAccount: () => {
    if (typeof setTab === 'function') setTab('youtube');
    if (typeof openYouTubeAccountSheet === 'function') openYouTubeAccountSheet();
  },
  settingsConfirmYouTubeSignOut: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.confirmYouTubeSignOut) YMSSettings.confirmYouTubeSignOut(); },
  settingsSyncYouTubeNow: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.syncYouTubeNow) YMSSettings.syncYouTubeNow(); },
  settingsRetryYouTubeQuota: () => {
    const p = typeof retryYouTubeQuotaRecovery === 'function' ? retryYouTubeQuotaRecovery() : Promise.resolve();
    Promise.resolve(p).finally(() => { if (typeof YMSSettings !== 'undefined' && YMSSettings.refreshAll) YMSSettings.refreshAll(); });
  },
  settingsConfirmClearYouTubeCache: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.confirmClearYouTubeCache) YMSSettings.confirmClearYouTubeCache(); },
  settingsConfirmClearYouTubeHistory: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.confirmClearYouTubeHistory) YMSSettings.confirmClearYouTubeHistory(); },
  settingsScanDeviceMediaStore: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.scanDeviceMediaStore) YMSSettings.scanDeviceMediaStore(); },
  settingsSelectMusicFolder: () => {
    const handled = typeof requestNativeSafFolder === 'function' ? requestNativeSafFolder() : false;
    if (!handled && typeof triggerAddMoreMusic === 'function') triggerAddMoreMusic();
  },
  settingsSelectMusicFiles: () => {
    const handled = typeof requestNativeMusicFiles === 'function' ? requestNativeMusicFiles() : false;
    if (!handled) document.getElementById('files-picker')?.click();
  },
  requestNativeStoragePermissionFromSettings: () => { if (typeof requestNativeStoragePermissionFromSettings === 'function') requestNativeStoragePermissionFromSettings(); },
  settingsPruneMissingAndRefresh: () => {
    if (typeof pruneMissingLibraryTracks === 'function') pruneMissingLibraryTracks();
    if (typeof YMSSettings !== 'undefined' && YMSSettings.refreshSummaries) YMSSettings.refreshSummaries();
  },
  setLanguage: (_el, param) => { if (typeof setLanguage === 'function') setLanguage(param); },
  settingsOpenSleepTimerSheet: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openSleepTimerSheet) YMSSettings.openSleepTimerSheet(); },
  settingsOpenPerformanceModeSheet: () => { if (typeof YMSSettings !== 'undefined' && YMSSettings.openPerformanceModeSheet) YMSSettings.openPerformanceModeSheet(); },
  setWebViewMediaSessionEnabled: (el) => { if (typeof setWebViewMediaSessionEnabled === 'function') setWebViewMediaSessionEnabled(!!el.checked); },
  setWebViewHeadsetPauseEnabled: (el) => { if (typeof setWebViewHeadsetPauseEnabled === 'function') setWebViewHeadsetPauseEnabled(!!el.checked); },
  setWebViewWakeLockEnabled: (el) => { if (typeof setWebViewWakeLockEnabled === 'function') setWebViewWakeLockEnabled(!!el.checked); },
  fpipCheckAllPermissions: () => {
    if (window.YMSFloatingPiP && window.YMSFloatingPiP.checkAllPermissions) {
      window.YMSFloatingPiP.checkAllPermissions({ interactive: true, source: 'button' });
    }
  },
  fpipTogglePermissionDetails: () => {
    if (window.YMSFloatingPiP && window.YMSFloatingPiP.togglePermissionDetails) window.YMSFloatingPiP.togglePermissionDetails();
  },
  fpipOpenColorOsGuideModal: () => {
    if (window.YMSFloatingPiP && window.YMSFloatingPiP.openColorOsGuideModal) window.YMSFloatingPiP.openColorOsGuideModal();
  },
  exportYmsBackupJson: () => { if (typeof exportYmsBackupJson === 'function') exportYmsBackupJson(); },
  triggerClickTarget: (_el, param) => { if (param) document.getElementById(param)?.click(); },
  importYmsBackupJson: (el) => { if (typeof importYmsBackupJson === 'function' && el.files) importYmsBackupJson(el.files[0]); },
  clearAllData: () => { if (typeof clearAllData === 'function') clearAllData(); },
  openWebViewBridgeSpecModal: () => { if (typeof openWebViewBridgeSpecModal === 'function') openWebViewBridgeSpecModal(); },
  setDiagnosticLoggerEnabled: (el) => {
    const next = !!(el && el.checked);
    if (window.YMSDiag && typeof window.YMSDiag.setEnabled === 'function') {
      window.YMSDiag.setEnabled(next);
    }
    if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
      YMSSettings.refreshAll();
    }
    if (typeof showToast === 'function') {
      showToast(next ? 'Nhật ký: Bật' : 'Nhật ký: Tắt');
    }
  },
  copyDiagnosticLogs: async () => {
    if (!window.YMSDiag || typeof window.YMSDiag.exportCombinedReport !== 'function') return;
    try {
      const report = await window.YMSDiag.exportCombinedReport();
      const text = JSON.stringify(report, null, 2);
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        if (typeof showToast === 'function') showToast('Đã sao chép nhật ký');
      } else {
        if (typeof showToast === 'function') showToast('Lỗi clipboard');
      }
    } catch (_e) {
      if (typeof showToast === 'function') showToast('Lỗi sao chép');
    }
  },
  clearDiagnosticLogs: () => {
    if (window.YMSDiag && typeof window.YMSDiag.clear === 'function') window.YMSDiag.clear();
    if (typeof showToast === 'function') showToast('Đã xóa nhật ký');
  },

  // YouTube Music
  openYouTubeAccountSheet: () => { if (typeof openYouTubeAccountSheet === 'function') openYouTubeAccountSheet(); },
  ytOAuthReconnect: () => { if (typeof YouTubeOAuthModule !== 'undefined' && YouTubeOAuthModule.reconnect) YouTubeOAuthModule.reconnect(); },
  retryYouTubeQuotaRecovery: () => { if (typeof retryYouTubeQuotaRecovery === 'function') retryYouTubeQuotaRecovery(); },
  ytSearchEnterMode: () => {
    const curSub = (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.getCurrentSubTab)
      ? YouTubeLibraryModule.getCurrentSubTab()
      : 'discover';
    if (curSub === 'library') return;
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.enterSearchMode) YouTubeLibraryModule.enterSearchMode();
  },
  ytSearchInput: (el) => { if (typeof onYouTubeSearchInput === 'function') onYouTubeSearchInput(el.value); },
  ytSearchEnterSubmit: (el) => {
    if (el && typeof el.blur === 'function') el.blur();
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.enterSearchMode) YouTubeLibraryModule.enterSearchMode();
    if (typeof executeYouTubeSearch === 'function') executeYouTubeSearch(el.value, true);
  },
  ytSearchEscExit: (el) => {
    if (el && typeof el.blur === 'function') el.blur();
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.exitSearchMode) YouTubeLibraryModule.exitSearchMode();
  },
  clearYouTubeSearch: () => { if (typeof clearYouTubeSearch === 'function') clearYouTubeSearch(); },
  ytSearchSubmitClick: () => {
    const inp = document.getElementById('yt-search-input');
    if (typeof executeYouTubeSearch === 'function') executeYouTubeSearch(inp ? inp.value : '', true);
  },
  switchYouTubeSubTab: (el, param) => { if (typeof switchYouTubeSubTab === 'function') switchYouTubeSubTab(param, el); },
  ytLibSetMode: (el, param) => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.setLibraryMode) YouTubeLibraryModule.setLibraryMode(param, el);
  },
  ytLibFilterInput: (el) => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.setLibraryFilterQuery) YouTubeLibraryModule.setLibraryFilterQuery(el.value);
  },
  ytLibCycleSort: () => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.cycleLibrarySort) YouTubeLibraryModule.cycleLibrarySort();
  },
  openYouTubePlaylistsShortcut: () => { if (typeof openYouTubePlaylistsShortcut === 'function') openYouTubePlaylistsShortcut(); },
  ytLibSyncPlaylists: () => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.syncPlaylists) YouTubeLibraryModule.syncPlaylists(true);
  },
  ytLibClearHistory: () => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.clearPlayHistory) YouTubeLibraryModule.clearPlayHistory();
  },
  ytLibSyncLibrary: () => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.syncLibrary) YouTubeLibraryModule.syncLibrary(true);
  },
  ytSearchSetType: (el, param) => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.setSearchType) YouTubeLibraryModule.setSearchType(param, el);
  },

  // Sheets, Modals & Multi-select
  closeAllOverlays: () => { if (typeof closeAllOverlays === 'function') closeAllOverlays(); },
  closeYouTubeAccountSheet: () => { if (typeof closeYouTubeAccountSheet === 'function') closeYouTubeAccountSheet(); },
  sheetPlayNext: () => { if (typeof sheetPlayNext === 'function') sheetPlayNext(); },
  sheetEnqueueNext: () => { if (typeof sheetEnqueueNext === 'function') sheetEnqueueNext(); },
  sheetEnqueueLast: () => { if (typeof sheetEnqueueLast === 'function') sheetEnqueueLast(); },
  sheetToggleFav: () => { if (typeof sheetToggleFav === 'function') sheetToggleFav(); },
  sheetAddToPlaylist: () => { if (typeof sheetAddToPlaylist === 'function') sheetAddToPlaylist(); },
  openMetadataEditor: () => { if (typeof openMetadataEditor === 'function') openMetadataEditor(); },
  sheetViewLyrics: () => { if (typeof sheetViewLyrics === 'function') sheetViewLyrics(); },
  sheetViewInfo: () => { if (typeof sheetViewInfo === 'function') sheetViewInfo(); },
  sheetRemoveFromLibrary: () => { if (typeof sheetRemoveFromLibrary === 'function') sheetRemoveFromLibrary(); },
  saveMetadataChanges: () => { if (typeof saveMetadataChanges === 'function') saveMetadataChanges(); },
  ytOAuthConnect: () => { if (typeof YouTubeOAuthModule !== 'undefined' && YouTubeOAuthModule.connect) YouTubeOAuthModule.connect(); },
  syncYouTubeAccountNow: () => { if (typeof syncYouTubeAccountNow === 'function') syncYouTubeAccountNow(); },
  confirmYouTubeSignOutAction: () => { if (typeof confirmYouTubeSignOutAction === 'function') confirmYouTubeSignOutAction(); },
  ytOAuthSubmitAndroidClientId: () => {
    if (typeof YouTubeOAuthModule !== 'undefined' && YouTubeOAuthModule.submitAndroidClientIdFromUI) YouTubeOAuthModule.submitAndroidClientIdFromUI();
  },
  ytOAuthRevokeAccess: () => {
    if (typeof YouTubeOAuthModule !== 'undefined' && YouTubeOAuthModule.revokeAccess) YouTubeOAuthModule.revokeAccess();
  },
  ytCreateAndInsertPlaylist: () => {
    if (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.createAndInsertYouTubePlaylist) {
      YouTubeLibraryModule.createAndInsertYouTubePlaylist();
    }
  },
  createPlaylistAndAddPending: () => { if (typeof createPlaylistAndAddPending === 'function') createPlaylistAndAddPending(); },
  queueToggleShuffle: () => {
    if (typeof toggleShuffle === 'function') toggleShuffle();
    if (typeof renderQueueDrawer === 'function') renderQueueDrawer(_lastQueueShowAll, true);
  },
  queueClearUpcoming: () => {
    if (typeof UnifiedPlaybackController === 'undefined' || typeof UnifiedPlaybackController.clearUpcomingQueue !== 'function') return;
    const removed = UnifiedPlaybackController.clearUpcomingQueue();
    if (removed > 0) {
      vibrate();
      if (typeof showToast === 'function') showToast(`Đã xóa ${removed} bài`);
      if (typeof renderQueueDrawer === 'function') renderQueueDrawer(false, true);
    } else if (typeof showToast === 'function') {
      showToast('Không có bài sắp phát');
    }
  },
  toggleMultiSelectAll: () => { if (typeof toggleMultiSelectAll === 'function') toggleMultiSelectAll(); },
  exitAnyMultiSelectMode: () => { if (typeof exitAnyMultiSelectMode === 'function') exitAnyMultiSelectMode(); },
  handleMultiSelectAction: (_el, param) => { if (typeof handleMultiSelectAction === 'function') handleMultiSelectAction(param); },
  plTrackCtxAction: (_el, param) => { if (typeof plTrackCtxAction === 'function') plTrackCtxAction(param); },
  plCtxAction: (_el, param) => { if (typeof plCtxAction === 'function') plCtxAction(param); },
  savePlaylistEditorModal: () => { if (typeof savePlaylistEditorModal === 'function') savePlaylistEditorModal(); },
  handleCustomPlaylistCoverUpload: (el) => { if (typeof handleCustomPlaylistCoverUpload === 'function') handleCustomPlaylistCoverUpload(el); },
  renderPlaylistBatchAddList: () => { if (typeof renderPlaylistBatchAddList === 'function') renderPlaylistBatchAddList(); },
  setBatchAddFilter: (el, param) => { if (typeof setBatchAddFilter === 'function') setBatchAddFilter(param, el); },
  toggleSelectAllBatchCandidates: () => { if (typeof toggleSelectAllBatchCandidates === 'function') toggleSelectAllBatchCandidates(); },
  confirmBatchAddTracksToPlaylist: () => { if (typeof confirmBatchAddTracksToPlaylist === 'function') confirmBatchAddTracksToPlaylist(); },
  copyWebViewBridgeSpec: () => { if (typeof copyWebViewBridgeSpec === 'function') copyWebViewBridgeSpec(); },
  fpipOpenAppSettings: () => { if (window.YMSFloatingPiP && window.YMSFloatingPiP.openAppSettings) window.YMSFloatingPiP.openAppSettings(); },
  fpipRecheckPermissions: (_el, param) => { if (window.YMSFloatingPiP && window.YMSFloatingPiP.recheckPermissions) window.YMSFloatingPiP.recheckPermissions(param); }
};

function runDelegatedAction(actionName, el, event) {
  const fn = YMS_DELEGATED_ACTIONS[actionName];
  if (typeof fn !== 'function') return false;
  const param = el && el.dataset ? el.dataset.param : undefined;
  if (typeof window.YMSSafeRun === 'function') {
    window.YMSSafeRun(`Action:${actionName}`, () => fn(el, param, event));
  } else {
    fn(el, param, event);
  }
  return true;
}

function initDelegatedEventHandlers() {
  if (window.__ymsDelegatedEventsBound) return;
  window.__ymsDelegatedEventsBound = true;

  document.addEventListener('click', (event) => {
    const rawTarget = event.target;
    const target = rawTarget && rawTarget.closest ? rawTarget : (rawTarget && rawTarget.parentElement);
    if (!target) return;
    const actionEl = target.closest('[data-action]');
    if (!actionEl) return;
    const stopEl = target.closest('[data-stop-prop="1"]');
    if (stopEl && stopEl !== actionEl && actionEl.contains(stopEl)) return;
    const actionName = actionEl.dataset.action;
    if (!actionName) return;
    if (actionName === 'toggleWordSyncButton' && Date.now() < _suppressWordSyncClickUntil) {
      event.preventDefault();
      return;
    }
    if (actionEl.dataset.vibrate === '1' && typeof vibrate === 'function') vibrate();
    runDelegatedAction(actionName, actionEl, event);
  });

  document.addEventListener('input', (event) => {
    const rawTarget = event.target;
    const target = rawTarget && rawTarget.closest ? rawTarget : (rawTarget && rawTarget.parentElement);
    if (!target) return;
    const el = target.closest('[data-input-action]');
    if (!el || !el.dataset.inputAction) return;
    runDelegatedAction(el.dataset.inputAction, el, event);
  });

  document.addEventListener('change', (event) => {
    const rawTarget = event.target;
    const target = rawTarget && rawTarget.closest ? rawTarget : (rawTarget && rawTarget.parentElement);
    if (!target) return;
    const el = target.closest('[data-change-action]');
    if (!el || !el.dataset.changeAction) return;
    runDelegatedAction(el.dataset.changeAction, el, event);
  });

  document.addEventListener('focusin', (event) => {
    const rawTarget = event.target;
    const target = rawTarget && rawTarget.closest ? rawTarget : (rawTarget && rawTarget.parentElement);
    if (!target) return;
    const el = target.closest('[data-focus-action]');
    if (!el || !el.dataset.focusAction) return;
    runDelegatedAction(el.dataset.focusAction, el, event);
  });

  document.addEventListener('keydown', (event) => {
    const rawTarget = event.target;
    const target = rawTarget && rawTarget.closest ? rawTarget : (rawTarget && rawTarget.parentElement);
    if (!target) return;
    if (event.key === 'Enter') {
      const el = target.closest('[data-enter-action]');
      if (el && el.dataset.enterAction) {
        event.preventDefault();
        runDelegatedAction(el.dataset.enterAction, el, event);
      }
    } else if (event.key === 'Escape') {
      const el = target.closest('[data-esc-action]');
      if (el && el.dataset.escAction) {
        event.preventDefault();
        runDelegatedAction(el.dataset.escAction, el, event);
        return;
      }
      const morePopover = document.getElementById('player-more-popover');
      if (morePopover && morePopover.classList.contains('active')) {
        event.preventDefault();
        closePlayerMoreMenu();
        document.getElementById('btn-player-more')?.focus();
        return;
      }
      const lyricsPopover = document.getElementById('lyrics-quick-popover');
      if (lyricsPopover && lyricsPopover.classList.contains('active')) {
        event.preventDefault();
        closeLyricsQuickPopover();
        document.getElementById('btn-lrc-quick-settings')?.focus();
        return;
      }
      const wordSyncPopover = document.getElementById('word-sync-mode-popover');
      if (wordSyncPopover && wordSyncPopover.classList.contains('active')) {
        event.preventDefault();
        closeWordSyncModePopover();
        document.getElementById('btn-word-sync-chip')?.focus();
      }
    }
  });
  initWordSyncLongPress();
}

window.mountStaticTemplates = mountStaticTemplates;
window.initDelegatedEventHandlers = initDelegatedEventHandlers;
window.initGestures = initGestures;
window.initBottomSheetSwipe = initBottomSheetSwipe;
window.initMainTabSwipeNavigation = initMainTabSwipeNavigation;
window.initBottomNavScrub = initBottomNavScrub;
window.initVisualViewportKeyboardListener = initVisualViewportKeyboardListener;
window.pushOverlayState = pushOverlayState;
window.checkTitleMarquee = checkTitleMarquee;
window.TAB_ORDER = TAB_ORDER;
window.setTab = setTab;
window.expandToFullPlayer = expandToFullPlayer;
window.updateMiniPlayerVisibility = updateMiniPlayerVisibility;
window.updateMiniPlayerProgress = updateMiniPlayerProgress;
window.triggerMiniPlayerTrackSwap = triggerMiniPlayerTrackSwap;
window.applyDynamicTheme = applyDynamicTheme;
window.reapplyDynamicThemeForCurrentMode = () => {
  if (lastDynamicThemePalette) applyCachedDynamicPalette(lastDynamicThemePalette);
  else updateDynamicBgStage(DEFAULT_MUTED_PALETTE.orbs, true);
};
window.YMSColorCalibration = {
  rgbToHsl,
  hslToRgb,
  relativeLuminance,
  wcagContrastRatio,
  calibrateDarkModeAccent,
  calibrateOrbColor,
  extractFourOrbsFromPixels
};
window.openBottomSheet = openBottomSheet;
window.closeAllOverlays = closeAllOverlays;
window.syncPlayerMoreMenuState = syncPlayerMoreMenuState;
window.positionPlayerMorePopover = positionPlayerMorePopover;
window.openPlayerMoreMenu = openPlayerMoreMenu;
window.closePlayerMoreMenu = closePlayerMoreMenu;
window.togglePlayerMoreMenu = togglePlayerMoreMenu;
window.positionLyricsQuickPopover = positionLyricsQuickPopover;
window.openLyricsQuickPopover = openLyricsQuickPopover;
window.closeLyricsQuickPopover = closeLyricsQuickPopover;
window.toggleLyricsQuickPopover = toggleLyricsQuickPopover;

function triggerSkipNudge(dir, sourceEl) {
  if (document.body && document.body.classList.contains('yms-reduced-motion')) return;
  const cls = dir === 'prev' ? 'is-nudging-prev' : 'is-nudging-next';
  const targets = (sourceEl && sourceEl.classList && (sourceEl.classList.contains('btn-transport-prev') || sourceEl.classList.contains('btn-transport-next') || sourceEl.classList.contains('btn-mini-prev') || sourceEl.classList.contains('btn-mini-next')))
    ? [sourceEl]
    : Array.from(document.querySelectorAll(dir === 'prev' ? '.btn-transport-prev, .btn-mini-prev' : '.btn-transport-next, .btn-mini-next'));
  targets.forEach(btn => {
    if (btn._ymsNudgeTimer) {
      clearTimeout(btn._ymsNudgeTimer);
      btn._ymsNudgeTimer = null;
    }
    btn.classList.remove('is-nudging-prev', 'is-nudging-next');
    void btn.offsetWidth;
    btn.classList.add(cls);
    btn._ymsNudgeTimer = setTimeout(() => {
      btn.classList.remove(cls);
      btn._ymsNudgeTimer = null;
    }, 260);
  });
}
window.triggerSkipNudge = triggerSkipNudge;
window.sheetPlayNext = sheetPlayNext;
window.sheetEnqueueNext = sheetEnqueueNext;
window.sheetEnqueueLast = sheetEnqueueLast;
window.sheetRemoveFromLibrary = sheetRemoveFromLibrary;
window.sheetToggleFav = sheetToggleFav;
window.sheetViewLyrics = sheetViewLyrics;
window.sheetViewInfo = sheetViewInfo;
window.isAppPlayingNow = isAppPlayingNow;
window.getCurrentUnifiedTrackSnapshot = getCurrentUnifiedTrackSnapshot;
window.syncWebViewMediaSession = syncWebViewMediaSession;
window.registerMediaSessionHandlers = registerMediaSessionHandlers;
window.registerPlaybackUIHooks = registerPlaybackUIHooks;
window.updateWakeLockForPlayback = updateWakeLockForPlayback;
window.setWebViewMediaSessionEnabled = setWebViewMediaSessionEnabled;
window.setWebViewHeadsetPauseEnabled = setWebViewHeadsetPauseEnabled;
window.setWebViewWakeLockEnabled = setWebViewWakeLockEnabled;
window.initWebViewAudioDevicesAndUnlock = initWebViewAudioDevicesAndUnlock;
window.getResolvedActiveQueueList = getResolvedActiveQueueList;
window.openQueueDrawer = openQueueDrawer;
window.renderQueueDrawer = renderQueueDrawer;
