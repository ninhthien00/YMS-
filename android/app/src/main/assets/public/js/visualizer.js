/* ==========================================================================
   YMS Web Audio 10-Band Filter Graph & Visualizer Canvas Engine
   - Renders Liquid Wave, Spectrum Bars & Dual Waveform at 60/120fps
   - Synced dynamically with Artwork Palette (primary / secondary / crest tones)
   - Suspends automatically when hidden or off the Player tab to save battery
   ========================================================================== */
'use strict';

let audioCtx = null;
let analyser = null;
let dataArray = null;
let bufferLength = 0;
let eqBands = [];
let visualizerRunning = false;
let vizRafId = null;
const VIZ_WAVE_H = 124;
let vizCssWidth = typeof window !== 'undefined' ? window.innerWidth : 360;
let vizCssHeight = 196;
let vizBackingW = 0;
let vizBackingH = 0;
let canvas = null;
let canvasCtx = null;

const VIZ_LIQUID_SEGMENTS = 44;
const vizBackPts = Array.from({ length: VIZ_LIQUID_SEGMENTS + 1 }, () => ({ x: 0, y: 0 }));
const vizMidPts = Array.from({ length: VIZ_LIQUID_SEGMENTS + 1 }, () => ({ x: 0, y: 0 }));
const vizFrontPts = Array.from({ length: VIZ_LIQUID_SEGMENTS + 1 }, () => ({ x: 0, y: 0 }));
const vizWavePts = Array.from({ length: 64 }, () => ({ x: 0, y: 0 }));
const vizEchoPts = Array.from({ length: 64 }, () => ({ x: 0, y: 0 }));
const vizExpDecay = new Float32Array(128);
for (let _i = 0; _i < 128; _i++) vizExpDecay[_i] = Math.exp(-_i / 36);
let _vizLiquidTrigSeg = -1;
let _vizLiquidU = null;
let _vizLiquidBell = null;
let _vizLiquidTaper = null;
let _vizLiquidDist = null;
function ensureVizLiquidTrig(segments) {
  if (_vizLiquidTrigSeg === segments && _vizLiquidU) return;
  _vizLiquidTrigSeg = segments;
  const len = segments + 1;
  _vizLiquidU = new Float32Array(len);
  _vizLiquidBell = new Float32Array(len);
  _vizLiquidTaper = new Float32Array(len);
  _vizLiquidDist = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const u = i / segments;
    const bell = Math.sin(u * Math.PI);
    _vizLiquidU[i] = u;
    _vizLiquidBell[i] = bell;
    _vizLiquidTaper[i] = 0.35 + 0.65 * bell;
    _vizLiquidDist[i] = Math.abs(u - 0.5) * 2;
  }
}
let lastVizIdleDrawTs = 0;
let lastVizDrawTs = 0;
let vizFrameSkipToggle = false;
let vizSmoothDt = 0.0167;
let cachedSongListForEq = null;
let cachedTabLyricsEl = null;

const DEFAULT_VIZ_PERF = {
  tier: 'high',
  enabled: true,
  allowComplex: true,
  idleEnabled: true,
  fps: 60,
  dprCap: 2.25,
  liquidSegments: VIZ_LIQUID_SEGMENTS,
  barCount: 48,
  wavePoints: 64
};

function getVizPerf() {
  const perf = (typeof window !== 'undefined' && window.YMSPerf && typeof window.YMSPerf.getProfile === 'function')
    ? window.YMSPerf.getProfile()
    : null;
  if (!perf) return DEFAULT_VIZ_PERF;
  return {
    tier: perf.tier || 'high',
    enabled: perf.visualizerEnabled !== false,
    allowComplex: perf.visualizerAllowComplex !== false,
    idleEnabled: perf.visualizerIdleEnabled !== false,
    batterySaver: !!perf.batterySaver,
    reducedMotion: !!perf.reducedMotion,
    fps: Number(perf.visualizerFps) || 60,
    dprCap: Number(perf.visualizerDprCap) || 2.25,
    liquidSegments: Math.min(VIZ_LIQUID_SEGMENTS, Math.max(8, Number(perf.visualizerLiquidSegments) || VIZ_LIQUID_SEGMENTS)),
    barCount: Math.min(48, Math.max(12, Number(perf.visualizerBarCount) || 48)),
    wavePoints: Math.min(64, Math.max(16, Number(perf.visualizerWavePoints) || 64))
  };
}

const vizToneCache = {
  key: '',
  p: [108, 114, 134],
  s: [64, 72, 92],
  hl: [132, 138, 158]
};

