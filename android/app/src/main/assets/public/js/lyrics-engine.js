/* ==========================================================================
   YMS Lyrics Engine — Modular Facade & Orchestrator
   Architecture:
     - YMSLyricSettings   (/js/lyrics/lyric-settings.js)   Persisted prefs & perf config
     - YMSLyricAppearance (/js/lyrics/lyric-appearance.js) Typography, glow, blur, CSS vars, YT overlay UI
     - YMSLyricCore       (/js/lyrics/lyric-core.js)       Parsing, binary sync, tokens, fetch, translate
     - YMSLyricRenderer   (/js/lyrics/lyric-renderer.js)   Card pool, virtual transform stack, GPU blur stability
     - YMSLyricAnimation  (/js/lyrics/lyric-animation.js)  Single unified rAF loop, spring/wave physics, scrubbing
   Preserves 100% of existing public APIs, globals, storage keys, and bridges.
   ========================================================================== */
'use strict';

function _getLyricModules() {
  return {
    settings: window.YMSLyricSettings,
    appearance: window.YMSLyricAppearance,
    core: window.YMSLyricCore,
    renderer: window.YMSLyricRenderer,
    animation: window.YMSLyricAnimation
  };
}

function parseLyricsText(text) {
  return window.YMSLyricCore.parseLyricsText(text);
}

function findActiveLyricIndex(effectiveTime) {
  return window.YMSLyricCore.findActiveLineIndex(effectiveTime);
}

async function fetchLyrics(song, targetToken) {
  return window.YMSLyricCore.fetchLyrics(song, targetToken);
}

async function translateLyricsToVietnamese(targetToken) {
  return window.YMSLyricCore.translateLyricsToVietnamese(targetToken);
}

function renderLyricsView(data, activeToken) {
  const { settings, core, renderer, animation } = _getLyricModules();
  const safeToken = (typeof activeToken === 'number') ? activeToken : settings.getPlaybackToken();
  if (safeToken !== settings.getPlaybackToken()) return;

  core.clearInFlightLoadGuard();
  window.ymsLyricsOwnerToken = safeToken;
  window.ymsLyricsLoadState = (Array.isArray(data) && data.length > 0) ? 'ready' : 'empty';
  if (window.YMSFloatingPiP && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged(window.ymsLyricsLoadState);
  }

  if (!document.getElementById('lyrics-track')) return;
  animation.initController();
  animation.resetController();
  core.setLastActiveIdx(-1);
  animation.markViewSyncDirty(false);
  animation.markNeedsInitialLayout(false);

  if (!Array.isArray(data) || !data.length) {
    const isOnline = (typeof navigator === 'undefined') ? true : navigator.onLine;
    const msg = isOnline ? 'Không tìm thấy lời cho bài hát này' : 'Ngoại tuyến — Chưa có lời được lưu sẵn';
    renderer.showMessage(msg);
    renderer.setPeekState(msg, '');
    renderer.updateYouTubeLyricsDOM({ state: 'empty', current: 'Chưa có lời bài hát', isEmpty: true }, { instant: true });
    return;
  }

  const peek = core.resolvePeekTexts(data, -1);
  renderer.setPeekState(peek.current, peek.next);
  renderer.updateYouTubeLyricsDOM(null, { instant: true });

  const allowWordMode = settings.isWordSyncEnabled();
  const track = renderer.clearTrackForRender(data.length, allowWordMode);
  if (!track) return;

  const perf = settings.getPerfConfig();
  const useWindowing = data.length > (perf.windowRadius * 2 + 8);
  const startActiveIdx = useWindowing
    ? Math.max(0, core.findActiveLineIndex(core.getPlaybackSnapshot().currentTime + settings.getOffset(), data))
    : 0;
  const initialStart = useWindowing ? Math.max(0, startActiveIdx - perf.windowRadius) : 0;
  const initialEnd = useWindowing ? Math.min(data.length - 1, startActiveIdx + perf.windowRadius) : (data.length - 1);

  const frag = document.createDocumentFragment();
  for (let i = initialStart; i <= initialEnd; i++) {
    const card = renderer.ensureCard(i);
    if (card) frag.appendChild(card);
  }
  track.appendChild(frag);
  renderer.state.isWindowed = useWindowing;
  renderer.state.windowStart = initialStart;
  renderer.state.windowEnd = initialEnd;
  renderer.state.metricsDirty = true;
  renderer.state.lineTopsDirty = true;
  animation.markNeedsInitialLayout(true);

  const vp = renderer.getEl('viewport', 'lyrics-view');
  syncLyricsRealTime(true);
  if (vp && vp.clientHeight > 0) {
    if (settings.isTranslateEnabled()) translateLyricsToVietnamese(safeToken);
  } else if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (safeToken !== settings.getPlaybackToken()) return;
      if (settings.isTranslateEnabled()) translateLyricsToVietnamese(safeToken);
    });
  }
}

