/* ==========================================================================
   YMS Lyric Renderer Module
   - Reusable DOM card pool (eliminates per-track allocation / GC churn)
   - Virtual Transform Stack (zero scrollTop / scrollIntoView)
   - Pre-centered mounted windowing for long songs
   - Universal GPU blur-layer stability (zero mid-flight Chromium blur drop)
   - Compositor-safe transparent top/bottom fade (no mask-image surface thrash)
   - Owns Half-Vinyl Peek marquee DOM and YouTube Player lyrics overlay DOM
   ========================================================================== */
(function (root) {
  'use strict';

  const CARD_POOL_MAX = 120;
  const cardPool = [];

  const dom = {
    viewport: null,
    track: null,
    pill: null,
    lyricsTab: null,
    playerTab: null,
    peekText: null,
    peekTrack: null,
    peekMarquee: null,
    peekPrimary: null,
    peekClone: null,
    peekNext: null,
    peekGhost: null,
    ytWrap: null,
    ytCur: null
  };

  const state = {
    cards: [],
    activeWordSpans: [],
    metrics: [],
    lineTops: [],
    vpHeight: 0,
    vpWidth: 320,
    lineGap: 14,
    metricsDirty: true,
    lineTopsDirty: true,
    windowStart: 0,
    windowEnd: -1,
    isWindowed: false,
    allowWordMode: true,
    lastDomTrackY: NaN,
    lastRenderedWordIdx: -1,
    lastRenderedWordPct: -1,
    cachedWordLineIdx: -1
  };

  function recordDebug(key, delta = 1) {
    const anim = root.YMSLyricAnimation;
    if (anim && anim._debugEnabled && typeof anim._recordDebug === 'function') {
      anim._recordDebug(key, delta);
    }
  }

  let peekGhostTimer = null;
  let peekEnterAltToggle = false;
  let ytSwapAltToggle = false;
  let lastYtRenderState = { state: '', current: '\u0000', empty: null };

  function getSettings() {
    return root.YMSLyricSettings;
  }

  function getAppearance() {
    return root.YMSLyricAppearance;
  }

  function getCore() {
    return root.YMSLyricCore;
  }

  function safeEscapeHtml(str) {
    if (typeof root.escapeHtml === 'function') return root.escapeHtml(String(str ?? ''));
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getEl(cacheKey, id) {
    const cached = dom[cacheKey];
    if (cached && cached.isConnected) return cached;
    const found = (typeof document !== 'undefined') ? document.getElementById(id) : null;
    dom[cacheKey] = found;
    return found;
  }

  function bindContainers() {
    dom.viewport = getEl('viewport', 'lyrics-view');
    dom.track = getEl('track', 'lyrics-track');
    dom.pill = getEl('pill', 'btn-resync-lyrics');
    dom.lyricsTab = getEl('lyricsTab', 'tab-lyrics');
    dom.playerTab = getEl('playerTab', 'tab-player');
    return dom;
  }

  function isLyricsTabActive() {
    const el = getEl('lyricsTab', 'tab-lyrics');
    return !!(el && el.classList && el.classList.contains('active'));
  }

  function isHalfVinylPeekVisible() {
    if (typeof document === 'undefined' || !document.body) return false;
    if (document.body.classList.contains('yms-in-pip') || document.hidden) return false;
    const playerTab = getEl('playerTab', 'tab-player');
    return !!(playerTab && playerTab.classList.contains('active') && playerTab.classList.contains('layout-half-vinyl'));
  }

  function buildWordKaraokeHtml(words) {
    return words.map((w, wi) => {
      const raw = String(w.text || '');
      const match = raw.match(/^(\s*)(.*?)(\s*)$/);
      const leadSpace = match ? match[1] : '';
      const core = match ? match[2] : raw;
      const trailSpace = match ? match[3] : '';
      const esc = safeEscapeHtml(core);
      const spanHtml = core ? `<span class="lrc-word" data-w-idx="${wi}" data-word="${esc}">${esc}</span>` : '';
      return `${leadSpace}${spanHtml}${trailSpace}`;
    }).join('');
  }

  function releaseCardToPool(card) {
    if (!card || cardPool.length >= CARD_POOL_MAX) return;
    if (card.classList) card.classList.remove('active', 'has-word-sync');
    if (card.style) {
      card.style.visibility = '';
      card.style.opacity = '';
      card.style.transform = '';
      card.style.top = '';
    }
    if (card._lrcLineEl && card._lrcLineEl.style) card._lrcLineEl.style.opacity = '';
    if (card._lrcBlurEl && card._lrcBlurEl.style) card._lrcBlurEl.style.opacity = '';
    if (card._lrcBlurDeepEl && card._lrcBlurDeepEl.style) card._lrcBlurDeepEl.style.opacity = '';
    if (card.dataset) delete card.dataset.lrcIdx;
    cardPool.push(card);
  }

  function recycleCurrentCards() {
    for (let i = 0; i < state.cards.length; i++) {
      const card = state.cards[i];
      if (!card) continue;
      if (card.parentNode && typeof card.parentNode.removeChild === 'function') {
        try { card.parentNode.removeChild(card); } catch (e) {}
      }
      releaseCardToPool(card);
    }
    state.cards = [];
    state.activeWordSpans = [];
    state.lastRenderedWordIdx = -1;
    state.lastRenderedWordPct = -1;
    state.cachedWordLineIdx = -1;
  }

  function acquireCard(index) {
    const data = getSettings().getLyricsData();
    const item = data[index];
    if (!item) return null;

    let card = cardPool.pop();
    if (card) {
      recordDebug('cardsReused', 1);
    } else {
      card = document.createElement('div');
      recordDebug('cardsCreated', 1);
    }
    if (card.dataset) card.dataset.lrcIdx = String(index);

    const hasWords = !!state.allowWordMode && Array.isArray(item.words) && item.words.length > 0;
    card.className = hasWords ? 'lrc-line-card lyric-line has-word-sync' : 'lrc-line-card lyric-line';
    const isInterlude = !hasWords && getCore().isInstrumentalText(item.text);
    const plainEsc = isInterlude ? '' : safeEscapeHtml(item.text);
    const lineHtml = hasWords
      ? buildWordKaraokeHtml(item.words)
      : (isInterlude
          ? '<span class="lrc-interlude-dots" aria-label="Nhạc dạo"><span></span><span></span><span></span></span>'
          : plainEsc);
    const transVisible = !!(item.translatedText && getSettings().isTranslateEnabled());
    const transText = safeEscapeHtml(item.translatedText || '');

    // Reuse existing 3-layer static blur child containers when pooled node matches exact structure
    if (card._lrcLineEl && card._lrcBlurEl && card._lrcBlurDeepEl && card._lrcSubEl && card._lrcStackEl) {
      card._lrcBlurEl.innerHTML = plainEsc;
      card._lrcBlurDeepEl.innerHTML = plainEsc;
      card._lrcLineEl.innerHTML = lineHtml;
      card._lrcSubEl.textContent = item.translatedText || '';
      card._lrcSubEl.classList.toggle('visible', transVisible);
      card._lrcIsInterlude = isInterlude;
      card._lrcHasWords = hasWords;
      card._lrcLineEl.style.opacity = '';
      card._lrcBlurEl.style.opacity = '';
      card._lrcBlurDeepEl.style.opacity = '';
    } else {
      card.innerHTML = `<div class="lrc-text-stack"><div class="lrc-line-blur" aria-hidden="true">${plainEsc}</div><div class="lrc-line-blur-deep" aria-hidden="true">${plainEsc}</div><div class="lrc-line">${lineHtml}</div></div><div class="lrc-sub-trans ${transVisible ? 'visible' : ''}">${transText}</div>`;
      const stackEl = card.firstElementChild;
      card._lrcStackEl = stackEl || null;
      card._lrcBlurEl = stackEl ? stackEl.firstElementChild : null;
      card._lrcBlurDeepEl = (card._lrcBlurEl && card._lrcBlurEl.nextElementSibling) ? card._lrcBlurEl.nextElementSibling : null;
      card._lrcLineEl = (card._lrcBlurDeepEl && card._lrcBlurDeepEl.nextElementSibling) ? card._lrcBlurDeepEl.nextElementSibling : null;
      card._lrcSubEl = stackEl ? stackEl.nextElementSibling : null;
      card._lrcIsInterlude = isInterlude;
      card._lrcHasWords = hasWords;
    }

    state.cards[index] = card;
    return card;
  }

  function ensureCard(index) {
    if (state.cards[index]) return state.cards[index];
    return acquireCard(index);
  }

  function showMessage(msg) {
    const track = getEl('track', 'lyrics-track');
    if (!track) return;
    recycleCurrentCards();
    state.metrics = [];
    state.lineTops = [];
    state.windowStart = 0;
    state.windowEnd = -1;
    state.isWindowed = false;
    state.metricsDirty = true;
    state.lineTopsDirty = true;
    state.lastDomTrackY = NaN;
    track.style.transform = 'translate3d(0, 0, 0)';
    track.innerHTML = `<div class="lrc-line-card lyric-line active" style="top:38%;transform:translate3d(0,-50%,0);opacity:1;"><div class="lrc-line">${safeEscapeHtml(msg)}</div></div>`;
    recordDebug('domRenders', 1);
  }

  function clearTrackForRender(dataLength, allowWordMode) {
    const track = getEl('track', 'lyrics-track');
    if (!track) return null;
    recycleCurrentCards();
    track.innerHTML = '';
    track.style.transform = 'translate3d(0, 0, 0)';
    state.cards = new Array(dataLength);
    state.activeWordSpans = [];
    state.metrics = [];
    state.lineTops = [];
    state.windowStart = 0;
    state.windowEnd = -1;
    state.isWindowed = false;
    state.allowWordMode = !!allowWordMode;
    state.metricsDirty = true;
    state.lineTopsDirty = true;
    state.lastDomTrackY = NaN;
    state.lastRenderedWordIdx = -1;
    state.lastRenderedWordPct = -1;
    state.cachedWordLineIdx = -1;
    recordDebug('domRenders', 1);
    return track;
  }

  function estimateUnmountedCardHeight(idx, fz, vpWidth) {
    const item = getSettings().getLyricsData()[idx];
    const txtLen = item && item.text ? item.text.length : 18;
    const isSpotifyMode = getSettings().isSpotifyMode();
    const usableW = Math.max(190, ((vpWidth || 320) - (isSpotifyMode ? 36 : 32)) * (isSpotifyMode ? 0.93 : 0.94));
    const avgCharPx = fz * 0.56;
    const charsPerLine = Math.max(10, Math.floor(usableW / avgCharPx));
    const wrappedLines = Math.max(1, Math.min(5, Math.ceil(txtLen / charsPerLine)));
    const lh = isSpotifyMode ? 1.36 : 1.44;
    const mainH = Math.round(wrappedLines * fz * lh + 20);
    const hasTrans = !!(item && item.translatedText && getSettings().isTranslateEnabled());
    return mainH + (hasTrans ? Math.round(fz * 1.1 + 5) : 0);
  }

  function computeLineTops() {
    const len = state.cards.length;
    if (!len || state.metrics.length !== len) return false;
    const gap = state.lineGap;
    const metrics = state.metrics;
    const tops = state.lineTops.length === len ? state.lineTops : new Array(len);
    tops[0] = 0;
    for (let i = 1; i < len; i++) {
      tops[i] = tops[i - 1] + metrics[i - 1].height + gap;
    }
    state.lineTops = tops;
    state.lineTopsDirty = false;
    return true;
  }

  function measureMetrics() {
    const vp = getEl('viewport', 'lyrics-view');
    const track = getEl('track', 'lyrics-track');
    if (!vp) return false;
    const vpH = vp.clientHeight;
    const vpW = vp.clientWidth || 320;
    const len = state.cards.length;
    if (vpH <= 0 || len === 0) return false;

    state.vpHeight = vpH;
    state.vpWidth = vpW;
    const fz = getSettings().getFontSize();
    state.lineGap = getAppearance().computeLineGap(fz);

    const nextMetrics = state.metrics.length === len ? state.metrics : new Array(len);
    for (let i = 0; i < len; i++) {
      const card = state.cards[i];
      if (card && track && card.parentNode === track) {
        const h = card.offsetHeight;
        if (nextMetrics[i]) {
          nextMetrics[i].height = h > 0 ? h : 44;
          nextMetrics[i].measured = true;
        } else {
          nextMetrics[i] = { height: h > 0 ? h : 44, measured: true };
        }
      } else {
        const est = estimateUnmountedCardHeight(i, fz, vpW);
        if (nextMetrics[i]) {
          nextMetrics[i].height = est;
          nextMetrics[i].measured = false;
        } else {
          nextMetrics[i] = { height: est, measured: false };
        }
      }
    }

    state.metrics = nextMetrics;
    state.metricsDirty = false;
    computeLineTops();
    return true;
  }

  function computeTargetTrackY(anchorIdx) {
    const len = state.cards.length;
    if (!len || state.vpHeight <= 0 || state.lineTops.length !== len || state.metrics.length !== len) return 0;
    const safeIdx = Math.max(0, Math.min(len - 1, anchorIdx));
    const anchorY = state.vpHeight * 0.38;
    return anchorY - (state.lineTops[safeIdx] + state.metrics[safeIdx].height * 0.5);
  }

  function syncMountedWindow(centerIdx, winRadius, opts = {}) {
    const track = getEl('track', 'lyrics-track');
    const len = state.cards.length;
    if (!track || !len) return { start: 0, end: -1 };

    const safeCenter = Math.max(0, Math.min(len - 1, centerIdx));
    const safeAnchor = Math.max(0, Math.min(len - 1, typeof opts.anchorIdx === 'number' ? opts.anchorIdx : safeCenter));
    const fullMountThreshold = winRadius * 2 + 8;

    if (len <= fullMountThreshold) {
      state.isWindowed = false;
      const start = 0;
      const end = len - 1;
      if (state.windowStart === start && state.windowEnd === end && state.cards[0] && state.cards[0].parentNode === track) {
        return { start, end };
      }
    } else {
      const prevStart = state.windowStart;
      const prevEnd = state.windowEnd;
      const margin = Math.max(6, Math.floor(winRadius * 0.4));
      const hasValidWindow = state.isWindowed && prevEnd >= prevStart && prevStart >= 0 && prevEnd < len;
      if (hasValidWindow) {
        const topOk = (prevStart === 0) || ((safeCenter - prevStart) >= margin);
        const botOk = (prevEnd === len - 1) || ((prevEnd - safeCenter) >= margin);
        if (topOk && botOk) return { start: prevStart, end: prevEnd };
      }
    }

    const start = (len <= fullMountThreshold) ? 0 : Math.max(0, safeCenter - winRadius);
    const end = (len <= fullMountThreshold) ? (len - 1) : Math.min(len - 1, safeCenter + winRadius);
    state.isWindowed = !(start === 0 && end === len - 1);

    const cardObs = opts.cardObserver || null;
    const animState = opts.animState || null;

    if (state.isWindowed && state.windowEnd >= state.windowStart) {
      const prevS = Math.max(0, state.windowStart);
      const prevE = Math.min(len - 1, state.windowEnd);
      for (let i = prevS; i <= prevE; i++) {
        if (i >= start && i <= end) continue;
        const card = state.cards[i];
        if (card && card.parentNode === track) {
          if (cardObs && typeof cardObs.unobserve === 'function') {
            try { cardObs.unobserve(card); } catch (e) {}
          }
          if (animState && animState[i]) {
            animState[i].lastDomBlur = 0;
            animState[i].lastDomOp = NaN;
            animState[i].lastDomSharpOp = NaN;
            animState[i].lastDomBlurOp = NaN;
            animState[i].lastDomDeepOp = NaN;
            animState[i].lastDomVis = '';
            animState[i].lastDomY = NaN;
            animState[i].lastDomScale = NaN;
          }
          track.removeChild(card);
        }
      }
    }

    const frag = document.createDocumentFragment();
    const newlyAppended = [];
    const tops = state.lineTops;
    const isSpotifyMode = getSettings().isSpotifyMode();
    const mountTrackY = isSpotifyMode ? 0 : (computeTargetTrackY(safeAnchor) + (opts.userInteracting ? (opts.manualOffsetY || 0) : 0));

    for (let i = start; i <= end; i++) {
      const card = ensureCard(i);
      if (card && card.parentNode !== track) {
        const topVal = (tops && tops[i] !== undefined) ? tops[i] : 0;
        if (animState && animState[i]) {
          animState[i].lastDomOp = NaN;
          animState[i].lastDomSharpOp = NaN;
          animState[i].lastDomBlurOp = NaN;
          animState[i].lastDomDeepOp = NaN;
          animState[i].lastDomVis = '';
          animState[i].lastDomBlur = NaN;
        }
        if (isSpotifyMode) {
          const topQ = Math.round(topVal * 10) / 10;
          card.style.top = `${topQ.toFixed(1)}px`;
          if (animState && animState[i]) {
            animState[i].lastDomTop = topQ;
            animState[i].lastDomY = NaN;
            animState[i].lastDomScale = NaN;
          }
        } else {
          const yVal = Math.round((topVal + mountTrackY) * 2) / 2;
          card.style.top = '0px';
          card.style.transform = `translate3d(0, ${yVal.toFixed(1)}px, 0) scale(1.000)`;
          if (animState && animState[i]) {
            animState[i].lastDomTop = 0;
            animState[i].lastDomY = yVal;
            animState[i].lastDomScale = 1;
          }
        }
        frag.appendChild(card);
        newlyAppended.push(i);
      }
    }

    if (newlyAppended.length) {
      track.appendChild(frag);
      let heightChanged = false;
      const metrics = state.metrics;
      const syncMeasureLimit = Math.max(safeAnchor, safeCenter) + 6;
      for (let k = 0; k < newlyAppended.length; k++) {
        const idx = newlyAppended[k];
        const card = state.cards[idx];
        if (!card) continue;
        if (cardObs && typeof cardObs.observe === 'function') {
          try { cardObs.observe(card); } catch (e) {}
        }
        if (metrics[idx] && !metrics[idx].measured && idx <= syncMeasureLimit) {
          const realH = card.offsetHeight;
          if (realH > 0) {
            if (Math.abs(realH - metrics[idx].height) >= 1) heightChanged = true;
            metrics[idx].height = realH;
            metrics[idx].measured = true;
          }
        }
      }
      if (heightChanged) {
        const oldFocusScreenY = (opts.userInteracting && state.lineTops.length === len && typeof opts.currentTrackY === 'number')
          ? (opts.currentTrackY + state.lineTops[safeCenter] + metrics[safeCenter].height * 0.5)
          : null;
        computeLineTops();
        if (oldFocusScreenY !== null && typeof opts.onManualOffsetRebase === 'function' && state.lineTops.length === len) {
          const newBaseTrackY = computeTargetTrackY(safeAnchor);
          const newFocusCenter = state.lineTops[safeCenter] + metrics[safeCenter].height * 0.5;
          opts.onManualOffsetRebase((oldFocusScreenY - newFocusCenter) - newBaseTrackY);
        }
      }
    }

    state.windowStart = start;
    state.windowEnd = end;
    return { start, end };
  }

  function applyTrackTransform(trackY) {
    const track = getEl('track', 'lyrics-track');
    if (!track) return;
    const rawY = getSettings().isSpotifyMode() ? trackY : 0;
    const yQ = Math.round(rawY * 20) / 20;
    const safeY = yQ === 0 ? 0 : yQ;
    if (state.lastDomTrackY !== safeY) {
      track.style.transform = safeY === 0 ? 'translate3d(0, 0, 0)' : `translate3d(0, ${safeY.toFixed(2)}px, 0)`;
      state.lastDomTrackY = safeY;
    }
  }

  function applyCardTop(card, st, topVal) {
    if (!card || !st) return;
    const topQ = Math.round(topVal * 10) / 10;
    if (st.lastDomTop !== topQ) {
      card.style.top = topQ === 0 ? '0px' : `${topQ.toFixed(1)}px`;
      st.lastDomTop = topQ;
    }
  }

  function applyCardVisualState(card, st, idx, trackY, _trackSettled, frameCtx) {
    if (!card || !st) return;
    const isNormal = st.layoutMode === 'normal';
    const h = state.metrics[idx] ? state.metrics[idx].height : 44;
    const vpHeight = frameCtx && typeof frameCtx.vpHeight === 'number' ? frameCtx.vpHeight : state.vpHeight;
    const screenY = isNormal
      ? (typeof st.y === 'number' ? st.y : 0)
      : ((state.lineTops[idx] || 0) + trackY);
    const inViewport = (screenY + h >= -260) && (screenY <= vpHeight + 260);
    st.inViewport = inViewport;

    const vis = inViewport ? 'visible' : 'hidden';
    if (st.lastDomVis !== vis) {
      card.style.visibility = vis;
      st.lastDomVis = vis;
      recordDebug('visibilityFlips', 1);
    }

    if (!inViewport) return;

    // Emit a single consistent transform syntax (always include scale) so Chromium/WebView
    // never flips between pixel-snapped and transformed glyph raster paths.
    // 0.05px Y and 0.0005 scale precision eliminate stair-stepping during slow ease/spring tails.
    if (isNormal) {
      const yQ = Math.round(screenY * 20) / 20;
      const safeY = yQ === 0 ? 0 : yQ;
      if (st.lastDomY !== safeY || st.lastDomScale !== 1) {
        if (!Number.isNaN(st.lastDomY) && safeY === 0 && st.lastDomY !== 0 && !st.settled && st.moveDone) {
          recordDebug('transformResets', 1);
        }
        card.style.transform = `translate3d(0, ${safeY.toFixed(2)}px, 0) scale(1.0000)`;
        st.lastDomY = safeY;
        st.lastDomScale = 1;
      }
    } else {
      const rawScale = st.settled ? st.targetScale : st.scale;
      const scaleQ = Math.round(rawScale * 2000) / 2000;
      if (st.lastDomScale !== scaleQ || !Number.isNaN(st.lastDomY)) {
        card.style.transform = `translate3d(0, 0, 0) scale(${scaleQ.toFixed(4)})`;
        st.lastDomScale = scaleQ;
        st.lastDomY = NaN;
      }
    }

    const appearance = (frameCtx && frameCtx.appearance) ? frameCtx.appearance : getAppearance();
    const edgeFade = appearance.computeEdgeFadeFactor(screenY, h, vpHeight);
    const opQ = Math.round((st.op * edgeFade) * 500) / 500;
    if (st.lastDomOp !== opQ) {
      card.style.opacity = String(opQ);
      st.lastDomOp = opQ;
    }

    // 3-Band Static GPU Blur & Active Glow (ZERO dynamic card.style.filter writes!)
    // Smoothly blends Sharp (0px) -> Mid (2.0px/2.4px) -> Deep (5.2px/6.2px) via opacity only.
    const lineEl = card._lrcLineEl;
    const blurEl = card._lrcBlurEl;
    const deepEl = card._lrcBlurDeepEl;
    if (lineEl && blurEl && !card._lrcIsInterlude) {
      const perfEnabled = !!st.blurEnabled || !!st.allowEdgeBlur;
      const midRef = isNormal ? 2.0 : 2.4;
      const deepRef = isNormal ? 5.2 : 6.2;
      const baseBlur = st.blurEnabled ? Math.max(0, Number(st.blur) || 0) : 0;
      const edgeBoost = (perfEnabled && typeof appearance.computeEdgeBlurBoost === 'function')
        ? appearance.computeEdgeBlurBoost(screenY, h, vpHeight)
        : 0;
      const isLight = (frameCtx && typeof frameCtx.isLight === 'boolean')
        ? frameCtx.isLight
        : !!(typeof document !== 'undefined' && document.body && document.body.classList.contains('theme-light'));
      const glowFactor = (!isLight && !card._lrcHasWords && !st.disableGlow)
        ? Math.max(0, Math.min(1, Number(st.glow) || 0))
        : 0;
      const effBlur = glowFactor > 0.5 && baseBlur < 0.1
        ? baseBlur
        : Math.max(baseBlur, edgeBoost * deepRef);

      let sharpOp = 1;
      let midOp = 0;
      let deepOp = 0;
      if (effBlur <= 0.02) {
        sharpOp = 1;
        midOp = glowFactor * 0.14;
        deepOp = 0;
      } else if (effBlur <= midRef) {
        const t = effBlur / midRef;
        sharpOp = 1 - t;
        midOp = Math.max(t, glowFactor * 0.14);
        deepOp = 0;
      } else {
        const t = Math.min(1, (effBlur - midRef) / Math.max(0.01, deepRef - midRef));
        sharpOp = 0;
        midOp = 1 - t;
        deepOp = t;
      }

      const sharpQ = Math.round(sharpOp * 200) / 200;
      const midQ = Math.round(midOp * 200) / 200;
      const deepQ = Math.round(deepOp * 200) / 200;

      if (st.lastDomSharpOp !== sharpQ) {
        lineEl.style.opacity = String(sharpQ);
        st.lastDomSharpOp = sharpQ;
      }
      if (st.lastDomBlurOp !== midQ) {
        blurEl.style.opacity = String(midQ);
        st.lastDomBlurOp = midQ;
      }
      if (deepEl && st.lastDomDeepOp !== deepQ) {
        deepEl.style.opacity = String(deepQ);
        st.lastDomDeepOp = deepQ;
      }
    }
    st.lastDomBlur = 0;
  }

  function cacheWordSpansForLine(idx, force = false) {
    if (!force && idx === state.cachedWordLineIdx && state.activeWordSpans.length > 0) {
      return;
    }
    if (state.lastRenderedWordIdx >= 0 && idx === state.cachedWordLineIdx && force) {
      recordDebug('wordProgressResets', 1);
    }
    state.activeWordSpans = [];
    state.lastRenderedWordIdx = -1;
    state.lastRenderedWordPct = -1;
    state.cachedWordLineIdx = idx;
    const card = idx >= 0 ? state.cards[idx] : null;
    if (card && getSettings().isWordSyncEnabled()) {
      state.activeWordSpans = Array.from(card.querySelectorAll('.lrc-word'));
    }
  }

  function applyWordProgress(activeWordIdx, wordFillPct, instant) {
    if (!state.activeWordSpans.length) return;
    if (activeWordIdx === state.lastRenderedWordIdx && wordFillPct === state.lastRenderedWordPct) return;
    if (
      !instant &&
      activeWordIdx === state.lastRenderedWordIdx &&
      state.lastRenderedWordPct >= 0 &&
      wordFillPct < state.lastRenderedWordPct &&
      (state.lastRenderedWordPct - wordFillPct) <= 10
    ) {
      return;
    }

    if (activeWordIdx >= 0 && state.activeWordSpans[activeWordIdx]) {
      state.activeWordSpans[activeWordIdx].style.setProperty('--w-prog', `${wordFillPct}%`);
    }

    if (activeWordIdx !== state.lastRenderedWordIdx) {
      for (let wi = 0; wi < state.activeWordSpans.length; wi++) {
        const span = state.activeWordSpans[wi];
        const isSung = wi < activeWordIdx;
        const isAct = wi === activeWordIdx;
        if (span.classList.contains('sung') !== isSung) span.classList.toggle('sung', isSung);
        if (span.classList.contains('active-word') !== isAct) span.classList.toggle('active-word', isAct);
        if (!isAct && activeWordIdx < 0) span.style.setProperty('--w-prog', '0%');
      }
      state.lastRenderedWordIdx = activeWordIdx;
    }

    state.lastRenderedWordPct = wordFillPct;
  }

  function applyTranslatedText(idx, text, markGlobalDirty = true) {
    const card = state.cards[idx];
    if (!card) return;
    const sub = card._lrcSubEl || card.querySelector('.lrc-sub-trans');
    if (!sub) return;
    if (sub.textContent === text && sub.classList.contains('visible')) return;
    if (sub.textContent !== text) sub.textContent = text;
    sub.classList.add('visible');
    const track = dom.track;
    const isMounted = !!(track && card.parentNode === track);
    if (isMounted) {
      if (markGlobalDirty) state.metricsDirty = true;
    } else if (state.metrics[idx] && !state.metrics[idx].measured) {
      state.metrics[idx].height = estimateUnmountedCardHeight(idx, getSettings().getFontSize(), state.vpWidth || 320);
    }
  }

  function hideAllTranslations() {
    for (let i = 0; i < state.cards.length; i++) {
      const card = state.cards[i];
      const sub = card ? (card._lrcSubEl || card.querySelector('.lrc-sub-trans')) : null;
      if (sub) sub.classList.remove('visible');
    }
    state.metricsDirty = true;
  }

  /* -------- Half-Vinyl Peek & Marquee Overlay -------- */
  function resetPeekMarquee(marqueeEl, cloneEl) {
    if (!marqueeEl) return;
    marqueeEl.classList.remove('is-marquee', 'has-marquee');
    marqueeEl.style.removeProperty('--peek-marquee-shift');
    marqueeEl.style.removeProperty('--peek-marquee-dur');
    if (cloneEl && cloneEl.textContent !== '') cloneEl.textContent = '';
  }

  function refreshPeekMarquee() {
    const trackEl = getEl('peekTrack', 'hv-lyric-peek-track') ||
      (typeof document !== 'undefined' ? document.querySelector('#hv-lyric-peek .hv-lyric-peek-track') : null);
    dom.peekTrack = trackEl;
    const textEl = getEl('peekText', 'hv-lyric-peek-text');
    const marqueeEl = getEl('peekMarquee', 'hv-lyric-peek-marquee');
    const primaryEl = getEl('peekPrimary', 'hv-lyric-peek-primary');
    const cloneEl = getEl('peekClone', 'hv-lyric-peek-clone');
    if (!marqueeEl || !primaryEl || !trackEl) return false;

    if (!isHalfVinylPeekVisible()) {
      resetPeekMarquee(marqueeEl, cloneEl);
      return false;
    }

    const rawText = (textEl && typeof textEl.dataset?.rawText === 'string')
      ? textEl.dataset.rawText
      : (primaryEl.textContent || '');
    if (!rawText) {
      resetPeekMarquee(marqueeEl, cloneEl);
      return false;
    }
    if (primaryEl.textContent !== rawText) primaryEl.textContent = rawText;

    const perfCfg = getSettings().getPerfConfig();
    if (perfCfg.reducedMotion || document.hidden) {
      resetPeekMarquee(marqueeEl, cloneEl);
      return false;
    }

    const trackWidth = trackEl.clientWidth || 0;
    const primaryWidth = Math.max(primaryEl.scrollWidth || 0, primaryEl.offsetWidth || 0);
    if (trackWidth <= 0 || primaryWidth <= trackWidth + 2) {
      resetPeekMarquee(marqueeEl, cloneEl);
      return false;
    }

    const shiftPx = Math.ceil(primaryWidth + 48);
    const durSec = Math.max(7.5, Math.min(28, (shiftPx / 26) / 0.66));
    if (cloneEl && cloneEl.textContent !== rawText) cloneEl.textContent = rawText;
    marqueeEl.style.setProperty('--peek-marquee-shift', shiftPx + 'px');
    marqueeEl.style.setProperty('--peek-marquee-dur', durSec.toFixed(2) + 's');
    if (!marqueeEl.classList.contains('is-marquee')) {
      marqueeEl.classList.add('is-marquee', 'has-marquee');
    }
    return true;
  }

  function setPeekState(txt, nextTxt = '') {
    const el = getEl('peekText', 'hv-lyric-peek-text');
    const marqueeEl = getEl('peekMarquee', 'hv-lyric-peek-marquee');
    const primaryEl = getEl('peekPrimary', 'hv-lyric-peek-primary');
    const cloneEl = getEl('peekClone', 'hv-lyric-peek-clone');
    const nextEl = getEl('peekNext', 'hv-lyric-peek-next');
    const ghostEl = getEl('peekGhost', 'hv-lyric-peek-ghost');
    const curStr = String(txt || '');
    const nxtStr = String(nextTxt || '');

    if (nextEl && nextEl.textContent !== nxtStr) {
      nextEl.textContent = nxtStr;
      nextEl.style.display = nxtStr ? '' : 'none';
    }
    if (!el) return;

    const prevStr = (el.dataset && typeof el.dataset.rawText === 'string')
      ? el.dataset.rawText
      : (primaryEl ? (primaryEl.textContent || '') : (el.textContent || ''));
    if (prevStr === curStr) return;

    if (el.dataset) el.dataset.rawText = curStr;
    resetPeekMarquee(marqueeEl, cloneEl);
    if (primaryEl) primaryEl.textContent = curStr;
    else el.textContent = curStr;

    const inSystemPip = document.body.classList.contains('yms-in-pip');
    const isVisible = isHalfVinylPeekVisible();
    if (!inSystemPip && !isVisible) return;

    if (peekGhostTimer !== null) {
      clearTimeout(peekGhostTimer);
      peekGhostTimer = null;
    }

    const perfCfg = getSettings().getPerfConfig();
    el.classList.remove('lyric-enter', 'lyric-enter-alt');
    if (nextEl) nextEl.classList.remove('lyric-enter', 'lyric-enter-alt');
    if (ghostEl) {
      ghostEl.classList.remove('lyric-leave', 'lyric-leave-alt');
      ghostEl.textContent = '';
    }

    if (!perfCfg.reducedMotion && !document.hidden) {
      peekEnterAltToggle = !peekEnterAltToggle;
      const enterCls = peekEnterAltToggle ? 'lyric-enter' : 'lyric-enter-alt';
      const leaveCls = peekEnterAltToggle ? 'lyric-leave' : 'lyric-leave-alt';
      if (ghostEl && isVisible && prevStr && prevStr !== curStr) ghostEl.textContent = prevStr;
      el.classList.add(enterCls);
      if (nextEl && nxtStr) nextEl.classList.add(enterCls);
      if (ghostEl && isVisible && ghostEl.textContent) {
        ghostEl.classList.add(leaveCls);
        peekGhostTimer = setTimeout(() => {
          peekGhostTimer = null;
          ghostEl.classList.remove('lyric-leave', 'lyric-leave-alt');
          ghostEl.textContent = '';
        }, 540);
      }
    }

    if (isVisible) refreshPeekMarquee();
  }

  /* -------- YouTube Player Below-Video Lyrics Overlay -------- */
  function updateYouTubeLyricsDOM(stateObj = null, opts = {}) {
    const wrapEl = getEl('ytWrap', 'yt-player-lyrics');
    const curEl = getEl('ytCur', 'yt-lrc-current');
    if (!wrapEl || !curEl) return;

    const body = (typeof document !== 'undefined') ? document.body : null;
    const isYtSource = !!(body && body.classList.contains('source-youtube'));
    const playerTab = getEl('playerTab', 'tab-player');
    const isHalfVinyl = !!(playerTab && playerTab.classList.contains('layout-half-vinyl')) || root.playerLayout === 'half-vinyl';
    const inSystemPip = !!(body && body.classList.contains('yms-in-pip'));
    const onPlayer = !!(body && body.classList.contains('on-player-tab'));

    const shouldEnable = isYtSource && !isHalfVinyl && !inSystemPip;
    const nextAriaHidden = shouldEnable ? 'false' : 'true';
    if (wrapEl.getAttribute('aria-hidden') !== nextAriaHidden) {
      wrapEl.setAttribute('aria-hidden', nextAriaHidden);
    }
    if (!shouldEnable) return;

    const resolved = stateObj || getCore().resolveYouTubeLyricsState();
    const curTxt = String(resolved.current || '');
    const isEmpty = !!resolved.isEmpty;

    const curChanged = lastYtRenderState.current !== curTxt;
    const emptyChanged = lastYtRenderState.empty !== isEmpty;
    if (!curChanged && !emptyChanged) return;

    lastYtRenderState.state = resolved.state || '';
    lastYtRenderState.current = curTxt;
    lastYtRenderState.empty = isEmpty;

    if (emptyChanged || curEl.classList.contains('is-empty-state') !== isEmpty) {
      curEl.classList.toggle('is-empty-state', isEmpty);
    }
    if (curEl.textContent !== curTxt) curEl.textContent = curTxt;

    const perfCfg = getSettings().getPerfConfig();
    const allowAnimate = !opts.instant && !perfCfg.reducedMotion && onPlayer && !document.hidden && resolved.state === 'active' && !isEmpty && curChanged;
    if (allowAnimate) {
      ytSwapAltToggle = !ytSwapAltToggle;
      curEl.classList.remove('yt-lrc-swap', 'yt-lrc-swap-alt');
      curEl.classList.add(ytSwapAltToggle ? 'yt-lrc-swap' : 'yt-lrc-swap-alt');
    } else {
      curEl.classList.remove('yt-lrc-swap', 'yt-lrc-swap-alt');
    }
  }

  function cleanupOverlays() {
    if (peekGhostTimer !== null) {
      clearTimeout(peekGhostTimer);
      peekGhostTimer = null;
    }
    lastYtRenderState = { state: '', current: '\u0000', empty: null };
  }

  function cleanupDOMRefs() {
    cleanupOverlays();
    recycleCurrentCards();
    cardPool.length = 0;
    Object.keys(dom).forEach((k) => { dom[k] = null; });
    state.metrics = [];
    state.lineTops = [];
    state.windowStart = 0;
    state.windowEnd = -1;
    state.isWindowed = false;
    state.metricsDirty = true;
    state.lineTopsDirty = true;
    state.lastDomTrackY = NaN;
  }

  root.YMSLyricRenderer = {
    dom,
    state,
    getEl,
    bindContainers,
    isLyricsTabActive,
    isHalfVinylPeekVisible,
    ensureCard,
    showMessage,
    clearTrackForRender,
    estimateUnmountedCardHeight,
    measureMetrics,
    computeLineTops,
    computeTargetTrackY,
    syncMountedWindow,
    applyTrackTransform,
    applyCardTop,
    applyCardVisualState,
    cacheWordSpansForLine,
    applyWordProgress,
    applyTranslatedText,
    hideAllTranslations,
    refreshPeekMarquee,
    setPeekState,
    updateYouTubeLyricsDOM,
    cleanupOverlays,
    cleanupDOMRefs
  };
})(typeof window !== 'undefined' ? window : globalThis);