const vizGradCache = {
  liquidKey: '', grad1: null, grad2: null, grad3: null,
  stroke1: '', stroke2: '', stroke3: '',
  barsKey: '', barGrad: null,
  waveKey: '', waveGrad: null, waveStrokeEcho: '', waveStrokeMain: ''
};

let artworkPalette = {
  primary: [122, 130, 150],
  secondary: [74, 82, 102]
};

const fluidState = {
  phase1: 0,
  phase2: 1.7,
  phase3: 3.4,
  smoothBass: 0,
  smoothMid: 0,
  smoothTreble: 0,
  prevBass: 0,
  bassImpulse: 0,
  activityMix: 0,
  curPrimary: [108, 114, 134],
  curSecondary: [64, 72, 92],
  smoothBars: new Float32Array(64)
};
let lastVizTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
const ytVizFallbackBins = new Uint8Array(128);

function isYouTubePlaybackActiveSafe() {
  try {
    return typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.isYouTubePlaying();
  } catch (e) {
    return false;
  }
}

function isNativeLocalPlaybackActiveSafe() {
  try {
    const src = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getActiveSource === 'function')
      ? UnifiedPlaybackController.getActiveSource()
      : 'local';
    return src !== 'youtube' &&
      typeof window !== 'undefined' &&
      !!(window.NativeAudioBridgeState && window.NativeAudioBridgeState.usingNative && window.NativeAudioBridgeState.isPlaying);
  } catch (e) {
    return false;
  }
}

function isVisualizerPlaybackActive() {
  const isYtPlaying = isYouTubePlaybackActiveSafe();
  const isNativeLocalPlaying = isNativeLocalPlaybackActiveSafe();
  const isLocalPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused && analyser && dataArray);
  return isLocalPlaying || isNativeLocalPlaying || isYtPlaying;
}

function shouldRunVisualizer() {
  const vp = getVizPerf();
  if (!vp.enabled || !canvasCtx || document.hidden || !document.body.classList.contains('on-player-tab') || document.body.classList.contains('yms-in-pip')) return false;
  if (!vp.allowComplex && (visualizerStyle === 'liquid' || visualizerStyle === 'waveform')) return false;
  if (isVisualizerPlaybackActive()) return true;
  if (vp.reducedMotion) return false;
  if (visualizerStyle === 'liquid') return true;
  return vp.idleEnabled && fluidState.activityMix >= 0.01;
}

function stopVisualizerLoop(clearCanvas = false) {
  if (vizRafId !== null) {
    cancelAnimationFrame(vizRafId);
    vizRafId = null;
  }
  visualizerRunning = false;
  lastVizDrawTs = 0;
  if (clearCanvas && canvasCtx) {
    canvasCtx.clearRect(0, 0, vizCssWidth, vizCssHeight);
  }
}

function resizeCanvas() {
  if (!canvas || !canvasCtx) return;
  const vp = getVizPerf();
  const isLiquid = visualizerStyle === 'liquid';
  // Canvas uses filter: blur(1.4px), so matching DPR saves 36-70% GPU fill-rate on phones with identical look.
  const effectiveDprCap = isLiquid
    ? 1.0
    : Math.min(vp.dprCap, 1.5);
  const dpr = Math.min(window.devicePixelRatio || 1, effectiveDprCap);
  vizCssWidth = window.innerWidth;
  const renderedH = Math.round((canvas.getBoundingClientRect && canvas.getBoundingClientRect().height) || 0);
  vizCssHeight = renderedH > 80 ? renderedH : 196;
  const nextW = Math.max(1, Math.floor(vizCssWidth * dpr));
  const nextH = Math.max(1, Math.floor(vizCssHeight * dpr));
  if (nextW !== vizBackingW || nextH !== vizBackingH) {
    vizBackingW = nextW;
    vizBackingH = nextH;
    canvas.width = nextW;
    canvas.height = nextH;
    vizGradCache.liquidKey = '';
    vizGradCache.barsKey = '';
    vizGradCache.waveKey = '';
  }
  canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  canvasCtx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in canvasCtx) {
    canvasCtx.imageSmoothingQuality = isLiquid ? 'medium' : (vp.tier === 'low' ? 'medium' : 'high');
  }

  if (!cachedTabLyricsEl) cachedTabLyricsEl = document.getElementById('tab-lyrics');
  if (cachedTabLyricsEl?.classList.contains('active') && typeof resumeAutoScroll === 'function') {
    resumeAutoScroll(true);
  }
  if (typeof updateYouTubeDockGeometry === 'function') updateYouTubeDockGeometry();
  if (shouldRunVisualizer()) startVisualizerLoop();
  else stopVisualizerLoop(true);
}