function syncLyricsRealTime(instantScroll = false, frameNow = 0) {
  window.YMSLyricAnimation.syncRealTime(!!instantScroll, frameNow);
}

function resumeAutoScroll(instant = false, targetIdxOverride = null) {
  window.YMSLyricAnimation.resumeAutoScroll(!!instant, targetIdxOverride);
}

function reflowVirtualStack(instant = true) {
  window.YMSLyricAnimation.reflow(!!instant);
}

function resetLyricScrollController() {
  window.YMSLyricAnimation.resetController();
}

function ensurePlaybackSyncLoop() {
  window.YMSLyricAnimation.ensureSyncLoop();
}

function stopPlaybackSyncLoop() {
  window.YMSLyricAnimation.stopSyncLoop();
}

function onLyricsTabDeactivated() {
  window.YMSLyricAnimation.onTabDeactivated();
}

function cleanupLyricsEngine() {
  window.YMSLyricCore.abortActiveLoads();
  window.YMSLyricAnimation.cleanup();
}

/* -------- Overlay APIs -------- */
function setPeekLyricState(txt, nextTxt = '') {
  window.YMSLyricRenderer.setPeekState(txt, nextTxt);
}

function setPeekLyricText(txt) {
  window.YMSLyricRenderer.setPeekState(txt, '');
}

function refreshPeekLyricMarquee() {
  return window.YMSLyricRenderer.refreshPeekMarquee();
}

function refreshYouTubePlayerLyrics(instant = true) {
  window.YMSLyricRenderer.updateYouTubeLyricsDOM(null, { instant: !!instant });
}

/* -------- Appearance & Settings APIs -------- */
function applyYouTubeLyricsStyleUI() {
  window.YMSLyricAppearance.applyYouTubeStyleUI();
}

