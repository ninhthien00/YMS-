/* ==========================================================================
   YMS Lyric Appearance Module
   - Manages typography, alignment, CSS timing vars, glow/blur/DoF profiles,
     compositor-safe soft edge fade, YouTube overlay styling, and toolbar UI
   - Diff-guards every DOM/CSS write so style updates never reset the engine
   ========================================================================== */
(function (root) {
  'use strict';

  let lastYtStyleSig = '';
  let lastAppliedUiSpeed = NaN;
  let lastViewportDurKey = '';
  let lastAppliedFontSize = NaN;

  function getSettings() {
    return root.YMSLyricSettings;
  }

  function setCssVar(el, name, value) {
    if (!el || !el.style) return;
    if (typeof root.setRootCssVarIfChanged === 'function') {
      root.setRootCssVarIfChanged(el, name, value);
    } else if (typeof el.style.setProperty === 'function') {
      el.style.setProperty(name, value);
    }
  }

  function getFocusVisualProfile(absDist, isSpotifyMode) {
    if (isSpotifyMode) {
      switch (absDist) {
        case 0: return { opacity: 1.0, blur: 0, scale: 1.06 };
        case 1: return { opacity: 0.56, blur: 2.4, scale: 1.00 };
        case 2: return { opacity: 0.48, blur: 3.6, scale: 0.98 };
        case 3: return { opacity: 0.40, blur: 4.9, scale: 0.96 };
        default: return { opacity: 0.30, blur: 6.2, scale: 0.95 };
      }
    }
    switch (absDist) {
      case 0: return { opacity: 1.0, blur: 0, scale: 1.0 };
      case 1: return { opacity: 0.54, blur: 2.0, scale: 1.0 };
      case 2: return { opacity: 0.46, blur: 3.0, scale: 1.0 };
      case 3: return { opacity: 0.38, blur: 4.0, scale: 1.0 };
      case 4: return { opacity: 0.30, blur: 4.7, scale: 1.0 };
      case 5: return { opacity: 0.24, blur: 5.1, scale: 1.0 };
      case 6: return { opacity: 0.18, blur: 5.2, scale: 1.0 };
      default: return { opacity: 0.14, blur: 5.2, scale: 1.0 };
    }
  }

  function computeLineGap(fontSize) {
    const fz = (typeof fontSize === 'number' && isFinite(fontSize)) ? fontSize : getSettings().getFontSize();
    return Math.round(Math.max(12, Math.min(22, fz * 0.72)));
  }

  /* Universal compositor-safe soft top (14%) / bottom (84% -> 100%) transparent fade.
     Matches Apple Music lyrics where lower blurred lines stay visible until the bottom edge. */
  function computeEdgeFadeFactor(screenY, h, vpHeight) {
    if (!(vpHeight > 0)) return 1;
    const centerY = screenY + h * 0.5;
    const topFadeEnd = vpHeight * 0.14;
    const botFadeStart = vpHeight * 0.84;
    if (centerY < topFadeEnd) {
      const t = topFadeEnd > 0 ? Math.max(0, Math.min(1, centerY / topFadeEnd)) : 1;
      return t * t * (3 - 2 * t);
    }
    if (centerY > botFadeStart) {
      const botSpan = vpHeight - botFadeStart;
      const t = botSpan > 0 ? Math.max(0, Math.min(1, (vpHeight - centerY) / botSpan)) : 1;
      return t * t * (3 - 2 * t);
    }
    return 1;
  }

  /* Smooth optical blur boost in top (0% -> 18%) and bottom (72% -> 100%) edge zones
     so distant lines melt into creamy frosted bokeh without losing readability too early. */
  function computeEdgeBlurBoost(screenY, h, vpHeight) {
    if (!(vpHeight > 0)) return 0;
    const centerY = screenY + h * 0.5;
    const topZone = vpHeight * 0.18;
    const botStart = vpHeight * 0.72;
    if (centerY < topZone) {
      const t = topZone > 0 ? Math.max(0, Math.min(1, 1 - centerY / topZone)) : 0;
      return t * t;
    }
    if (centerY > botStart) {
      const botSpan = vpHeight - botStart;
      const t = botSpan > 0 ? Math.max(0, Math.min(1, (centerY - botStart) / botSpan)) : 0;
      return t;
    }
    return 0;
  }

  function formatAnimSpeedLabel(speed) {
    const s = Math.max(0.5, Math.min(2.0, Math.round((Number(speed) || 1) * 20) / 20));
    return (Math.round(s * 100) % 10 === 0 ? s.toFixed(1) : s.toFixed(2)) + 'x';
  }

  let lastViewportEl = null;

  function applyDurationVars(vp, speed) {
    if (!vp || !vp.style) return;
    const s = Math.max(0.5, Math.min(2.0, Number(speed) || 1));
    const scaleDur = (ms) => Math.max(60, Math.round(ms / s));
    const cDur = scaleDur(340);
    const wOpDur = scaleDur(220);
    const wTfDur = scaleDur(280);
    const durSig = `${cDur}|${wOpDur}|${wTfDur}`;
    if (lastViewportEl === vp && lastViewportDurKey === durSig) return;
    lastViewportEl = vp;
    lastViewportDurKey = durSig;
    vp.style.setProperty('--lrc-color-dur', `${cDur}ms`);
    vp.style.setProperty('--lrc-shadow-dur', `${cDur}ms`);
    vp.style.setProperty('--lrc-color-delay', '0ms');
    vp.style.setProperty('--lrc-sub-dur', `${cDur}ms`);
    vp.style.setProperty('--lrc-word-op-dur', `${wOpDur}ms`);
    vp.style.setProperty('--lrc-word-tf-dur', `${wTfDur}ms`);
    if (root.YMSLyricAnimation && typeof root.YMSLyricAnimation._recordDebug === 'function') {
      root.YMSLyricAnimation._recordDebug('durationVarWrites', 1);
    }
  }

  function applyFontSizeUI() {
    const fz = getSettings().getFontSize();
    if (lastAppliedFontSize !== fz) {
      lastAppliedFontSize = fz;
      setCssVar(document.documentElement, '--lrc-font-size', fz + 'px');
    }
    const el = document.getElementById('font-size-val');
    const txt = fz + 'px';
    if (el && el.innerText !== txt) el.innerText = txt;
  }

  function applyOffsetUI() {
    const off = getSettings().getOffset();
    const el = document.getElementById('offset-val');
    const txt = (off >= 0 ? '+' : '') + off.toFixed(1) + 's';
    if (el && el.innerText !== txt) el.innerText = txt;
  }

  function applySpotifyModeUI(enabled) {
    const flag = !!enabled;
    const vp = document.getElementById('lyrics-view');
    if (vp) vp.classList.toggle('spotify-lyric-mode', flag);
    const settingsCb = document.getElementById('toggle-lyric-anim');
    if (settingsCb && settingsCb.checked !== flag) settingsCb.checked = flag;
    const pillBtn = document.getElementById('btn-toggle-spotify-lrc');
    const pillIcon = document.getElementById('lrc-mode-pill-icon');
    const pillLabel = document.getElementById('lrc-mode-pill-label');
    if (pillBtn) pillBtn.classList.toggle('active', flag);
    const nextIcon = flag ? '✦' : '☰';
    const nextLabel = flag ? 'Spotify' : 'Lời thường';
    if (pillIcon && pillIcon.innerText !== nextIcon) pillIcon.innerText = nextIcon;
    if (pillLabel && pillLabel.innerText !== nextLabel) pillLabel.innerText = nextLabel;
  }

  function applyAnimSpeedUI(speed) {
    const s = Math.max(0.5, Math.min(2.0, Math.round((Number(speed) || 1) * 20) / 20));
    if (lastAppliedUiSpeed !== s) {
      lastAppliedUiSpeed = s;
      const vp = document.getElementById('lyrics-view');
      applyDurationVars(vp, s, false);
    }
    const slider = document.getElementById('lrc-anim-speed-slider');
    const badge = document.getElementById('lrc-anim-speed-val-badge');
    if (slider && Math.abs(parseFloat(slider.value) - s) > 0.001) {
      slider.value = String(s);
    }
    const label = formatAnimSpeedLabel(s);
    if (badge && badge.innerText !== label) badge.innerText = label;
    if (typeof root.setSegmentedActive === 'function') {
      root.setSegmentedActive('seg-lrc-anim-speed', String(Number(s.toFixed(2))));
    }
  }

  function applyTranslationButtonsUI() {
    const btn = document.getElementById('btn-trans-lrc');
    const cb = document.getElementById('toggle-auto-trans');
    const enabled = getSettings().isTranslateEnabled();
    if (btn) btn.classList.toggle('active', enabled);
    if (cb && cb.checked !== enabled) cb.checked = enabled;
  }

  function applyWordSyncButtonsUI() {
    const cb = document.getElementById('toggle-word-sync');
    const enabled = getSettings().isWordSyncEnabled();
    if (cb && cb.checked !== enabled) cb.checked = enabled;
  }

  function applyYouTubeStyleUI() {
    const { align, offsetX, offsetY, fontSize } = getSettings().getYouTubeStyle();
    const justify = align === 'left' ? 'flex-start' : (align === 'right' ? 'flex-end' : 'center');
    const styleSig = `${align}|${offsetX}|${offsetY}|${fontSize}`;
    const docRoot = document.documentElement;
    if (docRoot && docRoot.style) {
      if (typeof root.setRootCssVarIfChanged === 'function') {
        root.setRootCssVarIfChanged(docRoot, '--yt-lrc-align', align);
        root.setRootCssVarIfChanged(docRoot, '--yt-lrc-justify', justify);
        root.setRootCssVarIfChanged(docRoot, '--yt-lrc-offset-x', offsetX + 'px');
        root.setRootCssVarIfChanged(docRoot, '--yt-lrc-offset-y', offsetY + 'px');
        root.setRootCssVarIfChanged(docRoot, '--yt-lrc-font-size', fontSize + 'px');
      } else if (lastYtStyleSig !== styleSig) {
        docRoot.style.setProperty('--yt-lrc-align', align);
        docRoot.style.setProperty('--yt-lrc-justify', justify);
        docRoot.style.setProperty('--yt-lrc-offset-x', offsetX + 'px');
        docRoot.style.setProperty('--yt-lrc-offset-y', offsetY + 'px');
        docRoot.style.setProperty('--yt-lrc-font-size', fontSize + 'px');
      }
    }

    if (typeof root.setSegmentedActive === 'function') {
      root.setSegmentedActive('seg-yt-lrc-align', align);
      root.setSegmentedActive('seg-yt-lrc-offset-presets', String(offsetX));
      root.setSegmentedActive('seg-yt-lrc-offset-y-presets', String(offsetY));
      root.setSegmentedActive('seg-yt-lrc-fontsize-presets', String(fontSize));
    }

    const offSlider = document.getElementById('yt-lrc-offset-x-slider');
    const offBadge = document.getElementById('yt-lrc-offset-x-badge');
    if (offSlider && parseInt(offSlider.value, 10) !== offsetX) offSlider.value = String(offsetX);
    const offLabel = (offsetX > 0 ? '+' : '') + offsetX + 'px';
    if (offBadge && offBadge.innerText !== offLabel) offBadge.innerText = offLabel;

    const offYSlider = document.getElementById('yt-lrc-offset-y-slider');
    const offYBadge = document.getElementById('yt-lrc-offset-y-badge');
    if (offYSlider && parseInt(offYSlider.value, 10) !== offsetY) offYSlider.value = String(offsetY);
    const offYLabel = (offsetY > 0 ? '+' : '') + offsetY + 'px';
    if (offYBadge && offYBadge.innerText !== offYLabel) offYBadge.innerText = offYLabel;

    const fzSlider = document.getElementById('yt-lrc-fontsize-slider');
    const fzBadge = document.getElementById('yt-lrc-fontsize-badge');
    if (fzSlider && parseInt(fzSlider.value, 10) !== fontSize) fzSlider.value = String(fontSize);
    const fzLabel = fontSize + 'px';
    if (fzBadge && fzBadge.innerText !== fzLabel) fzBadge.innerText = fzLabel;

    if (typeof root.syncYtLyricsCollapsibleUI === 'function') {
      root.syncYtLyricsCollapsibleUI();
    }
    if (lastYtStyleSig !== styleSig) {
      lastYtStyleSig = styleSig;
      if (typeof root.updateYouTubeDockGeometry === 'function') {
        root.updateYouTubeDockGeometry();
      }
    }
  }

  function resetCaches() {
    lastAppliedUiSpeed = NaN;
    lastViewportDurKey = '';
    lastViewportEl = null;
  }

  function applyAll() {
    const s = getSettings();
    applyFontSizeUI();
    applyAnimSpeedUI(s.getAnimSpeed());
    applySpotifyModeUI(s.isSpotifyMode());
    applyYouTubeStyleUI();
    applyTranslationButtonsUI();
    applyWordSyncButtonsUI();
    applyOffsetUI();
  }

  root.YMSLyricAppearance = {
    getFocusVisualProfile,
    computeLineGap,
    computeEdgeFadeFactor,
    computeEdgeBlurBoost,
    formatAnimSpeedLabel,
    applyDurationVars,
    applyFontSizeUI,
    applyOffsetUI,
    applySpotifyModeUI,
    applyAnimSpeedUI,
    applyTranslationButtonsUI,
    applyWordSyncButtonsUI,
    applyYouTubeStyleUI,
    applyAll,
    resetCaches
  };
})(typeof window !== 'undefined' ? window : globalThis);