let audioCtxResumeHooksBound = false;

function ensureAudioContextResumed() {
  if (!audioCtx || typeof audioCtx.resume !== 'function') return;
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
}

function bindAudioContextResumeHooks() {
  if (audioCtxResumeHooksBound) return;
  audioCtxResumeHooksBound = true;
  if (typeof audio !== 'undefined' && audio && typeof audio.addEventListener === 'function') {
    audio.addEventListener('play', ensureAudioContextResumed);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', ensureAudioContextResumed, { once: true, passive: true });
  }
}

function initAudioNodes() {
  if (!audio) return;
  bindAudioContextResumeHooks();
  if (audioCtx) {
    ensureAudioContextResumed();
    return;
  }
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioCtx = new AudioCtx();
    const source = audioCtx.createMediaElementSource(audio);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.78;
    bufferLength = analyser.frequencyBinCount;
    dataArray = new Uint8Array(bufferLength);

    let lastNode = source;
    eqBands = EQ_FREQS.map((freq, i) => {
      const filter = audioCtx.createBiquadFilter();
      filter.type = (i === 0) ? 'lowshelf' : (i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking');
      filter.frequency.value = freq;
      filter.Q.value = 1.4;
      filter.gain.value = eqEnabled ? (savedEqGains[i] || 0) : 0;
      lastNode.connect(filter);
      lastNode = filter;
      return filter;
    });
    lastNode.connect(analyser);
    analyser.connect(audioCtx.destination);
    ensureAudioContextResumed();
    resizeCanvas();
    if (shouldRunVisualizer()) startVisualizerLoop();
  } catch (e) {
    YMSLogger.warn('Visualizer', 'WebAudio node setup fallback', e);
  }
}

function setVisualizerStyle(style) {
  if (window.visualizerStyle === style) return;
  window.visualizerStyle = style;
  safeSetStorage('yms_viz_style', style);
  setSegmentedActive('seg-viz-style', style);
  resizeCanvas();
  if (shouldRunVisualizer()) startVisualizerLoop();
  else stopVisualizerLoop(true);
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') YMSSettings.refreshAll();
  vibrate();
}

function startVisualizerLoop() {
  if (!shouldRunVisualizer()) {
    stopVisualizerLoop(true);
    return;
  }
  if (visualizerRunning && vizRafId !== null) return;
  visualizerRunning = true;
  lastVizTs = performance.now();
  lastVizIdleDrawTs = 0;
  lastVizDrawTs = 0;
  vizFrameSkipToggle = false;
  vizSmoothDt = 0.0167;
  vizRafId = requestAnimationFrame(drawVisualizer);
}

function toModernMutedTone(rgb, role = 'primary') {
  const r = (rgb[0] ?? 132) / 255;
  const g = (rgb[1] ?? 126) / 255;
  const b = (rgb[2] ?? 166) / 255;

  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0, l = (max + min) * 0.5;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }

  const isLight = document.body.classList.contains('theme-light');
  if (role === 'secondary') {
    h = (h + 0.05) % 1;
    s = Math.min(0.30, Math.max(0.10, s * 0.58));
    l = isLight ? Math.min(0.56, Math.max(0.40, l * 0.85)) : Math.min(0.40, Math.max(0.26, l * 0.72));
  } else if (role === 'crest') {
    s = Math.min(0.26, Math.max(0.08, s * 0.52));
    l = isLight ? Math.min(0.48, Math.max(0.34, l * 0.78)) : Math.min(0.60, Math.max(0.48, l * 0.92));
  } else {
    s = Math.min(0.36, Math.max(0.14, s * 0.64));
    l = isLight ? Math.min(0.52, Math.max(0.36, l * 0.82)) : Math.min(0.50, Math.max(0.36, l * 0.84));
  }

  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const rr = hue2rgb(p, q, h + 1 / 3) * 255;
  const gg = hue2rgb(p, q, h) * 255;
  const bb = hue2rgb(p, q, h - 1 / 3) * 255;

  const slate = isLight ? [88, 94, 112] : (role === 'secondary' ? [42, 47, 62] : [56, 60, 76]);
  const mix = role === 'secondary' ? 0.28 : 0.20;
  return [
    Math.round(rr * (1 - mix) + slate[0] * mix),
    Math.round(gg * (1 - mix) + slate[1] * mix),
    Math.round(bb * (1 - mix) + slate[2] * mix)
  ];
}