function setYouTubeLyricsAlign(align, skipPersist = false) {
  const { changed } = window.YMSLyricSettings.setYouTubeAlign(align, { skipPersist });
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function setYouTubeLyricsOffsetX(val, skipPersist = false) {
  const { changed } = window.YMSLyricSettings.setYouTubeOffsetX(val, { skipPersist });
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function setYouTubeLyricsOffsetY(val, skipPersist = false) {
  const { changed } = window.YMSLyricSettings.setYouTubeOffsetY(val, { skipPersist });
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function setYouTubeLyricsFontSize(val, skipPersist = false) {
  const { changed } = window.YMSLyricSettings.setYouTubeFontSize(val, { skipPersist });
  applyYouTubeLyricsStyleUI();
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function updateTranslationButtonsUI() {
  window.YMSLyricAppearance.applyTranslationButtonsUI();
}

function setAutoTranslate(enabled) {
  const { settings, core, renderer, animation } = _getLyricModules();
  settings.setTranslateEnabled(enabled);
  updateTranslationButtonsUI();
  if (settings.isTranslateEnabled()) {
    translateLyricsToVietnamese(settings.getPlaybackToken());
  } else {
    if (window.activeTranslateAbortCtrl) {
      try { window.activeTranslateAbortCtrl.abort(); } catch (e) {}
      window.activeTranslateAbortCtrl = null;
    }
    renderer.hideAllTranslations();
    animation.markViewSyncDirty(true);
    const vp = renderer.getEl('viewport', 'lyrics-view');
    if (vp && vp.clientHeight > 0) reflowVirtualStack(true);
    else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => reflowVirtualStack(true));
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function toggleTranslation() {
  setAutoTranslate(!window.YMSLyricSettings.isTranslateEnabled());
  if (typeof showToast === 'function') {
    showToast(window.YMSLyricSettings.isTranslateEnabled() ? 'Đã bật dịch lời tiếng Việt' : 'Đã tắt dịch lời');
  }
}

function updateWordSyncButtonsUI() {
  window.YMSLyricAppearance.applyWordSyncButtonsUI();
}

function toggleWordByWordSync(enabled) {
  const { settings } = _getLyricModules();
  settings.setWordSyncEnabled(enabled);
  updateWordSyncButtonsUI();
  const data = settings.getLyricsData();
  if (data.length > 0) renderLyricsView(data, settings.getPlaybackToken());
  if (typeof showToast === 'function') {
    showToast(settings.isWordSyncEnabled() ? 'Đã bật đồng bộ từng từ (Word-by-Word)' : 'Đã chuyển sang đồng bộ theo câu');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function applySpotifyLyricStyleUI(enabled) {
  window.YMSLyricAppearance.applySpotifyModeUI(enabled);
}

function toggleLyricAnim(enabled) {
  const { settings, renderer, animation } = _getLyricModules();
  settings.setSpotifyMode(enabled);
  applySpotifyLyricStyleUI(settings.isSpotifyMode());
  renderer.state.metricsDirty = true;
  const vp = renderer.getEl('viewport', 'lyrics-view');
  if (vp && vp.clientHeight > 0) {
    resumeAutoScroll(true);
    if (settings.isWordSyncEnabled()) syncLyricsRealTime(true);
  } else {
    animation.markViewSyncDirty(true);
  }
  if (typeof showToast === 'function') {
    showToast(settings.isSpotifyMode() ? 'Đã bật chế độ Spotify Lyric' : 'Đã chuyển sang lời nhạc thường');
  }
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  if (typeof vibrate === 'function') vibrate();
}

function updateFontSizeDisplay() {
  window.YMSLyricAppearance.applyFontSizeUI();
}

function changeFontSize(delta) {
  const { settings, renderer, animation } = _getLyricModules();
  const { changed } = settings.setFontSize(settings.getFontSize() + delta);
  if (!changed) return;
  updateFontSizeDisplay();
  renderer.state.metricsDirty = true;
  animation.markViewSyncDirty(true);
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  const vp = renderer.getEl('viewport', 'lyrics-view');
  if (vp && vp.clientHeight > 0) reflowVirtualStack(true);
  if (typeof vibrate === 'function') vibrate();
}

function adjustOffset(val) {
  const { settings, core, appearance } = _getLyricModules();
  settings.setOffset(settings.getOffset() + val);
  appearance.applyOffsetUI();
  core.requestBypassHysteresis();
  syncLyricsRealTime(false);
  if (window.YMSFloatingPiP && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('offset');
  }
  if (typeof vibrate === 'function') vibrate();
}

function resetOffset() {
  const { settings, core, appearance } = _getLyricModules();
  settings.setOffset(0);
  appearance.applyOffsetUI();
  core.requestBypassHysteresis();
  syncLyricsRealTime(false);
  if (window.YMSFloatingPiP && typeof window.YMSFloatingPiP.notifyLyricsStateChanged === 'function') {
    window.YMSFloatingPiP.notifyLyricsStateChanged('offset');
  }
  if (typeof vibrate === 'function') vibrate();
}

function applyLyricAnimSpeedUI(speed) {
  window.YMSLyricAppearance.applyAnimSpeedUI(speed);
}

function setLyricAnimSpeed(val, skipPersist) {
  const { changed, value } = window.YMSLyricSettings.setAnimSpeed(val, { skipPersist: !!skipPersist });
  applyLyricAnimSpeedUI(value);
  if (!skipPersist && changed && typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshSummaries === 'function') {
    YMSSettings.refreshSummaries();
  }
  if (!skipPersist && changed && typeof vibrate === 'function') vibrate();
}

function initLyricsEngine() {
  const { appearance, renderer, animation } = _getLyricModules();
  animation.initController();
  appearance.applyAll();
  renderer.refreshPeekMarquee();
  renderer.updateYouTubeLyricsDOM(null, { instant: true });
  animation.ensureSyncLoop();
}

/* -------- Public Namespace & Legacy Global Exports -------- */
window.YMSLyrics = {
  get settings() { return window.YMSLyricSettings; },
  get appearance() { return window.YMSLyricAppearance; },
  get core() { return window.YMSLyricCore; },
  get renderer() { return window.YMSLyricRenderer; },
  get animation() { return window.YMSLyricAnimation; },
  init: initLyricsEngine,
  cleanup: cleanupLyricsEngine,
  onTabDeactivated: onLyricsTabDeactivated,
  fetchLyrics,
  renderLyricsView,
  syncRealTime: syncLyricsRealTime,
  resumeAutoScroll,
  reflow: reflowVirtualStack,
  setDebug: (enabled) => window.YMSLyricAnimation.setDebug(!!enabled),
  getDebugStats: () => window.YMSLyricAnimation.getDebugStats(),
  resetDebugStats: () => window.YMSLyricAnimation.resetDebugStats()
};

window.initLyricsEngine = initLyricsEngine;
window.cleanupLyricsEngine = cleanupLyricsEngine;
window.onLyricsTabDeactivated = onLyricsTabDeactivated;
window.fetchLyrics = fetchLyrics;
window.renderLyricsView = renderLyricsView;
window.translateLyricsToVietnamese = translateLyricsToVietnamese;
window.parseLyricsText = parseLyricsText;
window.findActiveLyricIndex = findActiveLyricIndex;
window.toggleWordByWordSync = toggleWordByWordSync;
window.toggleLyricAnim = toggleLyricAnim;
window.applySpotifyLyricStyleUI = applySpotifyLyricStyleUI;
window.toggleTranslation = toggleTranslation;
window.setAutoTranslate = setAutoTranslate;
window.changeFontSize = changeFontSize;
window.updateFontSizeDisplay = updateFontSizeDisplay;
window.adjustOffset = adjustOffset;
window.resetOffset = resetOffset;
window.setLyricAnimSpeed = setLyricAnimSpeed;
window.applyLyricAnimSpeedUI = applyLyricAnimSpeedUI;
window.setPeekLyricState = setPeekLyricState;
window.setPeekLyricText = setPeekLyricText;
window.refreshPeekLyricMarquee = refreshPeekLyricMarquee;
window.refreshYouTubePlayerLyrics = refreshYouTubePlayerLyrics;
window.applyYouTubeLyricsStyleUI = applyYouTubeLyricsStyleUI;
window.setYouTubeLyricsAlign = setYouTubeLyricsAlign;
window.setYouTubeLyricsOffsetX = setYouTubeLyricsOffsetX;
window.setYouTubeLyricsOffsetY = setYouTubeLyricsOffsetY;
window.setYouTubeLyricsFontSize = setYouTubeLyricsFontSize;
window.syncLyricsRealTime = syncLyricsRealTime;
window.resumeAutoScroll = resumeAutoScroll;
window.reflowVirtualStack = reflowVirtualStack;
window.resetLyricScrollController = resetLyricScrollController;
window.ensurePlaybackSyncLoop = ensurePlaybackSyncLoop;
window.stopPlaybackSyncLoop = stopPlaybackSyncLoop;
window.isPlaybackSyncLoopRunning = () => window.YMSLyricAnimation.isSyncLoopRunning();