function getCachedMutedTones() {
  const isLight = document.body.classList.contains('theme-light') ? 1 : 0;
  const cp = fluidState.curPrimary;
  const cs = fluidState.curSecondary;
  const key = `${isLight}:${Math.round(cp[0])},${Math.round(cp[1])},${Math.round(cp[2])}:${Math.round(cs[0])},${Math.round(cs[1])},${Math.round(cs[2])}`;
  if (vizToneCache.key !== key) {
    vizToneCache.key = key;
    vizToneCache.p = toModernMutedTone(cp, 'primary');
    vizToneCache.s = toModernMutedTone(cs, 'secondary');
    vizToneCache.hl = toModernMutedTone(cp, 'crest');
  }
  return vizToneCache;
}

function drawSmoothLiquidCurve(ctx, points, bottomY, count = points.length) {
  if (count < 2) return;
  ctx.beginPath();
  ctx.moveTo(0, bottomY);
  ctx.lineTo(points[0].x, points[0].y);
  for (let i = 0; i < count - 1; i++) {
    const xc = (points[i].x + points[i + 1].x) * 0.5;
    const yc = (points[i].y + points[i + 1].y) * 0.5;
    ctx.quadraticCurveTo(points[i].x, points[i].y, xc, yc);
  }
  const last = points[count - 1];
  ctx.lineTo(last.x, last.y);
  ctx.lineTo(last.x, bottomY);
  ctx.closePath();
}

function strokeSmoothLiquidCrest(ctx, points, count = points.length) {
  if (count < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 0; i < count - 1; i++) {
    const xc = (points[i].x + points[i + 1].x) * 0.5;
    const yc = (points[i].y + points[i + 1].y) * 0.5;
    ctx.quadraticCurveTo(points[i].x, points[i].y, xc, yc);
  }
  const last = points[count - 1];
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

function drawVisualizer(now) {
  vizRafId = null;
  const vp = getVizPerf();
  if (!vp.enabled || !canvasCtx || document.hidden || !document.body.classList.contains('on-player-tab') || document.body.classList.contains('yms-in-pip')) {
    stopVisualizerLoop(true);
    return;
  }
  if (!vp.allowComplex && (visualizerStyle === 'liquid' || visualizerStyle === 'waveform')) {
    stopVisualizerLoop(true);
    return;
  }

  const isYtPlaying = isYouTubePlaybackActiveSafe();
  const isNativeLocalPlaying = isNativeLocalPlaybackActiveSafe();
  const isLocalPlaying = !!(typeof audio !== 'undefined' && audio && !audio.paused && analyser && dataArray);
  const isPlaying = isLocalPlaying || isNativeLocalPlaying || isYtPlaying;
  const allowIdleLiquid = !vp.reducedMotion && visualizerStyle === 'liquid';

  if (!isPlaying && !allowIdleLiquid && fluidState.activityMix < 0.01) {
    stopVisualizerLoop(true);
    if (typeof window.applyDynamicBgBeatEnergy === 'function') {
      window.applyDynamicBgBeatEnergy(0, 0, 0, false);
    }
    return;
  }

  const frameNow = now || performance.now();
  // Use VSync-aligned pacing: avoid uneven 45fps throttling that causes 16ms/33ms judder on 60Hz/120Hz displays.
  const useHalfRate = (vp.tier === 'low' || vp.batterySaver) && !isPlaying;
  if (useHalfRate) {
    vizFrameSkipToggle = !vizFrameSkipToggle;
    if (vizFrameSkipToggle) {
      visualizerRunning = true;
      vizRafId = requestAnimationFrame(drawVisualizer);
      return;
    }
  } else {
    vizFrameSkipToggle = false;
  }
  lastVizIdleDrawTs = frameNow;
  lastVizDrawTs = frameNow;

  visualizerRunning = true;
  vizRafId = requestAnimationFrame(drawVisualizer);

  const rawDt = Math.min(0.05, Math.max(0.004, (frameNow - lastVizTs) / 1000));
  vizSmoothDt += (rawDt - vizSmoothDt) * 0.25;
  const dt = vizSmoothDt;
  lastVizTs = frameNow;

  const W = vizCssWidth;
  const H = vizCssHeight;
  canvasCtx.clearRect(0, 0, W, H);

  const vizData = (dataArray && bufferLength > 0) ? dataArray : ytVizFallbackBins;
  const vizLen = (dataArray && bufferLength > 0) ? bufferLength : ytVizFallbackBins.length;

  let rawBass = 0, rawMid = 0, rawTreble = 0;
  if ((isYtPlaying || isNativeLocalPlaying) && !isLocalPlaying) {
    const t = frameNow * 0.001;
    rawBass = 0.34 + 0.22 * Math.max(0, Math.sin(t * 4.2)) + 0.08 * Math.sin(t * 9.1);
    rawMid = 0.28 + 0.16 * Math.sin(t * 5.7 + 1.1);
    rawTreble = 0.22 + 0.14 * Math.cos(t * 7.9);
    for (let i = 0; i < vizLen; i++) {
      const wave = Math.sin(t * 6.0 + i * 0.24) * 0.5 + 0.5;
      const decay = i < 128 ? vizExpDecay[i] : Math.exp(-i / 36);
      vizData[i] = Math.round((0.18 + 0.48 * wave * decay) * 255);
    }
  } else if (isLocalPlaying) {
    analyser.getByteFrequencyData(dataArray);
    const bassBins = Math.min(8, bufferLength);
    for (let i = 0; i < bassBins; i++) rawBass += dataArray[i];
    rawBass = (rawBass / (bassBins * 255));

    const midStart = bassBins, midEnd = Math.min(34, bufferLength);
    for (let i = midStart; i < midEnd; i++) rawMid += dataArray[i];
    rawMid = midEnd > midStart ? (rawMid / ((midEnd - midStart) * 255)) : 0;

    const trebStart = midEnd, trebEnd = Math.min(76, bufferLength);
    for (let i = trebStart; i < trebEnd; i++) rawTreble += dataArray[i];
    rawTreble = trebEnd > trebStart ? (rawTreble / ((trebEnd - trebStart) * 255)) : 0;
  }

  const shapedBass = Math.pow(rawBass, 1.38);
  const targetActivity = isPlaying ? 1 : 0;
  const actRate = isPlaying ? 7.5 : (vp.idleEnabled ? 3.2 : 5.5);
  fluidState.activityMix += (targetActivity - fluidState.activityMix) * (1 - Math.exp(-dt * actRate));

  const bassRate = shapedBass > fluidState.smoothBass ? 18.0 : 6.5;
  fluidState.smoothBass += (shapedBass - fluidState.smoothBass) * (1 - Math.exp(-dt * bassRate));
  fluidState.smoothMid += (rawMid - fluidState.smoothMid) * (1 - Math.exp(-dt * 10.0));
  fluidState.smoothTreble += (rawTreble - fluidState.smoothTreble) * (1 - Math.exp(-dt * 14.0));

  const bassDelta = Math.max(0, shapedBass - fluidState.prevBass);
  fluidState.prevBass = shapedBass;
  if (bassDelta > 0.055 && isPlaying) {
    fluidState.bassImpulse = Math.min(1.0, fluidState.bassImpulse + bassDelta * 2.6);
  }
  fluidState.bassImpulse *= Math.exp(-dt * 4.2);

  if (typeof window.applyDynamicBgBeatEnergy === 'function') {
    window.applyDynamicBgBeatEnergy(
      fluidState.smoothBass * fluidState.activityMix,
      fluidState.smoothMid * fluidState.activityMix,
      fluidState.bassImpulse * fluidState.activityMix,
      isPlaying
    );
  }

  const tp = artworkPalette.primary;
  const ts = artworkPalette.secondary;
  const cLerp = 1 - Math.exp(-dt * 5.0);
  for (let c = 0; c < 3; c++) {
    fluidState.curPrimary[c] += (tp[c] - fluidState.curPrimary[c]) * cLerp;
    fluidState.curSecondary[c] += (ts[c] - fluidState.curSecondary[c]) * cLerp;
  }
  const tones = getCachedMutedTones();
  const [pR, pG, pB] = tones.p;
  const [sR, sG, sB] = tones.s;
  const [hlR, hlG, hlB] = tones.hl;

  const waveH = Math.min(VIZ_WAVE_H, H);
  if (visualizerStyle === 'liquid') {
    const act = fluidState.activityMix;
    const bass = fluidState.smoothBass * act;
    const mid = fluidState.smoothMid * act;
    const treb = fluidState.smoothTreble * act;
    const kick = fluidState.bassImpulse * act;

    const speedBoost = 0.28 + act * (0.65 + bass * 2.1 + mid * 0.9);
    fluidState.phase1 += dt * 1.15 * speedBoost;
    fluidState.phase2 -= dt * 1.65 * (0.3 + act * (0.7 + mid * 1.6));
    fluidState.phase3 += dt * 2.35 * (0.25 + act * (0.75 + treb * 2.2));

    const segments = vp.liquidSegments;
    ensureVizLiquidTrig(segments);
    const stepX = W / segments;
    const baseElevation = waveH * (0.20 + (1 - act) * 0.02 + bass * 0.28 + kick * 0.08);
    const idleBreath = Math.sin(fluidState.phase1 * 0.85) * 3.5 * (1 - act * 0.65);

    for (let i = 0; i <= segments; i++) {
      const u = _vizLiquidU[i];
      const x = i * stepX;
      const centerBell = _vizLiquidBell[i];
      const edgeTaper = _vizLiquidTaper[i];

      let binEnergy = 0;
      if (isPlaying && vizLen > 0) {
        const binIdx = Math.min(vizLen - 1, Math.floor(_vizLiquidDist[i] * (vizLen * 0.55)));
        binEnergy = (vizData[binIdx] / 255) * act;
      }

      const distFromCenter = _vizLiquidDist[i];
      const soliton = Math.cos(distFromCenter * 5.2 - fluidState.phase1 * 2.4) * kick * 16 * centerBell;

      const amp1 = (5.5 + bass * 34 + binEnergy * 10) * edgeTaper;
      const w1 = Math.sin(u * Math.PI * 2.2 + fluidState.phase1) * amp1
               + Math.cos(u * Math.PI * 4.0 - fluidState.phase1 * 0.7) * (amp1 * 0.32)
               + soliton;
      const y1 = waveH - (baseElevation * 1.12 + idleBreath + w1);

      const amp2 = (4.5 + bass * 26 + mid * 18 + binEnergy * 8) * edgeTaper;
      const w2 = Math.sin(u * Math.PI * 3.1 + fluidState.phase2) * amp2
               + Math.sin(u * Math.PI * 5.4 + fluidState.phase1 * 1.3) * (amp2 * 0.28)
               - soliton * 0.7;
      const y2 = waveH - (baseElevation * 0.88 - idleBreath * 0.8 + w2);

      const amp3 = (3.2 + mid * 13 + treb * 16 + bass * 12) * edgeTaper;
      const w3 = Math.cos(u * Math.PI * 4.5 + fluidState.phase3) * amp3
               + Math.sin(u * Math.PI * 7.5 - fluidState.phase2 * 1.4) * (amp3 * 0.3);
      const y3 = waveH - (baseElevation * 0.64 + idleBreath * 0.5 + w3);

      vizBackPts[i].x = x; vizBackPts[i].y = Math.max(8, Math.min(waveH - 4, y1));
      vizMidPts[i].x = x; vizMidPts[i].y = Math.max(12, Math.min(waveH - 3, y2));
      vizFrontPts[i].x = x; vizFrontPts[i].y = Math.max(16, Math.min(waveH - 2, y3));
    }

    const actBucket = Math.round(act * 12);
    const qP = `${pR >> 2},${pG >> 2},${pB >> 2}`;
    const qS = `${sR >> 2},${sG >> 2},${sB >> 2}`;
    const qH = `${hlR >> 2},${hlG >> 2},${hlB >> 2}`;
    const lKey = `${H}:${qP}:${qS}:${qH}:${actBucket}`;
    if (vizGradCache.liquidKey !== lKey) {
      vizGradCache.liquidKey = lKey;
      const qAct = actBucket / 12;

      const grad1 = canvasCtx.createLinearGradient(0, waveH * 0.25, 0, H);
      grad1.addColorStop(0, `rgba(${sR}, ${sG}, ${sB}, ${0.30 + qAct * 0.14})`);
      grad1.addColorStop(0.58, `rgba(${sR}, ${sG}, ${sB}, ${0.12 + qAct * 0.06})`);
      grad1.addColorStop(1, `rgba(${sR}, ${sG}, ${sB}, 0)`);
      vizGradCache.grad1 = grad1;
      vizGradCache.stroke1 = `rgba(${sR}, ${sG}, ${sB}, ${0.34 + qAct * 0.20})`;

      const grad2 = canvasCtx.createLinearGradient(0, waveH * 0.3, 0, H);
      grad2.addColorStop(0, `rgba(${pR}, ${pG}, ${pB}, ${0.44 + qAct * 0.20})`);
      grad2.addColorStop(0.45, `rgba(${pR}, ${pG}, ${pB}, ${0.22 + qAct * 0.10})`);
      grad2.addColorStop(0.76, `rgba(${pR}, ${pG}, ${pB}, ${0.08 + qAct * 0.04})`);
      grad2.addColorStop(1, `rgba(${pR}, ${pG}, ${pB}, 0)`);
      vizGradCache.grad2 = grad2;
      vizGradCache.stroke2 = `rgba(${pR}, ${pG}, ${pB}, ${0.56 + qAct * 0.22})`;

      const grad3 = canvasCtx.createLinearGradient(0, waveH * 0.42, 0, H);
      grad3.addColorStop(0, `rgba(${hlR}, ${hlG}, ${hlB}, ${0.24 + qAct * 0.16})`);
      grad3.addColorStop(0.62, `rgba(${pR}, ${pG}, ${pB}, ${0.08 + qAct * 0.05})`);
      grad3.addColorStop(1, `rgba(${pR}, ${pG}, ${pB}, 0)`);
      vizGradCache.grad3 = grad3;
      vizGradCache.stroke3 = `rgba(${hlR}, ${hlG}, ${hlB}, ${0.42 + qAct * 0.24})`;
    }

    canvasCtx.fillStyle = vizGradCache.grad1;
    drawSmoothLiquidCurve(canvasCtx, vizBackPts, H, segments + 1);
    canvasCtx.fill();

    canvasCtx.lineWidth = 1.2;
    canvasCtx.strokeStyle = vizGradCache.stroke1;
    strokeSmoothLiquidCrest(canvasCtx, vizBackPts, segments + 1);

    canvasCtx.fillStyle = vizGradCache.grad2;
    drawSmoothLiquidCurve(canvasCtx, vizMidPts, H, segments + 1);
    canvasCtx.fill();

    canvasCtx.lineWidth = 1.6;
    canvasCtx.strokeStyle = vizGradCache.stroke2;
    strokeSmoothLiquidCrest(canvasCtx, vizMidPts, segments + 1);

    canvasCtx.fillStyle = vizGradCache.grad3;
    drawSmoothLiquidCurve(canvasCtx, vizFrontPts, H, segments + 1);
    canvasCtx.fill();

    canvasCtx.lineWidth = 1.3;
    canvasCtx.strokeStyle = vizGradCache.stroke3;
    strokeSmoothLiquidCrest(canvasCtx, vizFrontPts, segments + 1);

  } else if (visualizerStyle === 'bars') {
    const barCount = Math.min(vp.barCount, vizLen);
    if (barCount <= 0) return;
    const totalGap = (barCount - 1) * 3.5;
    const barWidth = Math.max(2.5, (W - totalGap - 18) / barCount);
    const startX = (W - (barCount * barWidth + totalGap)) * 0.5;
    const barEase = 1 - Math.exp(-dt * 16.0);
    const barBaseY = Math.min(H, waveH + 34);

    const bKey = `${H}:${pR >> 2},${pG >> 2},${pB >> 2}:${sR >> 2},${sG >> 2},${sB >> 2}:${hlR >> 2},${hlG >> 2},${hlB >> 2}`;
    if (vizGradCache.barsKey !== bKey) {
      vizGradCache.barsKey = bKey;
      const barGrad = canvasCtx.createLinearGradient(0, waveH * 0.18, 0, barBaseY);
      barGrad.addColorStop(0, `rgba(${hlR}, ${hlG}, ${hlB}, 0.76)`);
      barGrad.addColorStop(0.50, `rgba(${pR}, ${pG}, ${pB}, 0.54)`);
      barGrad.addColorStop(0.80, `rgba(${sR}, ${sG}, ${sB}, 0.18)`);
      barGrad.addColorStop(1, `rgba(${sR}, ${sG}, ${sB}, 0)`);
      vizGradCache.barGrad = barGrad;
    }
    canvasCtx.fillStyle = vizGradCache.barGrad;

    const r = Math.min(barWidth * 0.5, 4);
    const useRoundRect = typeof canvasCtx.roundRect === 'function';
    canvasCtx.beginPath();
    for (let i = 0; i < barCount; i++) {
      const targetVal = isPlaying ? (vizData[i] / 255) : 0;
      fluidState.smoothBars[i] += (targetVal - fluidState.smoothBars[i]) * barEase;
      const barHeight = Math.max(3, fluidState.smoothBars[i] * waveH * 0.74 * fluidState.activityMix);
      const x = startX + i * (barWidth + 3.5);
      const y = waveH - barHeight;
      const drawH = barBaseY - y;
      if (useRoundRect) {
        canvasCtx.roundRect(x, y, barWidth, drawH, [r, r, 0, 0]);
      } else {
        canvasCtx.rect(x, y, barWidth, drawH);
      }
    }
    canvasCtx.fill();
  } else if (visualizerStyle === 'waveform') {
    const sliceCount = Math.min(vp.wavePoints, vizLen);
    if (sliceCount < 2) return;
    for (let i = 0; i < sliceCount; i++) {
      const x = (i / (sliceCount - 1)) * W;
      const norm = isPlaying ? ((vizData[i] / 255) - 0.35) * fluidState.activityMix : 0;
      const y = waveH * 0.60 - norm * waveH * 0.58;
      const yEcho = waveH * 0.64 - norm * waveH * 0.44;
      vizWavePts[i].x = x; vizWavePts[i].y = Math.max(8, Math.min(waveH - 6, y));
      vizEchoPts[i].x = x; vizEchoPts[i].y = Math.max(12, Math.min(waveH - 4, yEcho));
    }

    const wKey = `${H}:${pR >> 2},${pG >> 2},${pB >> 2}:${sR >> 2},${sG >> 2},${sB >> 2}:${hlR >> 2},${hlG >> 2},${hlB >> 2}`;
    if (vizGradCache.waveKey !== wKey) {
      vizGradCache.waveKey = wKey;
      const waveGrad = canvasCtx.createLinearGradient(0, waveH * 0.22, 0, H);
      waveGrad.addColorStop(0, `rgba(${pR}, ${pG}, ${pB}, 0.28)`);
      waveGrad.addColorStop(0.62, `rgba(${sR}, ${sG}, ${sB}, 0.08)`);
      waveGrad.addColorStop(1, `rgba(${sR}, ${sG}, ${sB}, 0)`);
      vizGradCache.waveGrad = waveGrad;
      vizGradCache.waveStrokeEcho = `rgba(${sR}, ${sG}, ${sB}, 0.44)`;
      vizGradCache.waveStrokeMain = `rgba(${hlR}, ${hlG}, ${hlB}, 0.78)`;
    }

    canvasCtx.fillStyle = vizGradCache.waveGrad;
    drawSmoothLiquidCurve(canvasCtx, vizWavePts, H, sliceCount);
    canvasCtx.fill();

    canvasCtx.lineWidth = 1.4;
    canvasCtx.strokeStyle = vizGradCache.waveStrokeEcho;
    strokeSmoothLiquidCrest(canvasCtx, vizEchoPts, sliceCount);

    canvasCtx.lineWidth = 2.0;
    canvasCtx.strokeStyle = vizGradCache.waveStrokeMain;
    strokeSmoothLiquidCrest(canvasCtx, vizWavePts, sliceCount);
  }
}

function updateEqState(isPlaying) {
  if (!cachedSongListForEq || !cachedSongListForEq.isConnected) {
    cachedSongListForEq = document.getElementById('song-list');
  }
  const scope = cachedSongListForEq || document;
  const eqs = scope.querySelectorAll('.eq-wave');
  for (let i = 0; i < eqs.length; i++) {
    const eq = eqs[i];
    const sid = Number(eq.dataset.songId);
    eq.classList.toggle('playing', sid === curIndex && isPlaying);
  }
}

function initVisualizer() {
  canvas = document.getElementById('visualizer-canvas');
  canvasCtx = canvas ? canvas.getContext('2d') : null;
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', resizeCanvas);
    window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 120));
  }
  resizeCanvas();
  if (shouldRunVisualizer()) startVisualizerLoop();
}
window.initVisualizer = initVisualizer;
window.resizeCanvas = resizeCanvas;
window.shouldRunVisualizer = shouldRunVisualizer;
window.startVisualizerLoop = startVisualizerLoop;
window.stopVisualizerLoop = stopVisualizerLoop;
window.artworkPalette = artworkPalette;
window.sampleVisualizerBeatSource = function () {
  const isYt = isYouTubePlaybackActiveSafe();
  const isNative = isNativeLocalPlaybackActiveSafe();
  const isLocal = !!(typeof audio !== 'undefined' && audio && !audio.paused && analyser && dataArray);
  if (isLocal) {
    analyser.getByteFrequencyData(dataArray);
    let bass = 0;
    const bassBins = Math.min(8, bufferLength);
    for (let i = 0; i < bassBins; i++) bass += dataArray[i];
    bass /= (bassBins * 255);
    let mid = 0;
    const midStart = bassBins, midEnd = Math.min(34, bufferLength);
    for (let i = midStart; i < midEnd; i++) mid += dataArray[i];
    mid = midEnd > midStart ? (mid / ((midEnd - midStart) * 255)) : 0;
    return { playing: true, bass: Math.pow(bass, 1.35), mid };
  }
  if (isYt || isNative) {
    const t = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 0.001;
    const bass = 0.28 + 0.24 * Math.max(0, Math.sin(t * 4.1)) + 0.08 * Math.sin(t * 8.6);
    const mid = 0.24 + 0.14 * Math.sin(t * 5.3 + 1.1);
    return { playing: true, bass: Math.pow(bass, 1.25), mid };
  }
  return { playing: false, bass: 0, mid: 0 };
};
