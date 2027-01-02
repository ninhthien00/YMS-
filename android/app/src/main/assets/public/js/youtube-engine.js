/* ==========================================================================
   MODULE: YOUTUBE DATA API v3, OAUTH SW PERSISTENCE, PLAYER & SEARCH ENGINE
   ========================================================================== */
const DEFAULT_YOUTUBE_API_KEY = (
  typeof window !== 'undefined' &&
  window.YMS_CONFIG &&
  window.YMS_CONFIG.youtube &&
  window.YMS_CONFIG.youtube.publicApiKey
) || 'AIzaSyCcDNgtOpF_j85bEIq58aaVM7HvFOtGhGM';

function decodeHtmlEntities(str) {
  if (!str) return '';
  const txt = document.createElement('textarea');
  txt.innerHTML = str;
  return txt.value;
}

function parseIso8601Duration(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!m) return 0;
  const h = parseInt(m[1] || '0', 10);
  const min = parseInt(m[2] || '0', 10);
  const sec = parseInt(m[3] || '0', 10);
  return h * 3600 + min * 60 + sec;
}

function extractYouTubeVideoId(input) {
  if (!input) return null;
  const s = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
  const patterns = [
    /(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/|music\.youtube\.com\/watch\?(?:.*&)?v=)([a-zA-Z0-9_-]{11})/i
  ];
  for (const p of patterns) {
    const match = s.match(p);
    if (match && match[1]) return match[1];
  }
  return null;
}

function extractCleanSongQueryFromYouTube(rawTitle, channelTitle) {
  let cleaned = (rawTitle || '')
    .replace(/\((?:official|lyric|lyrics|audio|music\s*video|mv|video|hd|4k|visualizer|live|ver\.?|version)[^)]*\)/gi, '')
    .replace(/\[(?:official|lyric|lyrics|audio|music\s*video|mv|video|hd|4k|visualizer|live)[^\]]*\]/gi, '')
    .replace(/\|.*$/, '')
    .replace(/#\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const parts = cleaned.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
  }
  const cleanChannel = (channelTitle || '').replace(/\s*-\s*Topic$/i, '').replace(/Official$/i, '').trim();
  return { artist: cleanChannel, title: cleaned || rawTitle };
}

window.decodeHtmlEntities = decodeHtmlEntities;
window.parseIso8601Duration = parseIso8601Duration;
window.extractYouTubeVideoId = extractYouTubeVideoId;
window.extractCleanSongQueryFromYouTube = extractCleanSongQueryFromYouTube;

/* --------------------------------------------------------------------------
   STRICT MUSIC-ONLY CLASSIFIER (Shared by search, drilldowns & offline cache)
   -------------------------------------------------------------------------- */
const YMSMusicFilter = (() => {
  const MUSIC_CATEGORY_ID = '10';
  const MIN_TRACK_SECONDS = 25;
  const MAX_STANDARD_SECONDS = 7200; // 2 hours (longer only if clearly album/live/mix)

  // Strong non-music exclusions (VN + EN)
  const NON_MUSIC_TITLE_RE = /(?:^|[\s([{\-–—|:;,])(vlogs?|daily\s*life|a\s*day\s*in\s*(?:my|the)\s*life|morning\s*routine|night\s*routine|grwm|get\s*ready\s*with\s*me|mukbang|unboxing|haul|q\s*&\s*a|room\s*tour|house\s*tour|travel\s*diary|du\s*l[iị]ch|nh[aậ]t\s*k[yý]\s*ng[aà]y|m[oộ]t\s*ng[aà]y|gameplay|let'?s\s*play|walkthrough|playthrough|speedrun|no\s*commentary|full\s*game|gaming|twitch|valorant|fortnite|minecraft|roblox|genshin|honkai|pubg|free\s*fire|li[eê]n\s*qu[aâ]n|li[eê]n\s*minh|dota|csgo|cs2|gta\s*[45]?|elden\s*ring|esports|streamer|podcasts?|interviews?|ph[oỏ]ng\s*v[aấ]n|talk\s*show|talkshow|t[aâ]m\s*s[uự]|tr[oò]\s*chuy[eệ]n|b[aà]n\s*tr[oò]n|kh[aá]ch\s*m[oờ]i|audiobooks?|s[aá]ch\s*n[oó]i|radio\s*show|reactions?|reacts?\s*to|first\s*time\s*(?:hearing|listening|watching)|reviews?|đ[aá]nh\s*gi[aá]|ph[aâ]n\s*t[ií]ch|breakdown|vocal\s*coach\s*reacts?|producer\s*reacts?|tier\s*list|unpopular\s*opinion|behind\s*the\s*scenes|h[aậ]u\s*tr[uư][oờ]ng|making\s*of|bloopers|b[iì]nh\s*lu[aậ]n|th[uử]\s*th[aá]ch|challenge|pranks?|try\s*not\s*to|tutorials?|how\s*to\s*(?:play|sing|make|mix|master|use|fix|build|cook|draw)|h[uư][oớ]ng\s*d[aẫ]n|(?:guitar|piano|drum|bass|violin|ukulele)\s*lesson|chord\s*progression|c[aá]ch\s*(?:đ[aá]nh|h[aá]t|l[aà]m|ch[oơ]i)|d[aạ]y\s*(?:đ[aà]n|h[aá]t|nh[aạ]c)|lessons?|courses?|kh[oó]a\s*h[oọ]c|lectures?|b[aà]i\s*gi[aả]ng|tips\s*and\s*tricks|explained|documentary|t[aà]i\s*li[eệ]u|fl\s*studio\s*tutorial|ableton\s*tutorial|breaking\s*news|news\s*update|b[aả]n\s*tin|tin\s*t[uứ]c|th[oờ]i\s*s[uự]|drama|scandal|press\s*conference|h[oọ]p\s*b[aá]o|full\s*movie|phim\s*(?:ng[aắ]n|h[aà]i|l[eẻ]|b[oộ]|chi[eế]u\s*r[aạ]p)|short\s*film|official\s*trailer|movie\s*trailer|teaser\s*trailer|comedy\s*show|stand[-\s]*up|sketch|recap|compilation\s*h[aà]i|memes?|tiktok\s*funny|b[oó]ng\s*đ[aá]|football\s*highlights?|white\s*noise|rain\s*sounds?|ti[eế]ng\s*m[uư]a|asmr|guided\s*meditation|study\s*with\s*me|pomodoro|ep\.?\s*\d+\s*[-|:])/i;

  const NON_MUSIC_CHANNEL_RE = /\b(gaming|games|gamer|gameplay|plays|podcasts?|news|tv\s*news|tin\s*t[uứ]c|reactions?|reacts|reviews?|tutorials?|vlogs?|comedy|pranks?|memes?|tech\s*review|esports|talk\s*show)\b/i;

  const NON_MUSIC_DESC_RE = /\b(full\s*podcast|podcast\s*episode|gameplay\s*walkthrough|gaming\s*channel|subscribe\s*for\s*daily\s*vlogs|movie\s*review|tech\s*review|news\s*coverage|comedy\s*special|guided\s*meditation|white\s*noise\s*for\s*sleep|reacting\s*to)\b/i;

  const TOPIC_CHANNEL_RE = /\s-\s*Topic$/i;
  const TRUSTED_MUSIC_CHANNEL_RE = /(vevo|\bmusic\b|\brecords?\b|\brecordings?\b|\blabel\b|\baudio\b|\bsounds?\b|\bentertainment\b|\bstudio\b|\bband\b|\borchestra\b|\bchoir\b|\bnh[aạ]c\b|\b[aâ]m\s*nh[aạ]c\b|\bsinger\b|\bartist\b)/i;

  const POSITIVE_MUSIC_RE = /\b(official\s*(?:music\s*video|video|audio|lyric\s*video|lyrics?|visualizer|visualiser|mv|m\/v)|music\s*video|m\/v|mv|audio|lyrics?|l[oờ]i\s*b[aà]i\s*h[aá]t|visualizer|visualiser|single|album|ep|ost|soundtrack|theme\s*song|nh[aạ]c\s*phim|live(?:\s*(?:performance|session|at|in|from|version|acoustic|concert))?|acoustic|unplugged|concert|tour|cover|remix|remaster(?:ed)?|version|ver\.|ft\.|feat\.|featuring|prod\.|instrumental|karaoke|beat|track|song|b[aà]i\s*h[aá]t|ca\s*kh[uú]c|b[aả]n\s*nh[aạ]c|radio\s*edit|extended\s*mix|slowed|reverb|nightcore|lo[-\s]?fi|hip[\s-]?hop|rap|pop|rock|ballad|indie|r&b|rnb|jazz|edm|metal|classical|folk|bolero|v[-\s]?pop|k[-\s]?pop|j[-\s]?pop|c[-\s]?pop|provided\s*to\s*youtube\s*by|released\s*on:|auto-generated\s*by\s*youtube|nh[aạ]c\s*tr[eẻ]|nh[aạ]c\s*hay|tuy[eể]n\s*t[aậ]p)\b/i;

  const LONG_MUSIC_ALLOWED_RE = /\b(full\s*album|album|concert|live\s*(?:set|session|concert|performance|festival)|festival|dj\s*set|symphony|opera|playlist|mixtape|nonstop|medley|tuy[eể]n\s*t[aậ]p|nh[aạ]c)\b/i;

  const PLAYLIST_MUSIC_RE = /\b(album|full\s*album|ep|discography|ost|soundtrack|nh[aạ]c\s*phim|music|playlist|songs?|tracks?|singles?|greatest\s*hits|best\s*of|top\s*(?:hits|\d+\s*(?:songs?|nh[aạ]c|b[aà]i))|tuy[eể]n\s*t[aậ]p|nh[aạ]c|b[aà]i\s*h[aá]t|ca\s*kh[uú]c|ballad|pop|v[-\s]?pop|k[-\s]?pop|j[-\s]?pop|rap|hip[\s-]?hop|r&b|rnb|indie|lo[-\s]?fi|chill|acoustic|edm|rock|jazz|bolero|karaoke|instrumental|live|concert|session|chart|bxh|nh[uữ]ng\s*b[aà]i|nghe\s*nh[aạ]c|essential|classics|mixtape|official|audio|mv)\b/i;

  function isTopicChannel(channelTitle) {
    return TOPIC_CHANNEL_RE.test(String(channelTitle || '').trim());
  }

  function isStrictMusicVideo(meta, opts = {}) {
    if (!meta) return false;
    const requireCat = opts.requireCategoryId !== false;
    const cat = String(meta.categoryId || '').trim();
    if (cat) {
      if (cat !== MUSIC_CATEGORY_ID) return false;
    } else if (requireCat && !meta.musicVerified) {
      return false;
    }

    const title = String(meta.title || '').trim();
    const channel = String(meta.channelTitle || '').trim();
    const desc = String(meta.description || '').slice(0, 420);
    const tagsStr = Array.isArray(meta.tags) ? meta.tags.slice(0, 20).join(' ') : String(meta.tags || '');
    const dur = Number(meta.duration || 0);
    const liveStatus = String(meta.liveBroadcastContent || '').toLowerCase();

    if (!title) return false;
    if (liveStatus === 'upcoming' && dur === 0) return false;

    const isTopic = isTopicChannel(channel);
    const isVevo = /vevo$/i.test(channel);

    // Duration sanity guards
    if (dur > 0 && dur < MIN_TRACK_SECONDS) return false;
    if (dur > MAX_STANDARD_SECONDS && !LONG_MUSIC_ALLOWED_RE.test(`${title} ${desc}`)) return false;

    // Auto-generated YouTube Music Topic tracks in category 10 are guaranteed music releases.
    if (isTopic && (cat === MUSIC_CATEGORY_ID || meta.musicVerified)) {
      return true;
    }

    // Strict exclusions on title, channel, and description
    if (NON_MUSIC_TITLE_RE.test(title)) return false;
    if (NON_MUSIC_DESC_RE.test(desc)) return false;
    if (!isVevo && NON_MUSIC_CHANNEL_RE.test(channel)) return false;

    // If explicitly marked verified from a previous strict check with cat=10 and passed exclusions
    if (meta.musicVerified && (!cat || cat === MUSIC_CATEGORY_ID)) return true;

    // Positive music verification (welcomes indie artists & partial lyric matches without demanding "Official Audio")
    if (isVevo || TRUSTED_MUSIC_CHANNEL_RE.test(channel)) return true;
    if (POSITIVE_MUSIC_RE.test(`${title} ${desc} ${tagsStr}`)) return true;
    if (/\s[-–—|]\s/.test(title) && dur >= 45 && dur <= 900) return true;
    if (cat === MUSIC_CATEGORY_ID && dur >= 60 && dur <= 540) return true;

    return false;
  }

  function isStrictMusicPlaylist(meta) {
    if (!meta) return false;
    const title = String(meta.title || '').trim();
    const channel = String(meta.channelTitle || '').trim();
    const desc = String(meta.description || '').slice(0, 320);
    if (!title) return false;
    if (meta.itemCount != null && Number.isFinite(Number(meta.itemCount)) && Number(meta.itemCount) <= 0) return false;

    if (NON_MUSIC_TITLE_RE.test(title)) return false;
    if (NON_MUSIC_DESC_RE.test(desc)) return false;
    if (/youtube\s*music/i.test(channel) || isTopicChannel(channel) || /vevo$/i.test(channel)) return true;
    if (NON_MUSIC_CHANNEL_RE.test(channel)) return false;

    if (TRUSTED_MUSIC_CHANNEL_RE.test(channel)) return true;
    if (PLAYLIST_MUSIC_RE.test(`${title} ${desc}`)) return true;
    return false;
  }

  return { MUSIC_CATEGORY_ID, isTopicChannel, isStrictMusicVideo, isStrictMusicPlaylist };
})();
window.YMSMusicFilter = YMSMusicFilter;

/* --------------------------------------------------------------------------
   1. INDEPENDENT YOUTUBE ENGINE (Quota Manager, 45m Cache, Auto-Recovery, Lazy IFrame)
   -------------------------------------------------------------------------- */
var YouTubeEngine = (() => {
  const CACHE_STORAGE_KEY = 'yms_yt_search_cache_v3_music';
  const LEGACY_CACHE_KEY = 'yms_yt_search_cache_v2';
  const META_CACHE_STORAGE_KEY = 'yms_yt_video_meta_cache_v3_music';
  const SEARCH_CACHE_PREFIX = 'ytm_music_v1::';
  const QUOTA_STATE_STORAGE_KEY = 'yms_yt_quota_state_v1';
  const HISTORY_STORAGE_KEY = 'yms_yt_search_history_v1';
  try { localStorage.removeItem('yms_yt_api_key'); } catch (e) {}

  const CACHE_TTL_MS = 45 * 60 * 1000;
  const STALE_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
  const MAX_SEARCH_CACHE_ENTRIES = 45;
  const MAX_META_CACHE_ENTRIES = 160;
  const DAILY_QUOTA_BUDGET = 10000;

  const memoryCache = new Map();
  const videoMetaCache = new Map();
  const inFlightRequests = new Map();

  let activeSearchAbort = null;
  let apiScriptLoading = false;
  let apiScriptReady = false;
  let player = null;
  let playerReady = false;
  let playerReadyPromise = null;
  let pendingVideoId = null;
  let pendingStartSeconds = 0;
  let ytLoadToken = 0;
  let lastOnReadyConsumeToken = 0;
  let cuedAutoPlayAttemptToken = 0;
  let autoplayStallTimer = null;
  let lastYtSecCurr = -1;
  let lastYtSecDur = -1;
  let currentTrack = null;
  let state = 'UNSTARTED';
  let pollTimer = null;
  let consecutiveErrorSkips = 0;
  const errorStreakIds = new Set();

  let lastQuery = '';
  let nextPageToken = null;
  let currentResults = [];
  let isSearching = false;

  let quotaRecoveryTimer = null;
  let quotaState = {
    exceeded: false,
    exceededAt: 0,
    nextRetryAt: 0,
    pacificResetAt: 0,
    reason: '',
    dailyUnitsUsed: 0,
    dailyWindowStart: 0
  };

  function normalizeQuery(q) {
    return (q || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function cleanDisplayQuery(q) {
    return (q || '').trim().replace(/\s+/g, ' ');
  }

  function computeNextPacificMidnightMs(fromMs = Date.now()) {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });
      const parts = {};
      for (const p of fmt.formatToParts(new Date(fromMs))) {
        if (p.type !== 'literal') parts[p.type] = parseInt(p.value, 10);
      }
      const h = (parts.hour === 24 ? 0 : (parts.hour || 0));
      const m = parts.minute || 0;
      const s = parts.second || 0;
      const elapsedTodayMs = ((h * 60 + m) * 60 + s) * 1000;
      const remainingMs = Math.max(60 * 1000, (24 * 3600 * 1000) - elapsedTodayMs + 15000);
      return fromMs + remainingMs;
    } catch (e) {
      return fromMs + 6 * 3600 * 1000;
    }
  }

  function getApiKey() {
    return DEFAULT_YOUTUBE_API_KEY;
  }

  function loadQuotaState() {
    try {
      const saved = JSON.parse(safeGetStorage(QUOTA_STATE_STORAGE_KEY, 'null'));
      if (saved && typeof saved === 'object') {
        quotaState = { ...quotaState, ...saved };
      }
    } catch (e) {}
    if (
      quotaState.exceeded &&
      (!quotaState.reason ||
        quotaState.reason === 'HTTP_403_QUOTA' ||
        /referer|referrer|blocked|api\s*key|forbidden|keyInvalid/i.test(quotaState.reason))
    ) {
      quotaState.exceeded = false;
      quotaState.exceededAt = 0;
      quotaState.nextRetryAt = 0;
      quotaState.reason = '';
      saveQuotaState();
    }
    checkAutoQuotaRecovery(false);
  }

  function saveQuotaState() {
    try {
      safeSetStorage(QUOTA_STATE_STORAGE_KEY, JSON.stringify(quotaState));
    } catch (e) {}
  }

  function recordQuotaUsage(units) {
    const now = Date.now();
    if (!quotaState.dailyWindowStart || now >= quotaState.dailyWindowStart) {
      quotaState.dailyUnitsUsed = 0;
      quotaState.dailyWindowStart = computeNextPacificMidnightMs(now);
    }
    quotaState.dailyUnitsUsed = (quotaState.dailyUnitsUsed || 0) + units;
    saveQuotaState();
  }

  function scheduleQuotaRecoveryTimer() {
    if (quotaRecoveryTimer) {
      clearTimeout(quotaRecoveryTimer);
      quotaRecoveryTimer = null;
    }
    if (!quotaState.exceeded) return;
    const now = Date.now();
    const targetWake = Math.min(
      quotaState.pacificResetAt || (now + 15 * 60 * 1000),
      quotaState.nextRetryAt || (now + 15 * 60 * 1000)
    );
    const delay = Math.max(1500, Math.min(targetWake - now + 500, 30 * 60 * 1000));
    quotaRecoveryTimer = setTimeout(() => {
      checkAutoQuotaRecovery(true);
    }, delay);
  }

  function recoverFromQuotaExceeded(notifyUser = true) {
    const wasExceeded = quotaState.exceeded;
    quotaState.exceeded = false;
    quotaState.exceededAt = 0;
    quotaState.nextRetryAt = 0;
    quotaState.reason = '';
    if (quotaRecoveryTimer) {
      clearTimeout(quotaRecoveryTimer);
      quotaRecoveryTimer = null;
    }
    saveQuotaState();
    if (typeof updateYouTubeQuotaBanner === 'function') {
      updateYouTubeQuotaBanner();
    }
    if (wasExceeded && notifyUser) {
      showToast('Đã khôi phục quota YouTube');
    }
  }

  function checkAutoQuotaRecovery(notifyUser = true) {
    if (!quotaState.exceeded) return false;
    const now = Date.now();
    if (quotaState.pacificResetAt > 0 && now >= quotaState.pacificResetAt) {
      quotaState.dailyUnitsUsed = 0;
      quotaState.dailyWindowStart = computeNextPacificMidnightMs(now);
      recoverFromQuotaExceeded(notifyUser);
      return true;
    }
    if (typeof updateYouTubeQuotaBanner === 'function') {
      updateYouTubeQuotaBanner();
    }
    scheduleQuotaRecoveryTimer();
    return false;
  }

  function markQuotaExceeded(reason = 'quotaExceeded', isRateLimit = false) {
    const now = Date.now();
    const wasAlreadyExceeded = quotaState.exceeded;
    const pacificReset = computeNextPacificMidnightMs(now);
    const cooldownMs = isRateLimit ? (2 * 60 * 1000) : (15 * 60 * 1000);

    quotaState.exceeded = true;
    quotaState.exceededAt = now;
    quotaState.pacificResetAt = pacificReset;
    quotaState.nextRetryAt = Math.min(pacificReset, now + cooldownMs);
    quotaState.reason = reason;
    if (!isRateLimit) {
      quotaState.dailyUnitsUsed = Math.max(quotaState.dailyUnitsUsed || 0, DAILY_QUOTA_BUDGET);
    }
    saveQuotaState();
    scheduleQuotaRecoveryTimer();

    if (typeof updateYouTubeQuotaBanner === 'function') {
      updateYouTubeQuotaBanner();
    }
    if (!wasAlreadyExceeded) {
      showToast('Hết quota API — đang dùng cache');
    }
  }

  function isQuotaBlocked() {
    checkAutoQuotaRecovery(true);
    if (!quotaState.exceeded) return false;
    if (Date.now() >= quotaState.nextRetryAt) {
      return false;
    }
    return true;
  }

  function detectQuotaError(httpStatus, errorJson, fallbackMessage = '') {
    const errObj = errorJson && errorJson.error ? errorJson.error : null;
    const code = errObj ? Number(errObj.code) : Number(httpStatus || 0);
    const errStatus = String(errObj?.status || '');
    const reasons = Array.isArray(errObj?.errors)
      ? errObj.errors.map(e => String(e.reason || '')).filter(Boolean)
      : [];
    const detailReasons = Array.isArray(errObj?.details)
      ? errObj.details.map(d => String(d.reason || '')).filter(Boolean)
      : [];
    const allReasons = [...reasons, ...detailReasons];
    const msg = String(errObj?.message || fallbackMessage || '');

    const rateReasons = ['rateLimitExceeded', 'userRateLimitExceeded', 'sharingRateLimitExceeded'];
    const dailyReasons = ['quotaExceeded', 'dailyLimitExceeded', 'dailyLimitExceededUnreg'];
    const nonQuota403 = [
      'keyInvalid',
      'ipRefererBlocked',
      'accessNotConfigured',
      'forbidden',
      'API_KEY_HTTP_REFERRER_BLOCKED',
      'API_KEY_INVALID',
      'API_KEY_SERVICE_BLOCKED',
      'API_KEY_ANDROID_APP_BLOCKED'
    ];

    const hasRateReason = allReasons.some(r => rateReasons.includes(r));
    const hasDailyReason = allReasons.some(r => dailyReasons.includes(r));
    const hasNonQuotaReason =
      allReasons.some(r => nonQuota403.includes(r)) ||
      errStatus === 'PERMISSION_DENIED' ||
      /referer|referrer|blocked|api\s*key\s*not\s*valid|key\s*invalid/i.test(msg);

    if (hasRateReason || code === 429 || /rate\s*limit/i.test(msg)) {
      return { isQuota: true, isRateLimit: true, reason: allReasons[0] || 'rateLimitExceeded' };
    }
    if (hasDailyReason || /quota|daily\s*limit/i.test(msg)) {
      return { isQuota: true, isRateLimit: false, reason: allReasons[0] || 'quotaExceeded' };
    }
    if (code === 403 && !hasNonQuotaReason) {
      return { isQuota: true, isRateLimit: false, reason: allReasons[0] || 'HTTP_403_QUOTA' };
    }
    return { isQuota: false, isRateLimit: false, reason: '' };
  }

  function loadPersistentCache() {
    const now = Date.now();
    try {
      const raw = JSON.parse(safeGetStorage(CACHE_STORAGE_KEY, '{}'));
      for (const [k, entry] of Object.entries(raw)) {
        if (entry && Array.isArray(entry.items) && (now - entry.ts) < STALE_FALLBACK_TTL_MS) {
          memoryCache.set(k, entry);
          for (const it of entry.items) {
            if (it && it.videoId && !videoMetaCache.has(it.videoId)) {
              videoMetaCache.set(it.videoId, { ...it, ts: entry.ts });
            }
          }
        }
      }
      if (memoryCache.size === 0) {
        const legacy = JSON.parse(safeGetStorage(LEGACY_CACHE_KEY, '{}'));
        for (const [k, entry] of Object.entries(legacy)) {
          if (entry && Array.isArray(entry.items) && (now - entry.ts) < STALE_FALLBACK_TTL_MS) {
            memoryCache.set(k, entry);
          }
        }
        if (memoryCache.size > 0) savePersistentCache();
      }
    } catch (e) {}

    try {
      const rawMeta = JSON.parse(safeGetStorage(META_CACHE_STORAGE_KEY, '{}'));
      for (const [vid, meta] of Object.entries(rawMeta)) {
        if (meta && meta.videoId && (now - meta.ts) < STALE_FALLBACK_TTL_MS) {
          videoMetaCache.set(vid, meta);
        }
      }
    } catch (e) {}
  }

  function savePersistentCache() {
    try {
      if (memoryCache.size > MAX_SEARCH_CACHE_ENTRIES) {
        const excess = memoryCache.size - MAX_SEARCH_CACHE_ENTRIES;
        const keys = memoryCache.keys();
        for (let i = 0; i < excess; i++) {
          const oldest = keys.next().value;
          if (oldest !== undefined) memoryCache.delete(oldest);
        }
      }
      const obj = {};
      for (const [k, v] of memoryCache.entries()) obj[k] = v;
      safeSetStorage(CACHE_STORAGE_KEY, JSON.stringify(obj));
    } catch (e) {}
  }

  function saveVideoMetaCache() {
    try {
      if (videoMetaCache.size > MAX_META_CACHE_ENTRIES) {
        const excess = videoMetaCache.size - MAX_META_CACHE_ENTRIES;
        const keys = videoMetaCache.keys();
        for (let i = 0; i < excess; i++) {
          const oldest = keys.next().value;
          if (oldest !== undefined) videoMetaCache.delete(oldest);
        }
      }
      const obj = {};
      for (const [k, v] of videoMetaCache.entries()) obj[k] = v;
      safeSetStorage(META_CACHE_STORAGE_KEY, JSON.stringify(obj));
    } catch (e) {}
  }

  function upsertVideoMeta(item, ts = Date.now()) {
    if (!item || !item.videoId) return;
    videoMetaCache.delete(item.videoId);
    videoMetaCache.set(item.videoId, {
      source: 'youtube',
      videoId: item.videoId,
      title: item.title,
      channelTitle: item.channelTitle,
      thumbnail: item.thumbnail,
      duration: Number(item.duration || 0),
      embeddable: item.embeddable !== false,
      categoryId: String(item.categoryId || ''),
      liveBroadcastContent: String(item.liveBroadcastContent || ''),
      musicVerified: !!item.musicVerified,
      ts
    });
  }

  loadPersistentCache();
  loadQuotaState();

  function getSearchHistory() {
    try {
      const arr = JSON.parse(safeGetStorage(HISTORY_STORAGE_KEY, '[]'));
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function recordSearchHistory(q) {
    const clean = cleanDisplayQuery(q);
    if (!clean || clean.length < 2 || extractYouTubeVideoId(clean)) return;
    const hist = getSearchHistory().filter(item => item.toLowerCase() !== clean.toLowerCase());
    hist.unshift(clean);
    safeSetStorage(HISTORY_STORAGE_KEY, JSON.stringify(hist.slice(0, 8)));
  }

  function collectAllCachedTracks() {
    const byId = new Map();
    const searchEntries = Array.from(memoryCache.values()).reverse();
    for (const entry of searchEntries) {
      for (const it of (entry.items || [])) {
        if (it && it.videoId && !byId.has(it.videoId)) {
          byId.set(it.videoId, it);
        }
      }
    }
    const metaEntries = Array.from(videoMetaCache.values()).reverse();
    for (const m of metaEntries) {
      if (m && m.videoId && !byId.has(m.videoId)) {
        byId.set(m.videoId, m);
      }
    }
    try {
      const favMap = JSON.parse(safeGetStorage('yms_yt_fav_meta_v1', '{}'));
      for (const it of Object.values(favMap)) {
        if (it && it.videoId && !byId.has(it.videoId)) {
          byId.set(it.videoId, it);
        }
      }
    } catch (e) {}
    try {
      if (Array.isArray(ymsPlaylists)) {
        for (const pl of ymsPlaylists) {
          for (const it of (pl.items || [])) {
            if (it && it.source === 'youtube' && it.videoId && !byId.has(it.videoId)) {
              byId.set(it.videoId, it);
            }
          }
        }
      }
    } catch (e) {}
    return Array.from(byId.values());
  }

  function findFallbackCachedResults(cleanQuery, pageToken = null) {
    const norm = normalizeQuery(cleanQuery);
    const exactKey = `${SEARCH_CACHE_PREFIX}${norm}::${pageToken || 'first'}`;

    const exactEntry = memoryCache.get(exactKey);
    if (exactEntry && exactEntry.musicOnly && Array.isArray(exactEntry.items) && exactEntry.items.length > 0) {
      const verifiedExact = exactEntry.items.filter(it => YMSMusicFilter.isStrictMusicVideo(it, { requireCategoryId: true }));
      if (verifiedExact.length > 0) {
        return { items: verifiedExact, nextPageToken: null, fromCache: true, cacheMode: 'exact-stale' };
      }
    }

    const pool = collectAllCachedTracks().filter(it => YMSMusicFilter.isStrictMusicVideo(it, { requireCategoryId: true }));
    if (!pool.length) {
      return { items: [], nextPageToken: null, fromCache: true, cacheMode: 'empty-cache' };
    }

    const tokens = norm.split(' ').filter(t => t.length >= 2);
    if (tokens.length > 0) {
      const scored = [];
      for (const item of pool) {
        const hay = `${item.title || ''} ${item.channelTitle || ''} ${item.artist || ''}`.toLowerCase();
        let score = 0;
        if (hay.includes(norm)) score += 10;
        for (const tok of tokens) {
          if (hay.includes(tok)) score += 3;
        }
        if (score > 0) scored.push({ item, score });
      }
      if (scored.length > 0) {
        scored.sort((a, b) => b.score - a.score);
        return {
          items: scored.slice(0, 15).map(s => s.item),
          nextPageToken: null,
          fromCache: true,
          cacheMode: 'keyword-cache'
        };
      }
    }

    // Strict Music-Only rule: never return unrelated fallback tracks.
    return { items: [], nextPageToken: null, fromCache: true, cacheMode: 'empty-cache' };
  }

  async function resolveDirectVideoUrl(videoId) {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const thumb = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const now = Date.now();

    const cachedMeta = videoMetaCache.get(videoId);
    if (cachedMeta && (now - cachedMeta.ts) < CACHE_TTL_MS) {
      return [{
        source: 'youtube',
        videoId: cachedMeta.videoId,
        title: cachedMeta.title,
        channelTitle: cachedMeta.channelTitle,
        thumbnail: cachedMeta.thumbnail || thumb,
        duration: cachedMeta.duration || 0,
        embeddable: cachedMeta.embeddable !== false
      }];
    }

    const apiKey = getApiKey();
    const oauthMod = (typeof window.YouTubeOAuthModule !== 'undefined') ? window.YouTubeOAuthModule : null;
    let oauthToken = (oauthMod && oauthMod.hasActiveSession && oauthMod.hasActiveSession())
      ? (oauthMod.ensureFreshAccessToken ? await oauthMod.ensureFreshAccessToken(false) : oauthMod.getValidToken())
      : null;

    const fetchWithTimeout = async (targetUrl, baseOpts = {}, timeoutMs = 12000) => {
      const ctrl = new AbortController();
      const parentSig = baseOpts.signal;
      const onParentAbort = () => ctrl.abort();
      if (parentSig) {
        if (parentSig.aborted) ctrl.abort();
        else parentSig.addEventListener('abort', onParentAbort, { once: true });
      }
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        return await fetch(targetUrl, { ...baseOpts, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
        if (parentSig) parentSig.removeEventListener('abort', onParentAbort);
      }
    };

    async function fetchYouTubePublicEndpoint(baseUrl, signal = null) {
      const makeOpts = (tok) => {
        const o = {};
        if (signal) o.signal = signal;
        if (tok) o.headers = { Authorization: `Bearer ${tok}` };
        return o;
      };
      const appendKey = (u) => (!apiKey || u.includes('key=')) ? u : `${u}${u.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`;

      if (oauthToken) {
        let res = await fetchWithTimeout(baseUrl, makeOpts(oauthToken));
        let data = {};
        try { data = await res.json(); } catch (e) {}
        if (res.status === 401) {
          if (oauthMod && oauthMod.ensureFreshAccessToken) {
            const renewed = await oauthMod.ensureFreshAccessToken(true);
            if (renewed) {
              oauthToken = renewed;
              res = await fetchWithTimeout(baseUrl, makeOpts(renewed));
              try { data = await res.json(); } catch (e) {}
              if (res.status !== 401) {
                return { res, data };
              }
            }
          }
          if (apiKey) {
            const retryRes = await fetchWithTimeout(appendKey(baseUrl), makeOpts(null));
            let retryData = {};
            try { retryData = await retryRes.json(); } catch (e) {}
            return { res: retryRes, data: retryData };
          }
        }
        return { res, data };
      }

      const res = await fetchWithTimeout(appendKey(baseUrl), makeOpts(null));
      let data = {};
      try { data = await res.json(); } catch (e) {}
      return { res, data };
    }

    if ((oauthToken || apiKey) && navigator.onLine && !isQuotaBlocked()) {
      try {
        const fields = encodeURIComponent('items(id,snippet(title,channelTitle,thumbnails(high/url,medium/url,default/url)),contentDetails/duration,status/embeddable)');
        const baseUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${encodeURIComponent(videoId)}&fields=${fields}`;
        const { res, data } = await fetchYouTubePublicEndpoint(baseUrl);
        if (!res.ok || data.error) {
          const qCheck = detectQuotaError(res.status, data, data?.error?.message || '');
          if (qCheck.isQuota) markQuotaExceeded(qCheck.reason, qCheck.isRateLimit);
        } else {
          recordQuotaUsage(1);
          if (quotaState.exceeded) recoverFromQuotaExceeded(true);
          if (data.items && data.items.length > 0) {
            const v = data.items[0];
            const resolved = {
              source: 'youtube',
              videoId: v.id,
              title: decodeHtmlEntities(v.snippet.title),
              channelTitle: decodeHtmlEntities(v.snippet.channelTitle),
              thumbnail: (v.snippet.thumbnails?.high?.url || v.snippet.thumbnails?.medium?.url || thumb),
              duration: parseIso8601Duration(v.contentDetails?.duration),
              embeddable: v.status?.embeddable !== false
            };
            upsertVideoMeta(resolved, now);
            saveVideoMetaCache();
            return [resolved];
          }
        }
      } catch (e) {}
    }

    if (cachedMeta) {
      return [{
        source: 'youtube',
        videoId: cachedMeta.videoId,
        title: cachedMeta.title,
        channelTitle: cachedMeta.channelTitle,
        thumbnail: cachedMeta.thumbnail || thumb,
        duration: cachedMeta.duration || 0,
        embeddable: cachedMeta.embeddable !== false
      }];
    }

    try {
      const oembedRes = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`);
      if (oembedRes.ok) {
        const meta = await oembedRes.json();
        const oembedTrack = {
          source: 'youtube',
          videoId: videoId,
          title: decodeHtmlEntities(meta.title || `YouTube Video (${videoId})`),
          channelTitle: decodeHtmlEntities(meta.author_name || 'YouTube'),
          thumbnail: meta.thumbnail_url || thumb,
          duration: 0,
          embeddable: true
        };
        upsertVideoMeta(oembedTrack, now);
        saveVideoMetaCache();
        return [oembedTrack];
      }
    } catch (e) {}

    return [{
      source: 'youtube',
      videoId: videoId,
      title: `YouTube Video (${videoId})`,
      channelTitle: 'YouTube',
      thumbnail: thumb,
      duration: 0,
      embeddable: true
    }];
  }

  async function searchVideos(query, pageToken = null, forceProbe = false) {
    const cleanQuery = cleanDisplayQuery(query);
    if (!cleanQuery) return { items: [], nextPageToken: null, fromCache: false };

    const directId = extractYouTubeVideoId(cleanQuery);
    if (directId) {
      const directItems = await resolveDirectVideoUrl(directId);
      lastQuery = cleanQuery;
      nextPageToken = null;
      currentResults = directItems;
      return { items: directItems, nextPageToken: null, fromCache: false };
    }

    if (cleanQuery.length < 2) {
      return { items: [], nextPageToken: null, fromCache: false, skippedShort: true };
    }

    const normQuery = normalizeQuery(cleanQuery);
    const cacheKey = `${SEARCH_CACHE_PREFIX}${normQuery}::${pageToken || 'first'}`;
    const now = Date.now();

    const cached = memoryCache.get(cacheKey);
    if (cached && cached.musicOnly && (now - cached.ts) < CACHE_TTL_MS) {
      memoryCache.delete(cacheKey);
      memoryCache.set(cacheKey, cached);
      lastQuery = cleanQuery;
      const safeNextTok = (pageToken && cached.nextPageToken === pageToken) ? null : (cached.nextPageToken || null);
      nextPageToken = safeNextTok;
      if (pageToken) {
        const seenIds = new Set(currentResults.map(r => r && r.videoId).filter(Boolean));
        const appended = cached.items.filter(it => it && it.videoId && !seenIds.has(it.videoId));
        currentResults = [...currentResults, ...appended];
      } else {
        currentResults = [...cached.items];
      }
      return { items: cached.items, nextPageToken: safeNextTok, fromCache: true, cacheMode: 'fresh' };
    }

    if (!navigator.onLine) {
      const offlineFallback = findFallbackCachedResults(cleanQuery, pageToken);
      if (offlineFallback.items.length > 0) {
        lastQuery = cleanQuery;
        nextPageToken = null;
        currentResults = pageToken ? [...currentResults, ...offlineFallback.items] : [...offlineFallback.items];
        return offlineFallback;
      }
      throw new Error('OFFLINE');
    }

    const apiKey = getApiKey();
    const oauthMod = (typeof window.YouTubeOAuthModule !== 'undefined') ? window.YouTubeOAuthModule : null;
    const hasSession = !!(oauthMod && (oauthMod.hasActiveSession ? oauthMod.hasActiveSession() : oauthMod.hasValidToken()));
    const oauthToken = hasSession
      ? (oauthMod.ensureFreshAccessToken ? await oauthMod.ensureFreshAccessToken(false) : oauthMod.getValidToken())
      : null;
    if (!apiKey && !oauthToken && !hasSession) {
      throw new Error('MISSING_API_KEY');
    }

    if (!forceProbe && isQuotaBlocked()) {
      const quotaFallback = findFallbackCachedResults(cleanQuery, pageToken);
      lastQuery = cleanQuery;
      nextPageToken = null;
      currentResults = pageToken ? [...currentResults, ...quotaFallback.items] : [...quotaFallback.items];
      return quotaFallback;
    }

    if (inFlightRequests.has(cacheKey)) {
      return await inFlightRequests.get(cacheKey);
    }

    if (!pageToken && activeSearchAbort) {
      try { activeSearchAbort.abort(); } catch (e) {}
      activeSearchAbort = null;
    }
    const abortCtrl = !pageToken ? new AbortController() : null;
    if (abortCtrl) activeSearchAbort = abortCtrl;

    const requestPromise = (async () => {
      isSearching = true;
      try {
        const fetchWithTimeout = async (targetUrl, baseOpts = {}, timeoutMs = 12000) => {
          const ctrl = new AbortController();
          const parentSig = baseOpts.signal;
          const onParentAbort = () => ctrl.abort();
          if (parentSig) {
            if (parentSig.aborted) ctrl.abort();
            else parentSig.addEventListener('abort', onParentAbort, { once: true });
          }
          const timer = setTimeout(() => ctrl.abort(), timeoutMs);
          try {
            return await fetch(targetUrl, { ...baseOpts, signal: ctrl.signal });
          } finally {
            clearTimeout(timer);
            if (parentSig) parentSig.removeEventListener('abort', onParentAbort);
          }
        };

        const executePublicApiCall = async (baseUrl) => {
          let activeOAuth = (oauthMod && (oauthMod.hasActiveSession ? oauthMod.hasActiveSession() : oauthMod.hasValidToken()))
            ? (oauthMod.ensureFreshAccessToken ? await oauthMod.ensureFreshAccessToken(false) : oauthMod.getValidToken())
            : null;
          const makeOpts = (tok) => {
            const o = {};
            if (abortCtrl) o.signal = abortCtrl.signal;
            if (tok) o.headers = { Authorization: `Bearer ${tok}` };
            return o;
          };
          const appendKey = (u) => (!apiKey || u.includes('key=')) ? u : `${u}${u.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`;

          if (activeOAuth) {
            let res = await fetchWithTimeout(baseUrl, makeOpts(activeOAuth));
            let json = {};
            try { json = await res.json(); } catch (e) {}
            if (res.status === 401) {
              if (oauthMod && oauthMod.ensureFreshAccessToken) {
                const renewed = await oauthMod.ensureFreshAccessToken(true);
                if (renewed) {
                  activeOAuth = renewed;
                  res = await fetchWithTimeout(baseUrl, makeOpts(renewed));
                  try { json = await res.json(); } catch (e) {}
                  if (res.status !== 401) {
                    return { res, json };
                  }
                }
              }
              if (apiKey) {
                const retryRes = await fetchWithTimeout(appendKey(baseUrl), makeOpts(null));
                let retryJson = {};
                try { retryJson = await retryRes.json(); } catch (e) {}
                return { res: retryRes, json: retryJson };
              }
            }
            return { res, json };
          }

          const res = await fetchWithTimeout(appendKey(baseUrl), makeOpts(null));
          let json = {};
          try { json = await res.json(); } catch (e) {}
          return { res, json };
        };

        const searchFields = encodeURIComponent('nextPageToken,items(id/videoId,snippet(title,channelTitle,description,liveBroadcastContent,thumbnails(high/url,medium/url,default/url)))');
        let searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoCategoryId=${YMSMusicFilter.MUSIC_CATEGORY_ID}&maxResults=25&q=${encodeURIComponent(cleanQuery)}&fields=${searchFields}`;
        if (pageToken) searchUrl += `&pageToken=${encodeURIComponent(pageToken)}`;

        const { res: searchRes, json: searchJson } = await executePublicApiCall(searchUrl);

        if (!searchRes.ok || searchJson.error) {
          const msg = searchJson?.error?.message || `HTTP ${searchRes.status}`;
          const qCheck = detectQuotaError(searchRes.status, searchJson, msg);
          if (qCheck.isQuota) {
            markQuotaExceeded(qCheck.reason, qCheck.isRateLimit);
            const fallback = findFallbackCachedResults(cleanQuery, pageToken);
            lastQuery = cleanQuery;
            nextPageToken = null;
            currentResults = pageToken ? [...currentResults, ...fallback.items] : [...fallback.items];
            return fallback;
          }
          throw new Error(msg);
        }

        recordQuotaUsage(100);
        if (quotaState.exceeded) {
          recoverFromQuotaExceeded(true);
        }

        const rawItems = Array.isArray(searchJson.items) ? searchJson.items : [];
        const ids = rawItems.map(it => it.id && it.id.videoId).filter(Boolean);
        const detailsMap = new Map();
        const uncachedIds = [];
        const reqNow = Date.now();

        for (const vid of ids) {
          const m = videoMetaCache.get(vid);
          if (m && m.categoryId && (reqNow - m.ts) < CACHE_TTL_MS) {
            detailsMap.set(vid, {
              duration: m.duration,
              embeddable: m.embeddable,
              categoryId: m.categoryId,
              title: m.title,
              channelTitle: m.channelTitle,
              description: '',
              tags: [],
              liveBroadcastContent: m.liveBroadcastContent || '',
              musicVerified: !!m.musicVerified
            });
          } else {
            uncachedIds.push(vid);
          }
        }

        if (uncachedIds.length > 0) {
          const vidFields = encodeURIComponent('items(id,snippet(title,channelTitle,categoryId,description,tags,liveBroadcastContent),contentDetails/duration,status/embeddable)');
          const vidUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${encodeURIComponent(uncachedIds.join(','))}&fields=${vidFields}`;
          const { res: vidRes, json: vidJson } = await executePublicApiCall(vidUrl);
          if (vidRes.ok && vidJson && !vidJson.error) {
            recordQuotaUsage(1);
            for (const v of (vidJson.items || [])) {
              detailsMap.set(v.id, {
                duration: parseIso8601Duration(v.contentDetails?.duration),
                embeddable: v.status?.embeddable !== false,
                categoryId: String(v.snippet?.categoryId || ''),
                title: v.snippet?.title ? decodeHtmlEntities(v.snippet.title) : '',
                channelTitle: v.snippet?.channelTitle ? decodeHtmlEntities(v.snippet.channelTitle) : '',
                description: v.snippet?.description || '',
                tags: Array.isArray(v.snippet?.tags) ? v.snippet.tags : [],
                liveBroadcastContent: String(v.snippet?.liveBroadcastContent || '')
              });
            }
          }
        }

        const seenMappedIds = new Set();
        const mapped = [];
        for (const it of rawItems) {
          if (!it || !it.id || !it.id.videoId || !it.snippet) continue;
          const vid = it.id.videoId;
          if (seenMappedIds.has(vid)) continue;
          const det = detailsMap.get(vid);
          if (!det) continue; // Strict: drop videos without verified metadata/categoryId
          const thumbs = it.snippet.thumbnails || {};
          const title = decodeHtmlEntities(det.title || it.snippet.title);
          const channelTitle = decodeHtmlEntities(det.channelTitle || it.snippet.channelTitle);
          const candidateMeta = {
            title,
            channelTitle,
            description: det.description || it.snippet.description || '',
            tags: det.tags || [],
            categoryId: det.categoryId,
            duration: det.duration,
            liveBroadcastContent: det.liveBroadcastContent || it.snippet.liveBroadcastContent || '',
            musicVerified: !!det.musicVerified
          };
          if (!YMSMusicFilter.isStrictMusicVideo(candidateMeta, { requireCategoryId: true })) {
            continue;
          }
          seenMappedIds.add(vid);
          const trackObj = {
            source: 'youtube',
            videoId: vid,
            title,
            channelTitle,
            thumbnail: (thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`),
            duration: det.duration,
            embeddable: det.embeddable,
            categoryId: det.categoryId,
            liveBroadcastContent: candidateMeta.liveBroadcastContent,
            musicVerified: true
          };
          upsertVideoMeta(trackObj, reqNow);
          mapped.push(trackObj);
        }

        const rawNextTok = searchJson.nextPageToken || null;
        const nextTok = (pageToken && rawNextTok === pageToken) ? null : rawNextTok;
        memoryCache.set(cacheKey, { ts: reqNow, query: cleanQuery, musicOnly: true, items: mapped, nextPageToken: nextTok });
        savePersistentCache();
        saveVideoMetaCache();
        recordSearchHistory(cleanQuery);

        lastQuery = cleanQuery;
        if (pageToken) {
          const seenIds = new Set(currentResults.map(r => r && r.videoId).filter(Boolean));
          const appended = mapped.filter(it => it && it.videoId && !seenIds.has(it.videoId));
          currentResults = [...currentResults, ...appended];
          nextPageToken = appended.length > 0 ? nextTok : null;
        } else {
          currentResults = mapped;
          nextPageToken = nextTok;
        }

        return { items: mapped, nextPageToken, fromCache: false };
      } finally {
        isSearching = false;
        inFlightRequests.delete(cacheKey);
        if (abortCtrl && activeSearchAbort === abortCtrl) {
          activeSearchAbort = null;
        }
      }
    })();

    inFlightRequests.set(cacheKey, requestPromise);
    return await requestPromise;
  }

  function clearAutoplayStallTimer() {
    if (autoplayStallTimer) {
      clearTimeout(autoplayStallTimer);
      autoplayStallTimer = null;
    }
  }

  function resetIframeMountTarget() {
    const dock = document.getElementById('yt-player-dock');
    if (!dock) return null;
    const existing = document.getElementById('yt-iframe-target');
    if (existing && existing.tagName === 'DIV' && existing.parentNode === dock) {
      return existing;
    }
    dock.querySelectorAll('#yt-iframe-target, iframe').forEach((node) => {
      try { node.remove(); } catch (e) {}
    });
    const mount = document.createElement('div');
    mount.id = 'yt-iframe-target';
    dock.appendChild(mount);
    return mount;
  }

  function destroyPlayerInstance() {
    clearAutoplayStallTimer();
    stopProgressPolling();
    playerReady = false;
    playerReadyPromise = null;
    if (player) {
      try {
        if (typeof player.destroy === 'function') player.destroy();
      } catch (e) {}
      player = null;
    }
    resetIframeMountTarget();
  }

  function scheduleAutoplayStallCheck(expectedYtToken, expectedGlobalToken) {
    clearAutoplayStallTimer();
    autoplayStallTimer = setTimeout(() => {
      autoplayStallTimer = null;
      if (expectedYtToken !== ytLoadToken || expectedGlobalToken !== playbackToken) return;
      if (UnifiedPlaybackController.getActiveSource() !== 'youtube') return;
      if (!player || !playerReady) return;
      let pState = -99;
      try {
        if (typeof player.getPlayerState === 'function') pState = player.getPlayerState();
      } catch (e) {}
      const YTS = window.YT ? window.YT.PlayerState : { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
      if (pState === YTS.PLAYING) {
        handlePlayerStateChange({ target: player, data: YTS.PLAYING });
        return;
      }
      if (pState === YTS.BUFFERING) return;
      if (state === 'ERROR') return;
      state = 'PAUSED';
      syncPlaybackUI(false);
      document.body.classList.add('yt-interaction-needed');
    }, 2800);
  }

  function ensurePlayerReady() {
    if (player && playerReady) {
      const ifr = (typeof player.getIframe === 'function')
        ? player.getIframe()
        : document.getElementById('yt-iframe-target');
      if (ifr && ifr.tagName === 'IFRAME' && document.body.contains(ifr)) {
        return Promise.resolve(player);
      }
      destroyPlayerInstance();
    }
    if (playerReadyPromise) return playerReadyPromise;

    playerReadyPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(initWatchdog);
        if (!result) playerReadyPromise = null;
        resolve(result);
      };

      const initWatchdog = setTimeout(() => {
        apiScriptLoading = false;
        destroyPlayerInstance();
        finish(null);
      }, 15000);

      const createPlayerInstance = () => {
        if (player || settled) return;
        const mountEl = resetIframeMountTarget();
        if (!mountEl) {
          finish(null);
          return;
        }
        const origin = window.location.origin || '';
        const playerVars = {
          autoplay: 1,
          controls: 1,
          playsinline: 1,
          rel: 0,
          fs: 1,
          iv_load_policy: 3,
          enablejsapi: 1
        };
        if (origin.startsWith('http://') || origin.startsWith('https://')) {
          playerVars.origin = origin;
        }

        const enforceIframeReferrer = (p) => {
          try {
            const ifr = (p && typeof p.getIframe === 'function')
              ? p.getIframe()
              : document.getElementById('yt-iframe-target');
            if (ifr && ifr.tagName === 'IFRAME') {
              ifr.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
              ifr.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; picture-in-picture');
            }
          } catch (e) {}
        };

        const initialVideoId = pendingVideoId || undefined;
        const initialStart = pendingStartSeconds || 0;
        try {
          player = new YT.Player('yt-iframe-target', {
            host: 'https://www.youtube.com',
            width: '100%',
            height: '100%',
            videoId: initialVideoId,
            playerVars: playerVars,
            events: {
              onReady: (e) => {
                playerReady = true;
                enforceIframeReferrer(e.target);
                if (UnifiedPlaybackController.getActiveSource() !== 'youtube') {
                  pendingVideoId = null;
                  pendingStartSeconds = 0;
                  try { e.target.pauseVideo(); } catch (err) {}
                  finish(player);
                  return;
                }
                if (pendingVideoId) {
                  const targetId = pendingVideoId;
                  const startSec = pendingStartSeconds || 0;
                  const activeYtToken = ytLoadToken;
                  pendingVideoId = null;
                  pendingStartSeconds = 0;
                  try {
                    if (targetId !== initialVideoId || startSec > 0) {
                      e.target.loadVideoById({ videoId: targetId, startSeconds: startSec });
                    }
                    e.target.playVideo();
                    lastOnReadyConsumeToken = activeYtToken;
                  } catch (err) {}
                }
                finish(player);
              },
              onStateChange: handlePlayerStateChange,
              onError: handlePlayerError
            }
          });
          enforceIframeReferrer(player);
        } catch (err) {
          destroyPlayerInstance();
          finish(null);
        }
      };

      if (window.YT && window.YT.Player) {
        apiScriptReady = true;
        createPlayerInstance();
        return;
      }

      if (window.YT && typeof window.YT.ready === 'function') {
        window.YT.ready(() => {
          apiScriptReady = true;
          createPlayerInstance();
        });
        return;
      }

      const prevCallback = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        apiScriptReady = true;
        if (typeof prevCallback === 'function') {
          try { prevCallback(); } catch (e) {}
        }
        createPlayerInstance();
      };

      if (!apiScriptLoading) {
        apiScriptLoading = true;
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        tag.async = true;
        tag.onerror = () => {
          apiScriptLoading = false;
          showToast('Lỗi tải YouTube Player');
          finish(null);
        };
        document.head.appendChild(tag);
      }
    });
    return playerReadyPromise;
  }

  function startProgressPolling() {
    stopProgressPolling();
    pollTimer = setInterval(() => {
      if (isSeekScrubbing || document.hidden) return;
      if (!document.body.classList.contains('on-player-tab') && !document.body.classList.contains('yms-in-pip')) return;
      if (!player || !playerReady || UnifiedPlaybackController.getActiveSource() !== 'youtube') return;
      try {
        const curr = Number(player.getCurrentTime() || 0);
        const dur = Number(player.getDuration() || (currentTrack ? currentTrack.duration : 0) || 0);
        if (dur > 0) {
          if (currentTrack && !currentTrack.duration) currentTrack.duration = dur;
          updateWaveformProgress(curr / dur);
          const secC = Math.floor(curr);
          const secD = Math.floor(dur);
          if (secC !== lastYtSecCurr) {
            lastYtSecCurr = secC;
            const cEl = document.getElementById('time-curr');
            if (cEl) cEl.innerText = fmtTime(curr);
          }
          if (secD !== lastYtSecDur) {
            lastYtSecDur = secD;
            const dEl = document.getElementById('time-dur');
            if (dEl) dEl.innerText = fmtTime(dur);
          }
        }
      } catch (e) {}
    }, 250);
  }

  function stopProgressPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function handlePlayerStateChange(event) {
    if (UnifiedPlaybackController.getActiveSource() !== 'youtube') {
      try { event.target.pauseVideo(); } catch (e) {}
      return;
    }

    const YTS = window.YT ? window.YT.PlayerState : { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
    if (event.data === YTS.PLAYING) {
      clearAutoplayStallTimer();
      state = 'PLAYING';
      consecutiveErrorSkips = 0;
      errorStreakIds.clear();
      if (pendingYtAutoSkipTimer) { clearTimeout(pendingYtAutoSkipTimer); pendingYtAutoSkipTimer = null; }
      document.body.classList.remove('yt-interaction-needed');
      if (!audio.paused) audio.pause();
      if (pendingRestoreSeek && pendingRestoreSeek.source === 'youtube' && currentTrack && pendingRestoreSeek.trackKey === currentTrack.videoId) {
        const targetPos = Number(pendingRestoreSeek.position || 0);
        pendingRestoreSeek = null;
        if (targetPos > 0.5) {
          try { event.target.seekTo(targetPos, true); } catch (e) {}
        }
      }
      let discoveredDuration = false;
      try {
        const realDur = Number(event.target.getDuration() || 0);
        if (realDur > 0 && currentTrack) {
          if (Math.abs((currentTrack.duration || 0) - realDur) > 0.5) {
            discoveredDuration = true;
          }
          currentTrack.duration = realDur;
          upsertVideoMeta(currentTrack);
          saveVideoMetaCache();
          lastYtSecDur = Math.floor(realDur);
          const durEl = document.getElementById('time-dur');
          if (durEl) durEl.innerText = fmtTime(realDur);
        }
      } catch (e) {}
      syncPlaybackUI(true);
      if (discoveredDuration && typeof syncWebViewMediaSession === 'function') {
        syncWebViewMediaSession(true, true);
      }
      startProgressPolling();
      if (typeof scheduleSavePlaybackState === 'function') scheduleSavePlaybackState(500);
    } else if (event.data === YTS.PAUSED) {
      clearAutoplayStallTimer();
      state = 'PAUSED';
      syncPlaybackUI(false);
      stopProgressPolling();
      if (typeof savePlaybackStateNow === 'function') savePlaybackStateNow();
    } else if (event.data === YTS.BUFFERING) {
      state = 'BUFFERING';
      if (!audio.paused) audio.pause();
      statusBadge.innerText = 'Đang tải...';
      if (typeof syncWebViewMediaSession === 'function') {
        syncWebViewMediaSession(false, false);
      }
    } else if (event.data === YTS.CUED) {
      state = 'PAUSED';
      if (cuedAutoPlayAttemptToken !== ytLoadToken) {
        cuedAutoPlayAttemptToken = ytLoadToken;
        try { event.target.playVideo(); } catch (e) {}
      } else {
        syncPlaybackUI(false);
      }
    } else if (event.data === YTS.ENDED) {
      clearAutoplayStallTimer();
      state = 'ENDED';
      stopProgressPolling();
      if (sleepTimerType === 'eot') {
        setSleepTimer('off');
        syncPlaybackUI(false);
      } else if (repeatMode === 2 && currentTrack) {
        seekTo(0);
        play();
      } else {
        syncPlaybackUI(false);
        UnifiedPlaybackController.playNext({ isAutoEnded: true });
      }
    }
  }

  function handlePlayerError(event) {
    clearAutoplayStallTimer();
    const errYtToken = ytLoadToken;
    const errGlobalToken = playbackToken;
    state = 'ERROR';
    stopProgressPolling();
    syncPlaybackUI(false);
    const code = event ? event.data : 0;
    let reason = 'Video không thể phát';
    if (code === 101 || code === 150) {
      reason = 'Chủ sở hữu video không cho phép phát nhúng (Mã 150)';
    } else if (code === 153) {
      reason = 'Lỗi cấu hình trình phát nhúng YouTube / thiếu Referer (Mã 153)';
    } else if (code === 100) {
      reason = 'Video đã bị xóa hoặc ở chế độ riêng tư';
    } else if (code === 2) {
      reason = 'ID video YouTube không hợp lệ';
    } else if (code === 5) {
      reason = 'Lỗi trình phát HTML5 WebView';
    }

    const isVideoUnavailable = (code === 100 || code === 2);
    const isConfigError = (code === 153);
    if (currentTrack && !isConfigError) {
      if (currentTrack.videoId) {
        errorStreakIds.add(currentTrack.videoId);
      }
      currentTrack.embeddable = false;
      if (isVideoUnavailable) currentTrack.unavailable = true;
      currentTrack.unavailableReason = reason;
      upsertVideoMeta(currentTrack);
      saveVideoMetaCache();
      if (typeof UnifiedPlaybackController.markQueueTrackUnplayable === 'function' && currentTrack.videoId) {
        UnifiedPlaybackController.markQueueTrackUnplayable(currentTrack.videoId, isVideoUnavailable, reason);
      }
      renderYouTubeResults();
      if (typeof window.YouTubeLibraryModule !== 'undefined' && window.YouTubeLibraryModule.markTrackUnplayable) {
        window.YouTubeLibraryModule.markTrackUnplayable(currentTrack.videoId, isVideoUnavailable, reason);
      }
    }

    if (isConfigError) {
      consecutiveErrorSkips = 0;
      errorStreakIds.clear();
      statusBadge.innerText = 'Lỗi phát';
      showToast(reason);
      return;
    }

    const qState = (typeof UnifiedPlaybackController.getQueueState === 'function')
      ? UnifiedPlaybackController.getQueueState()
      : { items: [] };
    const qLen = Array.isArray(qState.items) ? qState.items.length : 0;
    const maxSkips = Math.min(Math.max(qLen, 3), 15);
    const canSkipNext = (typeof UnifiedPlaybackController.hasPlayableNextAfter === 'function')
      ? UnifiedPlaybackController.hasPlayableNextAfter(errorStreakIds)
      : (qLen > 1);

    if (canSkipNext && consecutiveErrorSkips < maxSkips) {
      consecutiveErrorSkips++;
      showToast(`${reason} — chuyển bài tiếp`);
      if (pendingYtAutoSkipTimer) clearTimeout(pendingYtAutoSkipTimer);
      pendingYtAutoSkipTimer = setTimeout(() => {
        pendingYtAutoSkipTimer = null;
        if (errYtToken !== ytLoadToken || errGlobalToken !== playbackToken) return;
        if (UnifiedPlaybackController.getActiveSource() === 'youtube') {
          UnifiedPlaybackController.playNext({ isAutoSkip: true, skipVideoIds: new Set(errorStreakIds) });
        }
      }, 1100);
    } else {
      consecutiveErrorSkips = 0;
      errorStreakIds.clear();
      statusBadge.innerText = 'Lỗi phát';
      showToast(qLen > 1 ? `${reason} — hết bài phát tiếp` : reason);
    }
  }

  async function loadAndPlay(track, options = {}) {
    if (!track) return;
    const myYtToken = ++ytLoadToken;
    const myGlobalToken = playbackToken;
    clearAutoplayStallTimer();
    lastOnReadyConsumeToken = 0;
    if (pendingYtAutoSkipTimer) { clearTimeout(pendingYtAutoSkipTimer); pendingYtAutoSkipTimer = null; }
    lastYtSecCurr = -1;
    lastYtSecDur = -1;

    const isAutoSkip = !!(options && options.isAutoSkip);
    if (!isAutoSkip) {
      consecutiveErrorSkips = 0;
      errorStreakIds.clear();
    }
    const validId = extractYouTubeVideoId(track.videoId || track.url || '');
    if (!validId) {
      currentTrack = { ...track, embeddable: false, unavailable: true };
      handlePlayerError({ data: 2 });
      return;
    }
    track.videoId = validId;
    if (!navigator.onLine) {
      syncPlaybackUI(false);
      showToast('Không có mạng để phát YouTube');
      return;
    }
    const startSec = Math.max(0, Number((options && options.startSeconds) || 0));
    currentTrack = track;
    pendingVideoId = validId;
    pendingStartSeconds = startSec;
    state = 'BUFFERING';
    statusBadge.innerText = 'Đang tải...';

    const p = await ensurePlayerReady();
    if (myYtToken !== ytLoadToken || myGlobalToken !== playbackToken || UnifiedPlaybackController.getActiveSource() !== 'youtube') {
      pendingVideoId = null;
      pendingStartSeconds = 0;
      return;
    }
    if (!p || !playerReady) {
      pendingVideoId = null;
      pendingStartSeconds = 0;
      state = 'ERROR';
      syncPlaybackUI(false);
      showToast('Trình phát chưa sẵn sàng');
      return;
    }

    pendingVideoId = null;
    pendingStartSeconds = 0;
    try {
      const ifr = (typeof p.getIframe === 'function') ? p.getIframe() : document.getElementById('yt-iframe-target');
      if (ifr && ifr.tagName === 'IFRAME') {
        ifr.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      }
      if (lastOnReadyConsumeToken !== myYtToken) {
        p.loadVideoById({ videoId: validId, startSeconds: startSec });
        p.playVideo();
      }
    } catch (e) {}
    scheduleAutoplayStallCheck(myYtToken, myGlobalToken);
    startProgressPolling();
  }

  function play() {
    if (player && playerReady) {
      try {
        const vData = (typeof player.getVideoData === 'function') ? player.getVideoData() : null;
        const loadedVid = vData && vData.video_id ? vData.video_id : '';
        if (state !== 'ERROR' && loadedVid && (!currentTrack || loadedVid === currentTrack.videoId)) {
          player.playVideo();
          scheduleAutoplayStallCheck(ytLoadToken, playbackToken);
          return;
        }
      } catch (e) {}
    }
    if (currentTrack) {
      const resumeSec = (pendingRestoreSeek && pendingRestoreSeek.source === 'youtube' && pendingRestoreSeek.trackKey === currentTrack.videoId)
        ? Number(pendingRestoreSeek.position || 0)
        : 0;
      pendingRestoreSeek = null;
      loadAndPlay(currentTrack, { startSeconds: resumeSec });
    }
  }

  function pause() {
    ytLoadToken++;
    pendingVideoId = null;
    pendingStartSeconds = 0;
    clearAutoplayStallTimer();
    if (pendingYtAutoSkipTimer) { clearTimeout(pendingYtAutoSkipTimer); pendingYtAutoSkipTimer = null; }
    stopProgressPolling();
    state = 'PAUSED';
    if (player && playerReady) {
      try { player.pauseVideo(); } catch (e) {}
    }
  }

  function seekTo(seconds) {
    const target = Math.max(0, seconds);
    if (player && playerReady) {
      try {
        player.seekTo(target, true);
        const dur = getDuration();
        if (dur > 0) updateWaveformProgress(target / dur);
        if (typeof syncWebViewMediaSession === 'function') {
          syncWebViewMediaSession(isPlaying(), true);
        }
      } catch (e) {}
    } else if (currentTrack) {
      pendingRestoreSeek = { source: 'youtube', trackKey: currentTrack.videoId, position: target };
    }
  }

  function getCurrentTime() {
    if (player && playerReady) {
      try { return Number(player.getCurrentTime() || 0); } catch (e) {}
    }
    if (currentTrack && pendingRestoreSeek && pendingRestoreSeek.source === 'youtube' && pendingRestoreSeek.trackKey === currentTrack.videoId) {
      return Number(pendingRestoreSeek.position || 0);
    }
    return 0;
  }

  function getDuration() {
    if (player && playerReady) {
      try {
        const d = Number(player.getDuration() || 0);
        if (d > 0) return d;
      } catch (e) {}
    }
    return currentTrack ? (currentTrack.duration || 0) : 0;
  }

  function getPlaybackRate() {
    if (player && playerReady && typeof player.getPlaybackRate === 'function') {
      try {
        const r = Number(player.getPlaybackRate());
        if (Number.isFinite(r) && r > 0) return Math.min(3.0, Math.max(0.25, r));
      } catch (e) {}
    }
    return 1.0;
  }

  function isPlaying() {
    return state === 'PLAYING';
  }

  function isBuffering() {
    return state === 'BUFFERING';
  }

  function getCurrentTrack() {
    return currentTrack;
  }

  function restorePausedTrack(track) {
    ytLoadToken++;
    pendingVideoId = null;
    pendingStartSeconds = 0;
    stopProgressPolling();
    currentTrack = track || null;
    state = 'PAUSED';
  }

  function getResults() {
    return currentResults;
  }

  function getNextPageToken() {
    return nextPageToken;
  }

  function getLastQuery() {
    return lastQuery;
  }

  function getQuotaStatus() {
    return { ...quotaState };
  }

  function isQuotaExceeded() {
    checkAutoQuotaRecovery(true);
    return !!quotaState.exceeded;
  }

  function getCacheStats() {
    return {
      searchCount: memoryCache.size,
      metaCount: videoMetaCache.size,
      historyCount: getSearchHistory().length
    };
  }

  function clearCaches() {
    memoryCache.clear();
    videoMetaCache.clear();
    safeSetStorage(CACHE_STORAGE_KEY, '{}');
    safeSetStorage(META_CACHE_STORAGE_KEY, '{}');
    try { localStorage.removeItem(LEGACY_CACHE_KEY); } catch (e) {}
  }

  function clearSearchHistory() {
    try { localStorage.removeItem(HISTORY_STORAGE_KEY); } catch (e) {}
  }

  return {
    getApiKey,
    getSearchHistory,
    getCacheStats,
    collectAllCachedTracks,
    clearCaches,
    clearSearchHistory,
    searchVideos,
    loadAndPlay,
    play,
    pause,
    seekTo,
    getCurrentTime,
    getDuration,
    getPlaybackRate,
    isPlaying,
    isBuffering,
    getCurrentTrack,
    restorePausedTrack,
    getResults,
    getNextPageToken,
    getLastQuery,
    getQuotaStatus,
    isQuotaExceeded,
    checkAutoQuotaRecovery,
    recoverFromQuotaExceeded
  };
})();
window.YouTubeEngine = YouTubeEngine;

/* --------------------------------------------------------------------------
   2. YOUTUBE TAB UI CONTROLLER (600ms Debounce, Min 2 Chars, Cache & Quota Banner)
   -------------------------------------------------------------------------- */
let ytSearchDebounceTimer = null;
const YT_SEARCH_DEBOUNCE_MS = 600;
const YT_MIN_SEARCH_CHARS = 2;

function updateYouTubeOfflineBanner() {
  const banner = document.getElementById('yt-offline-banner');
  if (banner) banner.style.display = navigator.onLine ? 'none' : 'block';
}
window.updateYouTubeOfflineBanner = updateYouTubeOfflineBanner;

function formatResetTimeLabel(targetMs) {
  if (!targetMs || targetMs <= Date.now()) return 'ngay bây giờ';
  try {
    const d = new Date(targetMs);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `khoảng ${hh}:${mm}`;
  } catch (e) {
    return 'sau ít phút';
  }
}

function updateYouTubeQuotaBanner() {
  const banner = document.getElementById('yt-quota-banner');
  if (!banner) return;
  const qStatus = YouTubeEngine.getQuotaStatus();
  if (!qStatus.exceeded) {
    banner.style.display = 'none';
    return;
  }
  banner.style.display = 'block';
  const descEl = document.getElementById('yt-quota-banner-desc');
  if (descEl) {
    const probeReady = Date.now() >= (qStatus.nextRetryAt || 0);
    const resetHint = formatResetTimeLabel(qStatus.pacificResetAt);
    descEl.innerText = probeReady
      ? `Đã tự động dùng dữ liệu cache. Hệ thống đã sẵn sàng kiểm tra khôi phục API — bấm "Thử lại" hoặc tìm kiếm để kết nối lại (làm mới định kỳ ${resetHint}).`
      : `Đang dùng cache. API khôi phục lúc ${resetHint}.`;
  }
}
window.updateYouTubeQuotaBanner = updateYouTubeQuotaBanner;

async function retryYouTubeQuotaRecovery() {
  vibrate();
  const inp = document.getElementById('yt-search-input');
  const query = ((inp ? inp.value : '') || YouTubeEngine.getLastQuery() || 'V-Pop Hit Mới Nhất').trim();
  showToast('Đang kiểm tra API...');
  await executeYouTubeSearch(query, true, true);
}
window.retryYouTubeQuotaRecovery = retryYouTubeQuotaRecovery;

function renderYouTubeHistoryChips() {
  const box = document.getElementById('yt-history-chips');
  if (!box) return;
  const hist = YouTubeEngine.getSearchHistory();
  const sig = hist.join('\u0001');
  if (box._lastHistSig === sig) return;
  box._lastHistSig = sig;
  if (!hist.length) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'flex';
  box.innerHTML = hist.map(q =>
    `<button type="button" class="yt-chip history-chip" data-query="${escapeHtml(q)}" onclick="quickYouTubeQuery(this.dataset.query)">${ymsIcon('history', 12)} ${escapeHtml(q)}</button>`
  ).join('');
}
window.renderYouTubeHistoryChips = renderYouTubeHistoryChips;

function syncClearSearchButtonVisibility() {
  const clearBtn = document.getElementById('yt-clear-btn');
  if (!clearBtn) return;
  const inp = document.getElementById('yt-search-input');
  const hasText = !!(inp && inp.value && inp.value.length > 0);
  const inSearch = typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.getCurrentSubTab && YouTubeLibraryModule.getCurrentSubTab() === 'search';
  clearBtn.classList.toggle('visible', hasText || inSearch);
  clearBtn.title = hasText ? 'Xóa từ khóa tìm kiếm' : 'Đóng tìm kiếm';
  clearBtn.setAttribute('aria-label', clearBtn.title);
}
window.syncClearSearchButtonVisibility = syncClearSearchButtonVisibility;

function onYouTubeSearchInput(val) {
  syncClearSearchButtonVisibility();

  if (ytSearchDebounceTimer) {
    clearTimeout(ytSearchDebounceTimer);
    ytSearchDebounceTimer = null;
  }

  const raw = val || '';
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  const curYtSub = (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.getCurrentSubTab)
    ? YouTubeLibraryModule.getCurrentSubTab()
    : 'discover';

  // Unified top search bar: when browsing Library, live-filter in place (unless user pastes a YouTube URL)
  if (curYtSub === 'library' && !extractYouTubeVideoId(trimmed)) {
    if (typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.setLibraryFilterQuery === 'function') {
      YouTubeLibraryModule.setLibraryFilterQuery(trimmed);
    }
    return;
  }

  if (!trimmed) return;

  if (extractYouTubeVideoId(trimmed)) {
    ytSearchDebounceTimer = setTimeout(() => {
      if (curYtSub === 'library' && typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.enterSearchMode === 'function') {
        YouTubeLibraryModule.enterSearchMode();
      }
      executeYouTubeSearch(trimmed, true);
    }, 250);
    return;
  }

  if (trimmed.length < YT_MIN_SEARCH_CHARS) {
    return;
  }

  ytSearchDebounceTimer = setTimeout(() => {
    executeYouTubeSearch(trimmed, true);
  }, YT_SEARCH_DEBOUNCE_MS);
}
window.onYouTubeSearchInput = onYouTubeSearchInput;

function quickYouTubeQuery(q, preferredType = null) {
  if (ytSearchDebounceTimer) {
    clearTimeout(ytSearchDebounceTimer);
    ytSearchDebounceTimer = null;
  }
  if (typeof window.YouTubeLibraryModule !== 'undefined') {
    if (preferredType && typeof window.YouTubeLibraryModule.setSearchTypeSilent === 'function') {
      window.YouTubeLibraryModule.setSearchTypeSilent(preferredType);
    }
    if (typeof window.YouTubeLibraryModule.enterSearchMode === 'function') {
      window.YouTubeLibraryModule.enterSearchMode();
    }
  }
  const inp = document.getElementById('yt-search-input');
  if (inp) inp.value = q;
  syncClearSearchButtonVisibility();
  executeYouTubeSearch(q, true);
  vibrate();
}
window.quickYouTubeQuery = quickYouTubeQuery;

function clearYouTubeSearch() {
  if (ytSearchDebounceTimer) {
    clearTimeout(ytSearchDebounceTimer);
    ytSearchDebounceTimer = null;
  }
  const inp = document.getElementById('yt-search-input');
  const hasText = !!(inp && inp.value && inp.value.length > 0);
  const curYtSub = (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.getCurrentSubTab)
    ? YouTubeLibraryModule.getCurrentSubTab()
    : 'discover';
  if (hasText) {
    inp.value = '';
    if (curYtSub === 'library') {
      if (typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.setLibraryFilterQuery === 'function') {
        YouTubeLibraryModule.setLibraryFilterQuery('');
      }
      syncClearSearchButtonVisibility();
      return;
    }
    try { inp.focus({ preventScroll: true }); } catch (e) {}
    if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.enterSearchMode === 'function') {
      window.YouTubeLibraryModule.enterSearchMode();
    }
    syncClearSearchButtonVisibility();
    return;
  }
  if (curYtSub === 'library') {
    if (typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.setLibraryFilterQuery === 'function') {
      YouTubeLibraryModule.setLibraryFilterQuery('');
    }
    syncClearSearchButtonVisibility();
    return;
  }
  if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.exitSearchMode === 'function') {
    window.YouTubeLibraryModule.exitSearchMode();
  }
  syncClearSearchButtonVisibility();
}
window.clearYouTubeSearch = clearYouTubeSearch;

let isLoadingYouTubeSearchMore = false;
async function executeYouTubeSearch(query, resetList = true, forceRetry = false) {
  if (ytSearchDebounceTimer) {
    clearTimeout(ytSearchDebounceTimer);
    ytSearchDebounceTimer = null;
  }

  const clean = (query || '').trim().replace(/\s+/g, ' ');
  if (!clean) return;

  if (!extractYouTubeVideoId(clean) && clean.length < YT_MIN_SEARCH_CHARS) {
    showToast('Nhập ít nhất 2 ký tự');
    return;
  }

  if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.enterSearchMode === 'function') {
    window.YouTubeLibraryModule.enterSearchMode();
  }

  if (
    typeof window.YouTubeLibraryModule !== 'undefined' &&
    !extractYouTubeVideoId(clean) &&
    window.YouTubeLibraryModule.getSearchType() !== 'video'
  ) {
    await window.YouTubeLibraryModule.executeTypedSearch(clean, resetList, forceRetry);
    return;
  }
  if (typeof window.YouTubeLibraryModule !== 'undefined') {
    window.YouTubeLibraryModule.clearSearchDrilldownUI();
  }

  if (
    resetList &&
    !forceRetry &&
    !YouTubeEngine.isQuotaExceeded() &&
    clean.toLowerCase() === (YouTubeEngine.getLastQuery() || '').toLowerCase() &&
    YouTubeEngine.getResults().length > 0
  ) {
    renderYouTubeResults();
    if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.syncSearchSentinel === 'function') {
      window.YouTubeLibraryModule.syncSearchSentinel({ loading: false, error: '' });
    }
    return;
  }

  if (!resetList && isLoadingYouTubeSearchMore) return;

  const listEl = document.getElementById('yt-results-list');

  if (resetList && listEl) {
    listEl.innerHTML = '<div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div>';
    if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.syncSearchSentinel === 'function') {
      window.YouTubeLibraryModule.syncSearchSentinel({ loading: false, error: '' });
    }
  } else if (!resetList) {
    isLoadingYouTubeSearchMore = true;
    if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.syncSearchSentinel === 'function') {
      window.YouTubeLibraryModule.syncSearchSentinel({ loading: true, error: '' });
    }
  }

  try {
    const pageTok = resetList ? null : YouTubeEngine.getNextPageToken();
    const res = await YouTubeEngine.searchVideos(clean, pageTok, forceRetry);
    updateYouTubeQuotaBanner();
    renderYouTubeHistoryChips();
    renderYouTubeResults(res.cacheMode || null);
    isLoadingYouTubeSearchMore = false;
    if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.syncSearchSentinel === 'function') {
      window.YouTubeLibraryModule.syncSearchSentinel({ loading: false, error: '' });
    }
  } catch (err) {
    isLoadingYouTubeSearchMore = false;
    if (err && err.name === 'AbortError') return;
    updateYouTubeQuotaBanner();
    if (!resetList && YouTubeEngine.getResults().length > 0) {
      const msg = (err && err.message === 'OFFLINE')
        ? 'Ngoại tuyến'
        : (err?.message || 'Lỗi tải thêm kết quả');
      if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.syncSearchSentinel === 'function') {
        window.YouTubeLibraryModule.syncSearchSentinel({ loading: false, error: msg });
      }
      return;
    }
    if (!listEl) return;
    if (err && err.message === 'MISSING_API_KEY') {
      listEl.innerHTML = `
        <div class="ytm-empty-box">
          <div style="font-weight:800; color:var(--primary);">Cần đăng nhập Google YouTube Music</div>
          <div style="font-size:12px;">Kết nối tài khoản Google để tìm kiếm bài hát, nghệ sĩ &amp; album (hoặc dán link YouTube để phát ngay).</div>
          <button type="button" class="btn-tool active" style="min-height:40px;" onclick="openYouTubeAccountSheet()">Kết nối Google</button>
        </div>
      `;
    } else if (err && err.message === 'OFFLINE') {
      listEl.innerHTML = '<div class="ytm-empty-box is-warn">Không có kết nối Internet. Vui lòng kiểm tra mạng để tìm kiếm YouTube.</div>';
    } else if (err && /referer|referrer|blocked|api\s*key|forbidden/i.test(err.message || '')) {
      listEl.innerHTML = `
        <div class="ytm-empty-box">
          <div class="ytm-warn-heading">API Key bị giới hạn bởi Google Cloud</div>
          <div style="font-size:12px;">${escapeHtml(err.message)}. Hãy đăng nhập Google hoặc dán trực tiếp link YouTube để phát ngay.</div>
          <button type="button" class="btn-tool active" style="min-height:40px;" onclick="openYouTubeAccountSheet()">Đăng nhập Google (OAuth)</button>
        </div>
      `;
    } else {
      listEl.innerHTML = `<div class="ytm-empty-box is-error">Lỗi tìm kiếm YouTube: ${escapeHtml(err.message || 'Không xác định')}</div>`;
    }
  }
}
window.executeYouTubeSearch = executeYouTubeSearch;

async function loadMoreYouTubeResults() {
  if (typeof window.YouTubeLibraryModule !== 'undefined' && window.YouTubeLibraryModule.hasActiveTypedOrDrilldownMore()) {
    await window.YouTubeLibraryModule.loadMoreSearchOrDrilldown();
    return;
  }
  const q = YouTubeEngine.getLastQuery();
  const tok = YouTubeEngine.getNextPageToken();
  if (!q || !tok || isLoadingYouTubeSearchMore) return;
  await executeYouTubeSearch(q, false);
}
window.loadMoreYouTubeResults = loadMoreYouTubeResults;

function patchYouTubeCardStatesInContainer(containerEl) {
  if (!containerEl) return;
  const activeYt = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube')
    ? YouTubeEngine.getCurrentTrack()
    : null;
  const activeVid = activeYt && activeYt.videoId ? activeYt.videoId : '';
  const cards = containerEl.querySelectorAll('.yt-result-card[data-vid]');
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const vid = card.dataset.vid || '';
    const isCurrent = !!(activeVid && vid && activeVid === vid);
    if (card.classList.contains('is-playing') !== isCurrent) {
      card.classList.toggle('is-playing', isCurrent);
    }
    const titleEl = card.querySelector('.song-card-title');
    if (titleEl) {
      const nextColor = isCurrent ? 'var(--primary)' : '';
      if (titleEl.style.color !== nextColor) titleEl.style.color = nextColor;
    }
    const favBtn = card.querySelector('.yt-icon-btn[data-action="fav"]');
    if (favBtn && vid) {
      const isFav = (typeof favorites !== 'undefined') ? favorites.has(`yt:${vid}`) : false;
      if (favBtn.classList.contains('fav-active') !== isFav) favBtn.classList.toggle('fav-active', isFav);
      const nextHeart = isFav ? ymsIcon('heart', 17) : ymsIcon('heartOutline', 17);
      if (favBtn.innerHTML !== nextHeart) favBtn.innerHTML = nextHeart;
    }
  }
}

function renderYouTubeResults(cacheMode = null) {
  const listEl = document.getElementById('yt-results-list');
  if (!listEl) return;
  const results = YouTubeEngine.getResults();
  const lastQ = YouTubeEngine.getLastQuery();
  if (!results.length) {
    listEl._ytResultsSig = '';
    if (!lastQ) {
      listEl.innerHTML = '<div class="ytm-empty-box">Nhập tên bài hát, nghệ sĩ, album hoặc dán liên kết YouTube để bắt đầu tìm kiếm.</div>';
      return;
    }
    const emptyMsg = YouTubeEngine.isQuotaExceeded()
      ? 'Hết quota API. Dán link YouTube để phát.'
      : 'Không tìm thấy nhạc phù hợp';
    listEl.innerHTML = `<div class="ytm-empty-box">${emptyMsg}</div>`;
    return;
  }

  const structSig = results.map(it =>
    `${it.videoId}|${it.embeddable === false ? 0 : 1}|${it.duration || 0}|${it.title || ''}`
  ).join('\n');
  if (listEl._ytResultsSig === structSig && listEl.querySelector('.ytm-tracks-container')) {
    patchYouTubeCardStatesInContainer(listEl);
    return;
  }
  listEl._ytResultsSig = structSig;

  const activeYt = UnifiedPlaybackController.getActiveSource() === 'youtube' ? YouTubeEngine.getCurrentTrack() : null;
  const surface = document.createElement('div');
  surface.className = 'ytm-tracks-container';

  results.forEach((item, idx) => {
    const isCurrent = activeYt && activeYt.videoId === item.videoId;
    const isBlocked = item.embeddable === false;
    const isFav = favorites.has(`yt:${item.videoId}`);
    const card = document.createElement('div');
    card.className = `yt-result-card${isCurrent ? ' is-playing' : ''}${isBlocked ? ' is-unplayable' : ''}`;
    card.dataset.vid = item.videoId || '';

    const durStr = item.duration > 0 ? fmtTime(item.duration) : 'YT';
    const subText = isBlocked
      ? `Không nhúng được · ${item.channelTitle || 'YouTube'}`
      : (item.channelTitle || 'YouTube');

    card.innerHTML = `
      <div class="yt-thumb-wrap">
        <img class="yt-thumb-img" src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;">
        <span class="yt-dur-badge">${durStr}</span>
      </div>
      <div class="song-info">
        <span class="song-card-title" style="${isCurrent ? 'color:var(--primary);' : ''}">${escapeHtml(item.title)}</span>
        <span class="song-card-sub">${escapeHtml(subText)}</span>
      </div>
      <div class="yt-card-actions" onclick="event.stopPropagation();">
        <button type="button" class="yt-icon-btn ${isFav ? 'fav-active' : ''}" data-action="fav" aria-label="Yêu thích" title="Yêu thích" onclick="YouTubePlayerBridge.toggleFavorite(YouTubeEngine.getResults()[${idx}], this)">${isFav ? ymsIcon('heart', 17) : ymsIcon('heartOutline', 17)}</button>
        <button type="button" class="yt-icon-btn" aria-label="Thêm vào Playlist YouTube" title="Thêm vào Playlist YouTube" onclick="YouTubeLibraryModule.openAddToYouTubePlaylistModal(YouTubeEngine.getResults()[${idx}])" style="font-size:11px; font-weight:800;">+YT</button>
        <button type="button" class="yt-icon-btn" aria-label="Thêm vào Playlist YMS" title="Thêm vào Playlist YMS" onclick="openAddTrackToPlaylistModal(buildUnifiedTrackDescriptorFromYouTube(YouTubeEngine.getResults()[${idx}]))">+</button>
      </div>
    `;

    card.onclick = () => {
      vibrate();
      UnifiedPlaybackController.playYouTubeTrack(item, results, idx, null);
      setTab('player', document.querySelectorAll('.nav-item')[0]);
    };

    surface.appendChild(card);
  });

  listEl.innerHTML = '';
  listEl.appendChild(surface);
}
window.renderYouTubeResults = renderYouTubeResults;

function confirmYouTubeInteractiveFrame() {
  document.body.classList.remove('yt-interaction-needed');
  YouTubeEngine.play();
}
window.confirmYouTubeInteractiveFrame = confirmYouTubeInteractiveFrame;

/* --------------------------------------------------------------------------
   3. YOUTUBE OAUTH, API CLIENT, ACCOUNT & PLAYER BRIDGE
   -------------------------------------------------------------------------- */
var YouTubeOAuthModule = (() => {
  try { localStorage.removeItem('yms_yt_oauth_client_id'); } catch (e) {}

  const GOOGLE_CLIENT_ID = (
    typeof window !== 'undefined' &&
    window.YMS_CONFIG &&
    window.YMS_CONFIG.oauth &&
    window.YMS_CONFIG.oauth.webClientId
  ) || '620446174502-ff8rf66n514sbf3fl4fqna17u3pouie8.apps.googleusercontent.com';
  const OAUTH_SCOPES = [
    'https://www.googleapis.com/auth/youtube',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email'
  ].join(' ');
  const SW_SCRIPT_PATH = (typeof window !== 'undefined' && window.YMS_CONFIG && window.YMS_CONFIG.swPath) || './yms-auth-sw.js';
  const EXPIRY_SKEW_MS = 45 * 1000;

  let accessToken = null;
  let tokenExpiresAt = 0;
  let userSub = '';
  let userEmail = '';
  let userName = '';
  let userPicture = '';
  let identityState = null;
  let youtubeAuthState = null;
  let grantedScopes = '';
  let authStatus = 'disconnected';
  let hasPersistentSession = false;
  let hasRefreshToken = false;
  let lastRefreshTransient = false;
  let clientConfigured = true;
  let persistenceMode = 'initializing';
  let syncMessage = 'Chưa kết nối';
  let lastAuthError = '';
  let initialHydrationDone = false;
  let explicitlySignedOut = false;
  let sessionGeneration = 0;
  let lastResumeCheckAt = 0;
  let expiryTimerId = null;

  const pendingRefreshResolvers = new Map();
  let refreshSeq = 0;
  let inFlightNormalRefresh = null;
  let inFlightForceRefresh = null;
  let inFlightHydration = null;
  let initPromise = null;
  let resumeHooksAttached = false;

  function sanitizeAuthError(msg) {
    const raw = String(msg || '').trim();
    if (!raw) return '';
    return raw
      .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
      .replace(/ya29\.[A-Za-z0-9._\-]+/g, '[REDACTED_TOKEN]')
      .replace(/(access_token|refresh_token|id_token|client_secret)=([^&\s]+)/gi, '$1=[REDACTED]');
  }

  function normalizeExpiresAtMs(rawVal, fallbackSec = 0) {
    const n = Number(rawVal || 0);
    if (Number.isFinite(n) && n > 0) {
      return (n > 1e9 && n < 1e12) ? Math.round(n * 1000) : Math.round(n);
    }
    const sec = Number(fallbackSec || 0);
    if (Number.isFinite(sec) && sec > 0) {
      return Date.now() + Math.max(60, sec) * 1000;
    }
    return 0;
  }

  function decodeJwtPayloadNoVerify(jwt) {
    try {
      const parts = String(jwt || '').split('.');
      if (parts.length < 2) return null;
      let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      const jsonStr = decodeURIComponent(escape(atob(b64)));
      return JSON.parse(jsonStr);
    } catch (e) {
      return null;
    }
  }

  function hasYouTubeScope(scopesStr) {
    return String(scopesStr || '').toLowerCase().includes('https://www.googleapis.com/auth/youtube');
  }

  function cancelAllPendingRefreshes(resolveValue = null) {
    for (const [key, entry] of pendingRefreshResolvers.entries()) {
      clearTimeout(entry.timerId);
      pendingRefreshResolvers.delete(key);
      try { entry.resolve(resolveValue); } catch (e) {}
    }
    inFlightNormalRefresh = null;
    inFlightForceRefresh = null;
  }

  function clearExpiryTimer() {
    if (expiryTimerId) {
      clearTimeout(expiryTimerId);
      expiryTimerId = null;
    }
  }

  function scheduleProactiveTokenRefresh() {
    clearExpiryTimer();
    if (explicitlySignedOut || !accessToken || !tokenExpiresAt) return;
    const msUntilRenew = Math.max(5000, tokenExpiresAt - Date.now() - 90000);
    expiryTimerId = setTimeout(() => {
      if (explicitlySignedOut) return;
      if (!navigator.onLine) {
        if (hasPersistentSession) {
          authStatus = 'offline_hold';
          syncMessage = 'Ngoại tuyến';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        }
        return;
      }
      if (isNativeSupported() || hasRefreshToken) {
        ensureFreshAccessToken(true).catch(() => {});
      } else {
        // Web GIS has no refresh_token; keep identity & library cached quietly until an interactive YouTube call needs a fresh token.
        accessToken = null;
        tokenExpiresAt = 0;
        clearExpiryTimer();
      }
    }, Math.min(msUntilRenew, 2147483647));
  }

  window.__ymsOnNativeOAuthRefreshResult = function(requestId, snapshot) {
    const key = String(requestId || '');
    const entry = pendingRefreshResolvers.get(key);
    if (entry) {
      pendingRefreshResolvers.delete(key);
      clearTimeout(entry.timerId);
      if (entry.generation !== sessionGeneration || explicitlySignedOut) {
        entry.resolve(null);
        return;
      }
    }
    if (explicitlySignedOut && snapshot && typeof snapshot === 'object') {
      const st = String(snapshot.status || '');
      if (st !== 'disconnected') {
        if (entry) entry.resolve(null);
        return;
      }
    }
    if (snapshot && typeof snapshot === 'object') {
      onNativeAuthStateChanged(snapshot, { suppressInitialLoad: true, fromRefreshCallback: true });
    }
    if (entry) {
      const tok = (snapshot && snapshot.isConnected && snapshot.accessToken && authStatus !== 'reauth_required' && authStatus !== 'disconnected')
        ? String(snapshot.accessToken).trim()
        : null;
      entry.resolve(tok);
    }
  };

  const ANDROID_CLIENT_ID_STORAGE_KEY = 'yms_yt_android_client_id';
  const DEFAULT_ANDROID_CLIENT_ID = (
    typeof window !== 'undefined' &&
    window.YMS_CONFIG &&
    window.YMS_CONFIG.oauth &&
    window.YMS_CONFIG.oauth.androidClientId
  )
    ? String(window.YMS_CONFIG.oauth.androidClientId).trim()
    : '620446174502-20bq7jgu5rh1r1354o76kmgleugp7fqh.apps.googleusercontent.com';

  function buildCapacitorRedirectUri(clientId) {
    const clean = String(clientId || '').trim();
    const prefix = clean.replace(/\.apps\.googleusercontent\.com$/i, '');
    if (prefix && prefix !== clean) {
      return `com.googleusercontent.apps.${prefix}:/oauth2redirect`;
    }
    if (
      typeof window !== 'undefined' &&
      window.YMS_CONFIG &&
      window.YMS_CONFIG.oauth &&
      window.YMS_CONFIG.oauth.androidRedirectUri
    ) {
      return String(window.YMS_CONFIG.oauth.androidRedirectUri).trim();
    }
    return 'com.yms.music:/oauth2redirect';
  }

  const CAPACITOR_REDIRECT_URI = buildCapacitorRedirectUri(DEFAULT_ANDROID_CLIENT_ID);
  let capacitorOAuthHookAttached = false;
  let inFlightCapacitorTokenExchange = null;
  let lastHandledOAuthCallbackUrl = '';
  let memPendingPkceOAuth = null;

  function getBridge() {
    const b = getAndroidBridge();
    if (!b || typeof b.startGoogleOAuthSignIn !== 'function') return null;
    if (typeof b.isNativeOAuthSupported === 'function') {
      try { return b.isNativeOAuthSupported() ? b : null; } catch (e) { return null; }
    }
    return b;
  }

  function isNativeSupported() {
    return !!getBridge();
  }

  function isCapacitorOAuthSupported() {
    try {
      return !!(
        typeof window.YMSNative !== 'undefined' &&
        window.YMSNative &&
        typeof window.YMSNative.isAvailable === 'function' &&
        window.YMSNative.isAvailable() &&
        typeof window.YMSNative.openExternalAuthUrl === 'function'
      );
    } catch (e) {
      return false;
    }
  }

  function validateAndroidClientId(rawVal) {
    const clean = String(rawVal || '').trim();
    if (!clean) {
      return { valid: false, value: '', reason: 'Vui lòng nhập Android OAuth 2.0 Client ID.' };
    }
    if (clean === GOOGLE_CLIENT_ID) {
      return {
        valid: false,
        value: '',
        reason: 'Đây là Web Client ID mặc định. Google yêu cầu Android OAuth 2.0 Client ID (Package: com.yms.music).'
      };
    }
    if (!/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/i.test(clean) || clean.length > 200) {
      return {
        valid: false,
        value: '',
        reason: 'Android OAuth Client ID không đúng định dạng (*.apps.googleusercontent.com).'
      };
    }
    return { valid: true, value: clean, reason: '' };
  }

  function getAndroidClientId() {
    try {
      // Clear any stale manual override so the built-in default Android Client ID is always used
      if (safeGetStorage(ANDROID_CLIENT_ID_STORAGE_KEY, '')) {
        safeSetStorage(ANDROID_CLIENT_ID_STORAGE_KEY, '');
      }
    } catch (e) {}
    const check = validateAndroidClientId(DEFAULT_ANDROID_CLIENT_ID);
    return check.valid ? check.value : '620446174502-20bq7jgu5rh1r1354o76kmgleugp7fqh.apps.googleusercontent.com';
  }

  function setAndroidClientId(rawVal) {
    const clean = String(rawVal || '').trim();
    if (!clean) {
      try { safeSetStorage(ANDROID_CLIENT_ID_STORAGE_KEY, ''); } catch (e) {}
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      return { valid: true, value: DEFAULT_ANDROID_CLIENT_ID };
    }
    const check = validateAndroidClientId(clean);
    if (!check.valid) return check;
    try { safeSetStorage(ANDROID_CLIENT_ID_STORAGE_KEY, check.value); } catch (e) {}
    if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
    return check;
  }

  function submitAndroidClientIdFromUI() {
    const input = document.getElementById('yt-android-client-id-input');
    const check = setAndroidClientId(input ? input.value : '');
    if (!check.valid) {
      authStatus = hasPersistentSession ? 'reauth_required' : 'error';
      syncMessage = 'Client ID chưa hợp lệ';
      lastAuthError = check.reason;
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      showToast(check.reason);
      return false;
    }
    lastAuthError = '';
    connect('select_account consent');
    return true;
  }

  function getClientId() {
    if (isNativeSupported()) return 'native-android-authorization-client';
    if (isCapacitorOAuthSupported()) return getAndroidClientId() || '';
    return GOOGLE_CLIENT_ID;
  }

  const SwAuthClient = (() => {
    const DB_NAME = 'yms_auth_sw_db';
    const DB_VERSION = 1;
    const STORE_KEYS = 'crypto_keys';
    const STORE_AUTH = 'auth_session';
    const KEY_ID = 'session_seal_v1';
    const AUTH_RECORD_ID = 'active';
    const PENDING_OAUTH_RECORD_ID = 'pending_oauth';
    let swWorker = null;
    let swReadyChecked = false;
    let fallbackDbPromise = null;
    let fallbackKeyPromise = null;
    let fallbackMemToken = null;
    let fallbackMemExpiresAt = 0;
    let fallbackMemRefreshToken = null;
    let fallbackMemRefreshClientId = '';
    let fallbackMemRefreshFlow = '';
    let fallbackInFlightRefresh = null;

    function openFallbackDb() {
      if (fallbackDbPromise) return fallbackDbPromise;
      fallbackDbPromise = new Promise((resolve, reject) => {
        try {
          const req = indexedDB.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_KEYS)) db.createObjectStore(STORE_KEYS, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(STORE_AUTH)) db.createObjectStore(STORE_AUTH, { keyPath: 'id' });
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error || new Error('IDB failed'));
        } catch (e) {
          reject(e);
        }
      });
      return fallbackDbPromise;
    }

    function fbGet(storeName, id) {
      return openFallbackDb().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      }));
    }

    function fbPut(storeName, val) {
      return openFallbackDb().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const req = tx.objectStore(storeName).put(val);
        req.onsuccess = () => resolve(true);
        req.onerror = () => reject(req.error);
      }));
    }

    function fbDelete(storeName, id) {
      return openFallbackDb().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const req = tx.objectStore(storeName).delete(id);
        req.onsuccess = () => resolve(true);
        req.onerror = () => reject(req.error);
      }));
    }

    async function fbGetSealKey() {
      if (typeof crypto === 'undefined' || !crypto.subtle) return null;
      if (fallbackKeyPromise) return fallbackKeyPromise;
      fallbackKeyPromise = (async () => {
        try {
          const existing = await fbGet(STORE_KEYS, KEY_ID);
          if (existing && existing.key) return existing.key;
          const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
          await fbPut(STORE_KEYS, { id: KEY_ID, key, createdAt: Date.now() });
          return key;
        } catch (e) {
          fallbackKeyPromise = null;
          return null;
        }
      })();
      return fallbackKeyPromise;
    }

    async function fbSealSecret(secretVal, extraMeta = {}) {
      const clean = secretVal ? String(secretVal).trim() : '';
      if (!clean) return null;
      const key = await fbGetSealKey();
      if (!key) return null;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(clean));
      return { iv: Array.from(iv), cipher: Array.from(new Uint8Array(cipherBuf)), sealedAt: Date.now(), ...extraMeta };
    }

    async function fbUnsealSecret(sealed) {
      if (!sealed || !Array.isArray(sealed.iv) || !Array.isArray(sealed.cipher)) return null;
      const key = await fbGetSealKey();
      if (!key) return null;
      try {
        const plainBuf = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: new Uint8Array(sealed.iv) },
          key,
          new Uint8Array(sealed.cipher)
        );
        const out = new TextDecoder().decode(plainBuf);
        return out && out.trim() ? out.trim() : null;
      } catch (e) {
        return null;
      }
    }

    async function fbSealToken(tok, exp) {
      if (!tok || !exp || Date.now() >= (exp - EXPIRY_SKEW_MS)) return null;
      return fbSealSecret(tok, { expiresAt: Number(exp) });
    }

    async function fbUnsealToken(sealed) {
      if (!sealed || !sealed.expiresAt || Date.now() >= (Number(sealed.expiresAt) - EXPIRY_SKEW_MS)) return null;
      return fbUnsealSecret(sealed);
    }

    function fbIsPermanentOAuthError(status, errData) {
      const code = String((errData && errData.error) || '').toLowerCase().trim();
      const desc = String((errData && errData.error_description) || '').toLowerCase();
      if (code === 'invalid_grant' || code === 'unauthorized_client' || code === 'invalid_client' || code === 'access_denied') {
        return true;
      }
      if ((status === 400 || status === 401) && (desc.includes('revoked') || desc.includes('expired or revoked'))) {
        return true;
      }
      return false;
    }

    async function fbVerifyLive(tok) {
      const headers = { Authorization: `Bearer ${tok}` };
      const uiRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers, cache: 'no-store' });
      if (uiRes.status === 401 || uiRes.status === 403) {
        return { valid: false, revoked: true, reason: 'Phiên đăng nhập Google đã hết hạn hoặc bị thu hồi quyền.' };
      }
      let userInfo = null;
      if (uiRes.ok) {
        try { userInfo = await uiRes.json(); } catch (e) {}
      }
      const ytRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=id&mine=true', { headers, cache: 'no-store' });
      if (ytRes.status === 401) {
        return { valid: false, revoked: true, reason: 'Access Token YouTube không hợp lệ hoặc đã bị thu hồi.' };
      }
      if (ytRes.status === 403) {
        let errData = {};
        try { errData = await ytRes.json(); } catch (e) {}
        const reasons = Array.isArray(errData?.error?.errors) ? errData.error.errors.map(e => String(e.reason || '')) : [];
        if (reasons.includes('insufficientPermissions')) {
          return { valid: false, revoked: true, identityOnly: true, userInfo, reason: 'Tài khoản Google hợp lệ nhưng chưa cấp hoặc đã thu hồi quyền YouTube.' };
        }
      }
      return { valid: true, revoked: false, userInfo };
    }

    async function runIdbFallback(type, payload = {}) {
      const isOnline = payload.isOnline !== false;
      const rec = (await fbGet(STORE_AUTH, AUTH_RECORD_ID).catch(() => null)) || null;
      let identity = rec && rec.identity ? rec.identity : null;
      let ytAuth = rec && rec.youtubeAuth ? rec.youtubeAuth : null;
      let signedOut = !!(rec && rec.explicitlySignedOut);

      if (!signedOut && !fallbackMemRefreshToken && rec && rec.sealedRefreshToken) {
        const unsealedRef = await fbUnsealSecret(rec.sealedRefreshToken);
        if (unsealedRef) {
          fallbackMemRefreshToken = unsealedRef;
          fallbackMemRefreshClientId = String(rec.sealedRefreshToken.clientId || '');
          fallbackMemRefreshFlow = String(rec.sealedRefreshToken.flow || 'capacitor_pkce');
        }
      }

      const hasFbRefresh = () => !signedOut && !!(fallbackMemRefreshToken && fallbackMemRefreshClientId);

      const persistFbRecord = async (sealedTokOverride = undefined, sealedRefOverride = undefined) => {
        const tokValid = !signedOut && !!(fallbackMemToken && fallbackMemExpiresAt > 0 && Date.now() < (fallbackMemExpiresAt - EXPIRY_SKEW_MS));
        const sealedToken = sealedTokOverride !== undefined
          ? sealedTokOverride
          : (tokValid ? await fbSealToken(fallbackMemToken, fallbackMemExpiresAt) : null);
        const sealedRefreshToken = sealedRefOverride !== undefined
          ? sealedRefOverride
          : (hasFbRefresh() ? await fbSealSecret(fallbackMemRefreshToken, { clientId: fallbackMemRefreshClientId, flow: fallbackMemRefreshFlow || 'capacitor_pkce' }) : null);
        await fbPut(STORE_AUTH, {
          id: AUTH_RECORD_ID,
          version: 3,
          explicitlySignedOut: signedOut,
          identity,
          youtubeAuth: ytAuth,
          sealedToken: signedOut ? null : sealedToken,
          sealedRefreshToken: signedOut ? null : sealedRefreshToken,
          updatedAt: Date.now()
        }).catch(() => {});
      };

      const buildFbSnap = (tok, exp) => {
        const tokValid = !signedOut && !!(tok && exp > 0 && Date.now() < (exp - EXPIRY_SKEW_MS));
        const hasRef = hasFbRefresh();
        const hasId = !!(identity && (identity.sub || identity.email));
        const ytOk = !!(ytAuth && ytAuth.authorized && !ytAuth.requiresReauth);
        let status = 'disconnected';
        let syncMsg = 'Chưa kết nối';
        if (signedOut || (!hasId && !tokValid && !hasRef)) {
          status = 'disconnected';
        } else if (tokValid && ytOk) {
          status = isOnline ? 'connected' : 'offline_hold';
          syncMsg = isOnline ? 'Đã kết nối ổn định • IndexedDB' : 'Đang ngoại tuyến — giữ phiên đăng nhập';
        } else if (!isOnline && (hasId || hasRef)) {
          status = 'offline_hold';
          syncMsg = 'Đang ngoại tuyến — giữ tài khoản Google';
        } else if (ytAuth && ytAuth.requiresReauth) {
          status = 'reauth_required';
          syncMsg = ytAuth.reauthReason || 'Phiên Google cần xác thực lại';
        } else if (hasRef) {
          status = 'refreshing';
          syncMsg = 'Đang tự động làm mới phiên Google...';
        } else if (hasId) {
          status = 'reauth_required';
          syncMsg = (ytAuth && ytAuth.reauthReason) || 'Phiên tạm đã hết hạn — chạm Kết nối lại để làm mới';
        }
        return {
          persistenceMode: 'indexeddb-fallback',
          explicitlySignedOut: signedOut,
          status,
          syncMessage: syncMsg,
          hasToken: tokValid,
          hasRefreshToken: hasRef,
          accessToken: tokValid ? tok : null,
          expiresAtMs: tokValid ? exp : 0,
          hasIdentity: hasId,
          hasPersistentSession: !signedOut && (hasId || tokValid || hasRef),
          identity,
          youtubeAuth: ytAuth,
          grantedScopes: (ytAuth && ytAuth.grantedScopes) || '',
          userEmail: (identity && identity.email) || '',
          userName: (identity && identity.name) || '',
          userPicture: (identity && identity.picture) || '',
          userSub: (identity && identity.sub) || '',
          reauthReason: (ytAuth && ytAuth.reauthReason) || ''
        };
      };

      const fbRefreshWithStoredGrant = async () => {
        if (signedOut) return { ok: false, valid: false, signedOut: true, snapshot: buildFbSnap(null, 0) };
        if (!isOnline) return { ok: false, valid: false, transient: true, offline: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
        if (!hasFbRefresh()) return { ok: false, valid: false, noRefreshToken: true, permanent: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
        if (fallbackInFlightRefresh) return fallbackInFlightRefresh;

        fallbackInFlightRefresh = (async () => {
          const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = ctrl ? setTimeout(() => ctrl.abort(), 12000) : null;
          try {
            const bodyParams = new URLSearchParams({
              client_id: fallbackMemRefreshClientId,
              refresh_token: fallbackMemRefreshToken,
              grant_type: 'refresh_token'
            });
            const res = await fetch('https://oauth2.googleapis.com/token', {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: bodyParams.toString(),
              cache: 'no-store',
              signal: ctrl ? ctrl.signal : undefined
            });
            let data = {};
            try { data = await res.json(); } catch (e) {}

            if (res.ok && data && data.access_token) {
              fallbackMemToken = String(data.access_token).trim();
              const expiresInSec = Math.max(60, Number(data.expires_in || 3600));
              fallbackMemExpiresAt = Date.now() + expiresInSec * 1000;
              if (data.refresh_token && String(data.refresh_token).trim()) {
                fallbackMemRefreshToken = String(data.refresh_token).trim();
              }
              const mergedScopes = String(data.scope || (ytAuth && ytAuth.grantedScopes) || OAUTH_SCOPES);
              const ytOk = hasYouTubeScope(mergedScopes);
              ytAuth = {
                ...(ytAuth || {}),
                authorized: ytOk,
                grantedScopes: mergedScopes,
                tokenIssuedAt: Date.now(),
                tokenExpiresAt: fallbackMemExpiresAt,
                lastValidatedAt: Date.now(),
                requiresReauth: !ytOk,
                reauthReason: ytOk ? '' : 'Tài khoản Google chưa cấp đủ quyền YouTube Data API.'
              };
              await persistFbRecord();
              return {
                ok: true,
                valid: ytOk,
                refreshed: true,
                token: fallbackMemToken,
                expiresAtMs: fallbackMemExpiresAt,
                snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt)
              };
            }

            if (fbIsPermanentOAuthError(res.status, data)) {
              fallbackMemToken = null;
              fallbackMemExpiresAt = 0;
              fallbackMemRefreshToken = null;
              fallbackMemRefreshClientId = '';
              fallbackMemRefreshFlow = '';
              ytAuth = {
                ...(ytAuth || {}),
                authorized: false,
                tokenExpiresAt: 0,
                lastValidatedAt: Date.now(),
                requiresReauth: true,
                reauthReason: 'Phiên Google đã bị thu hồi hoặc hết hiệu lực dài hạn — vui lòng đăng nhập lại.'
              };
              await persistFbRecord(null, null);
              return {
                ok: false,
                valid: false,
                revoked: true,
                permanent: true,
                snapshot: buildFbSnap(null, 0)
              };
            }

            return { ok: false, valid: false, transient: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
          } catch (err) {
            return { ok: false, valid: false, transient: true, offline: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
          } finally {
            if (timer) clearTimeout(timer);
            fallbackInFlightRefresh = null;
          }
        })();

        return fallbackInFlightRefresh;
      };

      if (type === 'YMS_AUTH_INIT') {
        if (!signedOut && !fallbackMemToken && rec && rec.sealedToken) {
          const unsealed = await fbUnsealToken(rec.sealedToken);
          if (unsealed) {
            fallbackMemToken = unsealed;
            fallbackMemExpiresAt = Number(rec.sealedToken.expiresAt || 0);
          } else if (ytAuth) {
            ytAuth.authorized = false;
            ytAuth.requiresReauth = hasFbRefresh() ? false : !!identity;
            ytAuth.reauthReason = hasFbRefresh() ? '' : (ytAuth.reauthReason || 'Phiên tạm đã hết hạn — chạm Kết nối lại để làm mới.');
            await persistFbRecord(null);
          }
        }
        return { ok: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
      }
      if (type === 'YMS_AUTH_SAVE_SESSION') {
        const prevSub = (identity && identity.sub) ? String(identity.sub).trim() : '';
        const prevEmail = (identity && identity.email) ? String(identity.email).trim().toLowerCase() : '';
        const incIdentity = payload.identity && typeof payload.identity === 'object' ? payload.identity : null;
        const nextSub = incIdentity && incIdentity.sub ? String(incIdentity.sub).trim() : prevSub;
        const nextEmail = incIdentity && incIdentity.email ? String(incIdentity.email).trim().toLowerCase() : prevEmail;
        const switchedAccount = !!((prevSub && nextSub && prevSub !== nextSub) || (prevEmail && nextEmail && prevEmail !== nextEmail));

        signedOut = false;
        fallbackMemToken = payload.accessToken || null;
        fallbackMemExpiresAt = Number(payload.expiresAtMs || (Date.now() + Number(payload.expiresInSec || 3600) * 1000));
        const incomingRefresh = payload.refreshToken ? String(payload.refreshToken).trim() : '';
        if (incomingRefresh) {
          fallbackMemRefreshToken = incomingRefresh;
          fallbackMemRefreshClientId = String(payload.refreshClientId || fallbackMemRefreshClientId || '');
          fallbackMemRefreshFlow = String(payload.refreshFlow || fallbackMemRefreshFlow || 'capacitor_pkce');
        } else if (switchedAccount) {
          fallbackMemRefreshToken = null;
          fallbackMemRefreshClientId = '';
          fallbackMemRefreshFlow = '';
        }
        if (incIdentity) {
          identity = {
            sub: String(incIdentity.sub || (!switchedAccount && identity && identity.sub) || ''),
            email: String(incIdentity.email || (!switchedAccount && identity && identity.email) || ''),
            name: String(incIdentity.name || (!switchedAccount && identity && identity.name) || ''),
            picture: String(incIdentity.picture || (!switchedAccount && identity && identity.picture) || ''),
            verifiedAt: Number(incIdentity.verifiedAt || Date.now()),
            source: String(incIdentity.source || 'oauth2')
          };
        }
        const ytOk = hasYouTubeScope(payload.grantedScopes) && !!fallbackMemToken;
        ytAuth = {
          authorized: ytOk,
          grantedScopes: String(payload.grantedScopes || ''),
          tokenIssuedAt: Date.now(),
          tokenExpiresAt: fallbackMemExpiresAt,
          lastValidatedAt: Number(payload.validatedAt || Date.now()),
          requiresReauth: !ytOk,
          reauthReason: ytOk ? '' : 'Chưa được cấp đủ quyền YouTube.'
        };
        await persistFbRecord();
        return { ok: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
      }
      if (type === 'YMS_AUTH_UPDATE_IDENTITY') {
        if (signedOut) return { ok: false, snapshot: buildFbSnap(null, 0) };
        identity = { ...(identity || {}), ...(payload.identity || {}) };
        await persistFbRecord();
        return { ok: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
      }
      if (type === 'YMS_AUTH_REFRESH_TOKEN') {
        if (signedOut) return { ok: false, signedOut: true, snapshot: buildFbSnap(null, 0) };
        if (!payload.forceRefresh && fallbackMemToken && Date.now() < (fallbackMemExpiresAt - EXPIRY_SKEW_MS)) {
          return { ok: true, valid: true, token: fallbackMemToken, expiresAtMs: fallbackMemExpiresAt, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
        }
        return fbRefreshWithStoredGrant();
      }
      if (type === 'YMS_AUTH_VALIDATE_SESSION') {
        if (signedOut || (!identity && !fallbackMemToken && !hasFbRefresh())) return { ok: true, valid: false, snapshot: buildFbSnap(null, 0) };
        if (!isOnline) return { ok: true, valid: false, offline: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
        if (!fallbackMemToken || Date.now() >= (fallbackMemExpiresAt - EXPIRY_SKEW_MS)) {
          if (hasFbRefresh()) {
            const refRes = await fbRefreshWithStoredGrant();
            if (!refRes.ok) {
              return { ok: true, valid: false, revoked: !!refRes.revoked, transient: !!refRes.transient, offline: !!refRes.offline, snapshot: refRes.snapshot };
            }
            return { ok: true, valid: !!refRes.valid, refreshed: true, snapshot: refRes.snapshot };
          }
          fallbackMemToken = null;
          fallbackMemExpiresAt = 0;
          ytAuth = { ...(ytAuth || {}), authorized: false, requiresReauth: true, reauthReason: 'Phiên tạm đã hết hạn — chạm để làm mới.' };
          await persistFbRecord(null);
          return { ok: true, valid: false, expired: true, snapshot: buildFbSnap(null, 0) };
        }
        try {
          let check = await fbVerifyLive(fallbackMemToken);
          if (!check.valid && check.revoked && !check.identityOnly && hasFbRefresh()) {
            const refRes = await fbRefreshWithStoredGrant();
            if (refRes.ok && refRes.token) {
              check = await fbVerifyLive(refRes.token);
            } else if (refRes.transient) {
              return { ok: true, valid: false, transient: true, offline: !!refRes.offline, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
            }
          }
          if (!check.valid && check.revoked) {
            fallbackMemToken = null;
            fallbackMemExpiresAt = 0;
            fallbackMemRefreshToken = null;
            fallbackMemRefreshClientId = '';
            fallbackMemRefreshFlow = '';
            ytAuth = { authorized: false, grantedScopes: '', tokenIssuedAt: 0, tokenExpiresAt: 0, lastValidatedAt: Date.now(), requiresReauth: true, reauthReason: check.reason };
            await persistFbRecord(null, null);
            return { ok: true, valid: false, revoked: true, snapshot: buildFbSnap(null, 0) };
          }
          if (check.userInfo) {
            identity = { sub: check.userInfo.sub || '', email: check.userInfo.email || '', name: check.userInfo.name || '', picture: check.userInfo.picture || '', verifiedAt: Date.now(), source: 'userinfo' };
          }
          ytAuth = { ...(ytAuth || {}), authorized: true, requiresReauth: false, reauthReason: '', lastValidatedAt: Date.now() };
          await persistFbRecord();
          return { ok: true, valid: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
        } catch (netErr) {
          return { ok: true, valid: false, offline: true, transient: true, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
        }
      }
      if (type === 'YMS_AUTH_GET_TOKEN') {
        const valid = !signedOut && fallbackMemToken && Date.now() < (fallbackMemExpiresAt - EXPIRY_SKEW_MS);
        if (!valid && !signedOut && payload.autoRefresh && isOnline && hasFbRefresh()) {
          const refRes = await fbRefreshWithStoredGrant();
          if (refRes.ok && refRes.token) {
            return { ok: true, token: refRes.token, expiresAtMs: refRes.expiresAtMs, snapshot: refRes.snapshot };
          }
          return { ok: true, token: null, transient: !!refRes.transient, revoked: !!refRes.revoked, snapshot: refRes.snapshot };
        }
        return { ok: true, token: valid ? fallbackMemToken : null, snapshot: buildFbSnap(fallbackMemToken, fallbackMemExpiresAt) };
      }
      if (type === 'YMS_AUTH_MARK_EXPIRED') {
        fallbackMemToken = null;
        fallbackMemExpiresAt = 0;
        if (!signedOut) {
          const isPermanent = !!payload.permanent || !hasFbRefresh();
          if (isPermanent) {
            fallbackMemRefreshToken = null;
            fallbackMemRefreshClientId = '';
            fallbackMemRefreshFlow = '';
          }
          ytAuth = {
            ...(ytAuth || {}),
            authorized: false,
            requiresReauth: isPermanent,
            reauthReason: isPermanent ? String(payload.reason || 'Phiên Google đã hết hạn hoặc bị thu hồi.') : ''
          };
          await persistFbRecord(null, isPermanent ? null : undefined);
        }
        return { ok: true, snapshot: buildFbSnap(null, 0) };
      }
      if (type === 'YMS_AUTH_SIGN_OUT' || type === 'YMS_AUTH_REVOKE') {
        const tokToRevoke = fallbackMemRefreshToken || fallbackMemToken;
        if (type === 'YMS_AUTH_REVOKE' && tokToRevoke && isOnline) {
          fetch('https://oauth2.googleapis.com/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `token=${encodeURIComponent(tokToRevoke)}`
          }).catch(() => {});
        }
        fallbackMemToken = null;
        fallbackMemExpiresAt = 0;
        fallbackMemRefreshToken = null;
        fallbackMemRefreshClientId = '';
        fallbackMemRefreshFlow = '';
        identity = null;
        ytAuth = null;
        signedOut = true;
        await persistFbRecord(null, null);
        await fbDelete(STORE_AUTH, PENDING_OAUTH_RECORD_ID).catch(() => {});
        return { ok: true, snapshot: buildFbSnap(null, 0) };
      }
      if (type === 'YMS_AUTH_SAVE_PENDING_OAUTH') {
        await fbPut(STORE_AUTH, {
          id: PENDING_OAUTH_RECORD_ID,
          state: String(payload.state || ''),
          codeVerifier: String(payload.codeVerifier || ''),
          redirectUri: String(payload.redirectUri || ''),
          clientId: String(payload.clientId || ''),
          flow: String(payload.flow || 'web'),
          loginHint: String(payload.loginHint || ''),
          createdAt: Date.now()
        }).catch(() => {});
        return { ok: true };
      }
      if (type === 'YMS_AUTH_CONSUME_PENDING_OAUTH') {
        const pending = await fbGet(STORE_AUTH, PENDING_OAUTH_RECORD_ID).catch(() => null);
        await fbDelete(STORE_AUTH, PENDING_OAUTH_RECORD_ID).catch(() => {});
        return { ok: true, pending };
      }
      return { ok: false };
    }

    async function ensureServiceWorker() {
      if (swWorker && swWorker.state === 'activated') return swWorker;
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        swWorker = navigator.serviceWorker.controller;
        return swWorker;
      }
      const proto = String(window.location.protocol || '').toLowerCase();
      if ((proto !== 'https:' && proto !== 'http:') || !('serviceWorker' in navigator)) {
        return null;
      }
      try {
        const reg = await navigator.serviceWorker.register(SW_SCRIPT_PATH, { scope: './' });
        if (!swReadyChecked) {
          swReadyChecked = true;
          navigator.serviceWorker.addEventListener('message', (ev) => {
            const msg = ev.data;
            if (msg && msg.type === 'YMS_AUTH_STATE_CHANGED' && msg.snapshot) {
              applySwSnapshot(msg.snapshot, { fromBroadcast: true });
            }
          });
          navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (navigator.serviceWorker.controller) {
              swWorker = navigator.serviceWorker.controller;
            }
          });
        }
        const readyWithTimeout = Promise.race([
          navigator.serviceWorker.ready.then((r) => r.active || null),
          new Promise((resolve) => setTimeout(() => resolve(reg.active || navigator.serviceWorker.controller || null), 2000))
        ]);
        const candidate = navigator.serviceWorker.controller || reg.active || await readyWithTimeout;
        if (candidate) {
          swWorker = candidate;
        }
        return swWorker;
      } catch (e) {
        return null;
      }
    }

    async function call(type, payload = {}) {
      const target = (navigator.serviceWorker && navigator.serviceWorker.controller) || await ensureServiceWorker();
      if (!target) {
        return runIdbFallback(type, { ...payload, isOnline: navigator.onLine });
      }
      return new Promise((resolve) => {
        const ch = new MessageChannel();
        const timer = setTimeout(async () => {
          resolve(await runIdbFallback(type, { ...payload, isOnline: navigator.onLine }));
        }, 3500);
        ch.port1.onmessage = (ev) => {
          clearTimeout(timer);
          resolve(ev.data || { ok: false });
        };
        try {
          target.postMessage({ type, payload: { ...payload, isOnline: navigator.onLine } }, [ch.port2]);
        } catch (e) {
          clearTimeout(timer);
          runIdbFallback(type, { ...payload, isOnline: navigator.onLine }).then(resolve);
        }
      });
    }

    return { ensureServiceWorker, call };
  })();

  let webGisPromise = null;
  let webTokenClient = null;
  let gisIdInitialized = false;
  let activeTokenCallbacks = null;

  function loadWebGisFallback() {
    if (window.google && window.google.accounts && (window.google.accounts.oauth2 || window.google.accounts.id)) {
      return Promise.resolve(window.google.accounts);
    }
    if (webGisPromise) return webGisPromise;
    webGisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.defer = true;
      s.onload = () => {
        if (window.google && window.google.accounts) {
          resolve(window.google.accounts);
        } else {
          webGisPromise = null;
          reject(new Error('Google Identity Services không khả dụng trên trình duyệt này.'));
        }
      };
      s.onerror = () => {
        webGisPromise = null;
        reject(new Error('Không thể tải Google Identity Services SDK.'));
      };
      document.head.appendChild(s);
    });
    return webGisPromise;
  }

  async function initGisIdentitySilent() {
    if (isNativeSupported() || explicitlySignedOut || !navigator.onLine) return;
    const proto = String(window.location.protocol || '').toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return;
    try {
      const accounts = await loadWebGisFallback();
      if (!accounts || !accounts.id || gisIdInitialized) return;
      gisIdInitialized = true;
      accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        auto_select: true,
        cancel_on_tap_outside: true,
        itp_support: true,
        callback: async (credentialResp) => {
          if (explicitlySignedOut || !credentialResp || !credentialResp.credential) return;
          const claims = decodeJwtPayloadNoVerify(credentialResp.credential);
          if (!claims || (!claims.sub && !claims.email)) return;
          const nextIdentity = {
            sub: String(claims.sub || userSub || ''),
            email: String(claims.email || userEmail || ''),
            name: String(claims.name || userName || claims.email || ''),
            picture: String(claims.picture || userPicture || ''),
            verifiedAt: Date.now(),
            source: 'gsi_id'
          };
          const res = await SwAuthClient.call('YMS_AUTH_UPDATE_IDENTITY', { identity: nextIdentity });
          if (res && res.snapshot) {
            applySwSnapshot(res.snapshot, { suppressInitialLoad: true });
          }
        }
      });
    } catch (e) {}
  }

  function getOrInitWebTokenClient(oauth2) {
    if (!webTokenClient) {
      webTokenClient = oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope: OAUTH_SCOPES,
        include_granted_scopes: true,
        callback: async (resp) => {
          const cb = activeTokenCallbacks;
          activeTokenCallbacks = null;
          if (!resp || resp.error || !resp.access_token) {
            const errCode = resp && (resp.error || resp.error_description);
            const errMsg = sanitizeAuthError((resp && (resp.error_description || resp.error)) || 'Đăng nhập Google bị hủy.');
            if (cb && cb.onError) cb.onError(errCode, errMsg);
            return;
          }
          const tok = String(resp.access_token).trim();
          const expiresInSec = Math.max(60, Number(resp.expires_in || 3600));
          const scopes = String(resp.scope || OAUTH_SCOPES);
          if (cb && cb.onSuccess) await cb.onSuccess({ accessToken: tok, expiresInSec, grantedScopes: scopes });
        },
        error_callback: (err) => {
          const cb = activeTokenCallbacks;
          activeTokenCallbacks = null;
          const code = (err && (err.type || err.message)) ? String(err.type || err.message) : 'popup_error';
          const msg = sanitizeAuthError(code === 'popup_failed_to_open'
            ? 'Popup đăng nhập Google bị trình duyệt/WebView chặn.'
            : (code === 'popup_closed' ? 'Cửa sổ đăng nhập Google đã bị đóng.' : code));
          if (cb && cb.onError) cb.onError(code, msg);
        }
      });
    }
    return webTokenClient;
  }

  async function finalizeReceivedWebToken({ accessToken: tok, expiresInSec, grantedScopes: scopes, refreshToken = '', refreshClientId = '', refreshFlow = '', source = 'gis_oauth2', deferHydration = false }) {
    explicitlySignedOut = false;
    lastRefreshTransient = false;
    const expiresAtMs = Date.now() + Math.max(60, Number(expiresInSec || 3600)) * 1000;

    let verifiedIdentity = {
      sub: userSub || '',
      email: userEmail || '',
      name: userName || '',
      picture: userPicture || '',
      verifiedAt: Date.now(),
      source
    };
    try {
      const uiRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tok}` },
        cache: 'no-store'
      });
      if (uiRes.ok) {
        const ui = await uiRes.json();
        verifiedIdentity = {
          sub: String(ui.sub || verifiedIdentity.sub || ''),
          email: String(ui.email || verifiedIdentity.email || ''),
          name: String(ui.name || ui.given_name || verifiedIdentity.name || ''),
          picture: String(ui.picture || verifiedIdentity.picture || ''),
          verifiedAt: Date.now(),
          source: 'userinfo'
        };
      }
    } catch (e) {}

    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }

    const swRes = await SwAuthClient.call('YMS_AUTH_SAVE_SESSION', {
      accessToken: tok,
      expiresInSec,
      expiresAtMs,
      refreshToken: refreshToken ? String(refreshToken).trim() : '',
      refreshClientId: refreshClientId ? String(refreshClientId).trim() : '',
      refreshFlow: refreshFlow || '',
      grantedScopes: scopes || OAUTH_SCOPES,
      identity: verifiedIdentity,
      validatedAt: Date.now()
    });

    if (swRes && swRes.snapshot) {
      applySwSnapshot(swRes.snapshot, { suppressInitialLoad: true });
    } else {
      accessToken = tok;
      tokenExpiresAt = expiresAtMs;
      grantedScopes = scopes || OAUTH_SCOPES;
      hasPersistentSession = true;
      hasRefreshToken = !!(refreshToken && String(refreshToken).trim());
      authStatus = hasYouTubeScope(grantedScopes) ? 'connected' : 'reauth_required';
      syncMessage = authStatus === 'connected' ? 'Đã kết nối ổn định' : 'Chưa đủ quyền YouTube';
    }

    scheduleProactiveTokenRefresh();
    initGisIdentitySilent();
    if (deferHydration) {
      Promise.resolve().then(() => hydrateProfileAndLibraries());
    } else {
      await hydrateProfileAndLibraries();
    }
    return tok;
  }

  function generateRandomState() {
    const arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
  }

  function base64UrlEncodeBytes(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function generatePkceCodeVerifier() {
    const arr = new Uint8Array(48);
    crypto.getRandomValues(arr);
    return base64UrlEncodeBytes(arr);
  }

  async function computePkceChallengeS256(verifier) {
    const enc = new TextEncoder().encode(String(verifier || ''));
    const digest = await crypto.subtle.digest('SHA-256', enc);
    return base64UrlEncodeBytes(new Uint8Array(digest));
  }

  function parseCapacitorOAuthCallbackUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    const isCustomScheme = /^com\.yms\.music:/i.test(raw) || /^com\.googleusercontent\.apps\.[a-z0-9._-]+:/i.test(raw);
    if (!raw || !isCustomScheme) return null;
    let pathPart = '';
    let queryStr = '';
    let hashStr = '';
    try {
      const u = new URL(raw);
      pathPart = (u.pathname || '') + (u.hostname || '');
      queryStr = u.search ? u.search.slice(1) : '';
      hashStr = u.hash ? u.hash.slice(1) : '';
    } catch (e) {
      const noScheme = raw.replace(/^[a-z0-9._-]+:\/*/i, '/');
      const hashIdx = noScheme.indexOf('#');
      const beforeHash = hashIdx >= 0 ? noScheme.slice(0, hashIdx) : noScheme;
      hashStr = hashIdx >= 0 ? noScheme.slice(hashIdx + 1) : '';
      const qIdx = beforeHash.indexOf('?');
      pathPart = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
      queryStr = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : '';
    }
    if (!pathPart.toLowerCase().includes('oauth2redirect')) return null;
    const qp = new URLSearchParams(queryStr);
    const hp = new URLSearchParams(hashStr);
    const getParam = (k) => qp.get(k) || hp.get(k) || '';
    return {
      raw,
      code: getParam('code'),
      state: getParam('state'),
      error: getParam('error'),
      errorDescription: getParam('error_description'),
      scope: getParam('scope')
    };
  }

  function attachCapacitorOAuthListenerOnce() {
    if (capacitorOAuthHookAttached || !isCapacitorOAuthSupported()) return;
    capacitorOAuthHookAttached = true;
    try {
      if (typeof window.YMSNative.addListener === 'function') {
        window.YMSNative.addListener('oauthCallback', (ev) => {
          const rawUrl = ev && ev.url ? String(ev.url) : '';
          if (rawUrl) {
            handleCapacitorOAuthCallbackUrl(rawUrl).catch(() => {});
          }
        });
      }
      if (typeof window.YMSNative.onAppUrlOpen === 'function') {
        window.YMSNative.onAppUrlOpen((ev) => {
          const rawUrl = ev && ev.url ? String(ev.url) : '';
          if (rawUrl) {
            handleCapacitorOAuthCallbackUrl(rawUrl).catch(() => {});
          }
        });
      }
      if (typeof window.YMSNative.onAppStateChange === 'function') {
        window.YMSNative.onAppStateChange((ev) => {
          if (ev && ev.isActive) {
            onAppResume();
          }
        });
      }
    } catch (e) {}
  }

  async function checkPendingNativeOAuthCallback() {
    if (!isCapacitorOAuthSupported() || typeof window.YMSNative.consumePendingOAuthCallback !== 'function') {
      return null;
    }
    try {
      const res = await window.YMSNative.consumePendingOAuthCallback();
      if (res && res.hasCallback && res.url) {
        return await handleCapacitorOAuthCallbackUrl(res.url);
      }
    } catch (e) {}
    return null;
  }

  async function handleCapacitorOAuthCallbackUrl(rawUrl) {
    const parsed = parseCapacitorOAuthCallbackUrl(rawUrl);
    if (!parsed) return null;
    if (lastHandledOAuthCallbackUrl && lastHandledOAuthCallbackUrl === parsed.raw) {
      return null;
    }
    if (inFlightCapacitorTokenExchange) {
      return inFlightCapacitorTokenExchange;
    }
    lastHandledOAuthCallbackUrl = parsed.raw;

    inFlightCapacitorTokenExchange = (async () => {
      try {
        if (typeof window.YMSNative?.consumePendingOAuthCallback === 'function') {
          window.YMSNative.consumePendingOAuthCallback().catch(() => {});
        }
        const pendingRes = await SwAuthClient.call('YMS_AUTH_CONSUME_PENDING_OAUTH', {});
        let pending = pendingRes && pendingRes.pending ? pendingRes.pending : null;
        if ((!pending || !pending.state) && memPendingPkceOAuth) {
          pending = memPendingPkceOAuth;
        }
        memPendingPkceOAuth = null;

        if (!pending || !pending.state || !parsed.state || pending.state !== parsed.state ||
            (Date.now() - Number(pending.createdAt || 0)) > 15 * 60 * 1000) {
          const csrfMsg = 'Phiên xác thực OAuth không khớp hoặc đã hết hạn (CSRF state mismatch).';
          authStatus = hasPersistentSession ? 'reauth_required' : 'error';
          syncMessage = 'Xác thực không hợp lệ';
          lastAuthError = csrfMsg;
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
          return { handled: true, error: csrfMsg };
        }

        if (parsed.error) {
          const errMsg = parsed.error === 'access_denied'
            ? 'Bạn đã hủy đăng nhập Google.'
            : sanitizeAuthError(parsed.errorDescription || parsed.error || 'Đăng nhập Google bị từ chối.');
          authStatus = hasPersistentSession ? 'reauth_required' : 'error';
          syncMessage = 'Đăng nhập bị hủy hoặc lỗi';
          lastAuthError = errMsg;
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
          return { handled: true, error: errMsg };
        }

        if (!parsed.code || !pending.codeVerifier || !pending.clientId) {
          const missingMsg = 'Thiếu authorization code hoặc PKCE verifier sau khi chuyển hướng.';
          authStatus = hasPersistentSession ? 'reauth_required' : 'error';
          syncMessage = 'Lỗi xác thực OAuth';
          lastAuthError = missingMsg;
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
          return { handled: true, error: missingMsg };
        }

        authStatus = 'verifying';
        syncMessage = 'Đang hoàn tất xác thực Google PKCE...';
        lastAuthError = '';
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();

        const bodyParams = new URLSearchParams({
          client_id: pending.clientId,
          code: parsed.code,
          code_verifier: pending.codeVerifier,
          grant_type: 'authorization_code',
          redirect_uri: pending.redirectUri || CAPACITOR_REDIRECT_URI
        });

        const tokRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: bodyParams.toString(),
          cache: 'no-store'
        });
        let tokData = {};
        try { tokData = await tokRes.json(); } catch (e) {}

        if (!tokRes.ok || !tokData || !tokData.access_token) {
          const rawErr = (tokData && (tokData.error_description || tokData.error)) || `HTTP ${tokRes.status}`;
          const cleanErr = String(rawErr).includes('redirect_uri_mismatch')
            ? 'Lỗi redirect_uri_mismatch: Vui lòng bật "Enable custom URI scheme" và kiểm tra Package com.yms.music + SHA-1 trên Google Cloud Console.'
            : sanitizeAuthError(rawErr);
          authStatus = hasPersistentSession ? 'reauth_required' : 'error';
          syncMessage = 'Đổi token OAuth thất bại';
          lastAuthError = cleanErr;
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
          return { handled: true, error: cleanErr };
        }

        const tok = String(tokData.access_token).trim();
        const refreshTok = tokData.refresh_token ? String(tokData.refresh_token).trim() : '';
        const expiresInSec = Math.max(60, Number(tokData.expires_in || 3600));
        const scopes = String(tokData.scope || parsed.scope || OAUTH_SCOPES);

        await finalizeReceivedWebToken({
          accessToken: tok,
          expiresInSec,
          grantedScopes: scopes,
          refreshToken: refreshTok,
          refreshClientId: pending.clientId,
          refreshFlow: pending.flow || 'capacitor_pkce',
          source: 'capacitor_custom_tabs_pkce',
          deferHydration: false
        });
        initialHydrationDone = true;
        showToast('Đã kết nối tài khoản YouTube Music!');
        vibrate();
        return { handled: true, success: true };
      } catch (err) {
        const msg = sanitizeAuthError((err && err.message) || 'Không thể hoàn tất đăng nhập Google qua Custom Tabs.');
        authStatus = hasPersistentSession ? 'reauth_required' : 'error';
        syncMessage = 'Lỗi kết nối';
        lastAuthError = msg;
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        return { handled: true, error: msg };
      } finally {
        inFlightCapacitorTokenExchange = null;
      }
    })();

    return inFlightCapacitorTokenExchange;
  }

  async function startCapacitorCustomTabsOAuth(promptMode = 'select_account consent') {
    attachCapacitorOAuthListenerOnce();
    const androidClientId = getAndroidClientId();
    const redirectUri = buildCapacitorRedirectUri(androidClientId);
    if (!androidClientId) {
      authStatus = hasPersistentSession ? 'reauth_required' : 'error';
      syncMessage = 'Thiếu cấu hình Android Client ID';
      lastAuthError = 'Không tìm thấy Android OAuth 2.0 Client ID cho ứng dụng.';
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      return false;
    }
    if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
      authStatus = 'error';
      syncMessage = 'Thiếu WebCrypto SHA-256';
      lastAuthError = 'Môi trường WebView không hỗ trợ WebCrypto SHA-256 cho PKCE.';
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      return false;
    }

    authStatus = 'connecting';
    lastAuthError = '';
    syncMessage = 'Đang mở Chrome Custom Tabs...';
    if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();

    const state = generateRandomState();
    const codeVerifier = generatePkceCodeVerifier();
    const codeChallenge = await computePkceChallengeS256(codeVerifier);
    memPendingPkceOAuth = {
      state,
      codeVerifier,
      redirectUri,
      clientId: androidClientId,
      flow: 'capacitor_pkce',
      createdAt: Date.now()
    };
    await SwAuthClient.call('YMS_AUTH_SAVE_PENDING_OAUTH', {
      state,
      codeVerifier,
      redirectUri,
      clientId: androidClientId,
      flow: 'capacitor_pkce',
      loginHint: userEmail || ''
    });

    const params = new URLSearchParams({
      client_id: androidClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: OAUTH_SCOPES,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      include_granted_scopes: 'true',
      state
    });
    if (userEmail && promptMode !== 'select_account consent') {
      params.set('login_hint', userEmail);
    }
    const effectivePrompt = (!hasRefreshToken && (!promptMode || promptMode === 'none'))
      ? 'consent'
      : (promptMode || '');
    if (effectivePrompt && effectivePrompt !== 'none') {
      params.set('prompt', effectivePrompt);
    }

    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    const launchRes = await window.YMSNative.openExternalAuthUrl({ url: authUrl });
    const isLaunched = !!(launchRes && launchRes.success && launchRes.launched !== false);
    if (!isLaunched) {
      memPendingPkceOAuth = null;
      await SwAuthClient.call('YMS_AUTH_CONSUME_PENDING_OAUTH', {}).catch(() => {});
      authStatus = hasPersistentSession ? 'reauth_required' : 'error';
      syncMessage = 'Không mở được trình duyệt ngoài';
      lastAuthError = sanitizeAuthError((launchRes && launchRes.message) || 'Không tìm thấy Chrome Custom Tabs hoặc trình duyệt ngoài để xác thực Google.');
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      return false;
    }

    syncMessage = launchRes.backend === 'external_browser'
      ? 'Đang chờ xác thực từ trình duyệt ngoài...'
      : 'Đang chờ xác thực từ Chrome Custom Tabs...';
    if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
    return true;
  }

  async function startExternalBrowserOAuthRedirect(promptMode = 'select_account') {
    if (isCapacitorOAuthSupported()) {
      return startCapacitorCustomTabsOAuth(promptMode);
    }
    const proto = String(window.location.protocol || '').toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return false;
    const isEmbeddedWebView = /; wv\)/i.test(navigator.userAgent || '');
    if (isEmbeddedWebView) return false;
    const state = generateRandomState();
    await SwAuthClient.call('YMS_AUTH_SAVE_PENDING_OAUTH', { state, loginHint: userEmail || '' });
    const redirectUri = window.location.origin + window.location.pathname;
    const params = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'token',
      scope: OAUTH_SCOPES,
      include_granted_scopes: 'true',
      state
    });
    if (userEmail && promptMode !== 'select_account consent') {
      params.set('login_hint', userEmail);
    }
    if (promptMode && promptMode !== 'none') {
      params.set('prompt', promptMode);
    }
    window.location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
    return true;
  }

  async function consumeOAuthRedirectCallback() {
    try {
      const hash = String(window.location.hash || '');
      const search = String(window.location.search || '');
      let params = null;
      if (hash.includes('access_token=') || hash.includes('error=')) {
        params = new URLSearchParams(hash.slice(1));
      } else if (search.includes('error=')) {
        params = new URLSearchParams(search.slice(1));
      }
      if (!params) return null;

      const err = params.get('error');
      const tok = params.get('access_token');
      const state = params.get('state') || '';
      const expiresInSec = Number(params.get('expires_in') || 3600);
      const scopes = params.get('scope') || OAUTH_SCOPES;

      try {
        history.replaceState(null, '', window.location.pathname + (search.includes('error=') ? '' : window.location.search));
      } catch (e) {}

      const pendingRes = await SwAuthClient.call('YMS_AUTH_CONSUME_PENDING_OAUTH', {});
      const pending = pendingRes && pendingRes.pending ? pendingRes.pending : null;
      if (!pending || !pending.state || pending.state !== state || (Date.now() - Number(pending.createdAt || 0)) > 15 * 60 * 1000) {
        return { handled: true, error: 'Phiên xác thực OAuth không khớp hoặc đã hết hạn (CSRF state mismatch).' };
      }
      if (err || !tok) {
        return { handled: true, error: params.get('error_description') || err || 'Đăng nhập Google bị từ chối.' };
      }
      await finalizeReceivedWebToken({ accessToken: tok, expiresInSec, grantedScopes: scopes, source: 'oauth_redirect', deferHydration: true });
      return { handled: true, success: true };
    } catch (e) {
      return null;
    }
  }

  function requestWebAccessToken({ promptMode = 'select_account', allowExternalRedirectOnBlock = true } = {}) {
    return new Promise(async (resolve) => {
      const proto = String(window.location.protocol || '').toLowerCase();
      if (proto !== 'http:' && proto !== 'https:') {
        authStatus = 'error';
        syncMessage = 'Cần chạy qua HTTPS hoặc APK có Bridge';
        lastAuthError = 'Service Worker và Google OAuth yêu cầu giao thức https:// (hoặc http://localhost). Tệp file:// cục bộ không thể đăng ký Service Worker hoặc nhận OAuth callback.';
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        showToast('Cần chạy qua HTTPS hoặc APK');
        resolve(null);
        return;
      }

      if (isCapacitorOAuthSupported()) {
        await startCapacitorCustomTabsOAuth(promptMode);
        resolve(null);
        return;
      }

      try {
        const accounts = await loadWebGisFallback();
        const client = getOrInitWebTokenClient(accounts.oauth2);
        activeTokenCallbacks = {
          onSuccess: async ({ accessToken: tok, expiresInSec, grantedScopes: scopes }) => {
            await finalizeReceivedWebToken({ accessToken: tok, expiresInSec, grantedScopes: scopes, source: 'gis_oauth2' });
            showToast('Đã kết nối YouTube');
            vibrate();
            resolve(tok);
          },
          onError: async (code, msg) => {
            const isWebView = /; wv\)|Android.*Version\/[0-9.]+/i.test(navigator.userAgent || '');
            const isEmbeddedWv = /; wv\)/i.test(navigator.userAgent || '');
            const shouldFallbackRedirect = allowExternalRedirectOnBlock && isWebView && !isEmbeddedWv && (code === 'popup_failed_to_open' || String(msg).includes('disallowed_useragent'));
            if (shouldFallbackRedirect) {
              try {
                const launched = await startExternalBrowserOAuthRedirect(promptMode === 'select_account consent' ? 'select_account' : promptMode);
                if (launched) {
                  resolve(null);
                  return;
                }
              } catch (redirErr) {}
            }
            if (hasPersistentSession && (userEmail || userSub)) {
              authStatus = 'reauth_required';
              syncMessage = 'Cần xác thực lại phiên Google';
            } else {
              authStatus = 'error';
              syncMessage = 'Đăng nhập thất bại';
            }
            lastAuthError = isEmbeddedWv
              ? 'Google chặn đăng nhập OAuth bên trong Android WebView (403 disallowed_useragent). Cần chạy bản APK có Chrome Custom Tabs Bridge.'
              : msg;
            if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
            resolve(null);
          }
        };

        const reqOpts = { prompt: promptMode === 'select_account consent' ? 'select_account' : promptMode };
        if (userEmail && promptMode !== 'select_account consent' && promptMode !== 'select_account') {
          reqOpts.hint = userEmail;
        }
        client.requestAccessToken(reqOpts);
      } catch (err) {
        authStatus = hasPersistentSession ? 'reauth_required' : 'error';
        lastAuthError = sanitizeAuthError(err?.message || 'Không thể khởi chạy Google Identity Services.');
        syncMessage = 'Lỗi kết nối';
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        resolve(null);
      }
    });
  }

  async function connectWebFallback(promptMode = 'select_account') {
    authStatus = 'connecting';
    lastAuthError = '';
    syncMessage = 'Đang mở xác thực Google...';
    if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
    await requestWebAccessToken({ promptMode, allowExternalRedirectOnBlock: true });
  }

  function setUserEmail(email, name = '', picture = '', sub = '') {
    const cleanEmail = String(email || '').trim();
    const cleanName = String(name || '').trim();
    const cleanPic = String(picture || '').trim();
    const cleanSub = String(sub || '').trim();
    if (cleanSub) userSub = cleanSub;
    if (cleanEmail) userEmail = cleanEmail;
    if (cleanName) userName = cleanName;
    if (cleanPic) userPicture = cleanPic;
    if (identityState) {
      if (cleanSub) identityState.sub = cleanSub;
      if (cleanEmail) identityState.email = cleanEmail;
      if (cleanName) identityState.name = cleanName;
      if (cleanPic) identityState.picture = cleanPic;
    }
    const b = getBridge();
    if (b && typeof b.updateOAuthProfileHint === 'function') {
      try { b.updateOAuthProfileHint(userEmail, userName, userPicture); } catch (e) {}
    } else if (!explicitlySignedOut && (cleanEmail || cleanSub)) {
      SwAuthClient.call('YMS_AUTH_UPDATE_IDENTITY', {
        identity: { sub: userSub, email: userEmail, name: userName, picture: userPicture, verifiedAt: Date.now(), source: 'userinfo' }
      }).catch(() => {});
    }
  }

  function hasValidAccessTokenNow() {
    return !!(accessToken && tokenExpiresAt > 0 && Date.now() < (tokenExpiresAt - 10000));
  }

  function hasActiveSession() {
    if (explicitlySignedOut) return false;
    if (hasValidAccessTokenNow()) return true;
    return !!(hasPersistentSession && authStatus !== 'reauth_required' && authStatus !== 'disconnected');
  }

  function hasValidToken() {
    return hasActiveSession();
  }

  function getValidToken() {
    if (!accessToken || tokenExpiresAt <= 0 || Date.now() >= tokenExpiresAt) return null;
    return accessToken;
  }

  function getState() {
    const capOAuth = isCapacitorOAuthSupported();
    const androidCid = capOAuth ? getAndroidClientId() : '';
    return {
      nativeSupported: isNativeSupported(),
      capacitorOAuthSupported: capOAuth,
      androidClientIdConfigured: !!androidCid,
      androidClientId: androidCid,
      persistenceMode,
      clientConfigured: isNativeSupported() ? clientConfigured : (capOAuth ? !!androidCid : true),
      status: authStatus,
      isConnected: hasValidAccessTokenNow() || (hasPersistentSession && (authStatus === 'connected' || authStatus === 'refreshing' || authStatus === 'verifying')),
      hasPersistentSession,
      hasRefreshToken,
      lastRefreshTransient,
      identity: identityState ? { ...identityState } : null,
      youtubeAuth: youtubeAuthState ? { ...youtubeAuthState } : null,
      grantedScopes,
      lastAuthError,
      userSub,
      userEmail,
      userName,
      userPicture,
      syncMessage,
      hasClientId: capOAuth ? !!androidCid : clientConfigured
    };
  }

  function updateExpiredBanner(show) {
    const b = document.getElementById('yt-auth-expired-banner');
    if (b) b.style.display = show ? 'block' : 'none';
  }

  function applySwSnapshot(snap, opts = {}) {
    if (!snap || typeof snap !== 'object') return false;
    const nextStatus = String(snap.status || 'disconnected');
    if (explicitlySignedOut && nextStatus !== 'disconnected' && !opts.allowOverrideSignOut) {
      return false;
    }

    const prevConnected = hasValidAccessTokenNow();
    persistenceMode = String(snap.persistenceMode || 'service-worker');
    explicitlySignedOut = !!snap.explicitlySignedOut;
    identityState = snap.identity ? { ...snap.identity } : null;
    youtubeAuthState = snap.youtubeAuth ? { ...snap.youtubeAuth } : null;
    hasPersistentSession = !!snap.hasPersistentSession;
    hasRefreshToken = !!snap.hasRefreshToken;
    authStatus = nextStatus;
    grantedScopes = String(snap.grantedScopes || '');

    const cleanTok = (snap.accessToken && String(snap.accessToken).trim()) ? String(snap.accessToken).trim() : null;
    accessToken = (nextStatus === 'disconnected' || nextStatus === 'reauth_required') ? null : cleanTok;
    tokenExpiresAt = accessToken ? normalizeExpiresAtMs(snap.expiresAtMs, 0) : 0;

    if (nextStatus === 'disconnected') {
      userSub = '';
      userEmail = '';
      userName = '';
      userPicture = '';
      hasPersistentSession = false;
      hasRefreshToken = false;
      lastRefreshTransient = false;
      clearExpiryTimer();
    } else {
      if (snap.userSub) userSub = String(snap.userSub);
      if (snap.userEmail) userEmail = String(snap.userEmail);
      if (snap.userName) userName = String(snap.userName);
      if (snap.userPicture) userPicture = String(snap.userPicture);
      if (accessToken) {
        lastRefreshTransient = false;
        scheduleProactiveTokenRefresh();
      }
    }

    lastAuthError = sanitizeAuthError(snap.reauthReason || '');
    syncMessage = String(snap.syncMessage || (nextStatus === 'connected' ? 'Đã kết nối ổn định' : 'Chưa kết nối'));
    updateExpiredBanner(authStatus === 'reauth_required');

    if (typeof window.YouTubeAccountModule !== 'undefined') {
      if (nextStatus === 'disconnected') {
        window.YouTubeAccountModule.clearProfile();
      } else {
        window.YouTubeAccountModule.syncNativeHint(userName, userEmail, userPicture);
        window.YouTubeAccountModule.renderAccountUI();
      }
    }
    if (nextStatus === 'disconnected' && typeof window.YouTubeLibraryModule !== 'undefined') {
      window.YouTubeLibraryModule.clearUserLibraryData();
    }

    if (opts.fromBroadcast && nextStatus === 'connected' && !initialHydrationDone && accessToken) {
      initialHydrationDone = true;
      hydrateProfileAndLibraries();
    }

    return !prevConnected && !!accessToken && authStatus === 'connected';
  }

  function applyNativeSnapshot(snap, opts = {}) {
    if (!snap || typeof snap !== 'object') return false;
    const nextStatus = String(snap.status || 'disconnected');
    if (explicitlySignedOut && nextStatus !== 'disconnected') {
      return false;
    }
    const prevConnected = hasValidAccessTokenNow();
    persistenceMode = 'native';
    clientConfigured = !!snap.clientConfigured;
    authStatus = nextStatus;
    hasPersistentSession = !!snap.hasPersistentSession;

    const cleanTok = (snap.accessToken && String(snap.accessToken).trim()) ? String(snap.accessToken).trim() : null;
    accessToken = (nextStatus === 'disconnected' || nextStatus === 'reauth_required') ? null : cleanTok;

    if (!accessToken) {
      tokenExpiresAt = 0;
    } else {
      const parsedExp = normalizeExpiresAtMs(snap.expiresAtMs, snap.expiresInSec || snap.expiresIn || 0);
      tokenExpiresAt = parsedExp > 0
        ? parsedExp
        : (opts.fromRefreshCallback ? (Date.now() + 5 * 60 * 1000) : 0);
    }

    grantedScopes = String(snap.grantedScopes || OAUTH_SCOPES);

    if (nextStatus === 'disconnected') {
      userSub = '';
      userEmail = '';
      userName = '';
      userPicture = '';
      hasPersistentSession = false;
    } else {
      if (snap.userEmail) userEmail = String(snap.userEmail);
      if (snap.userName) userName = String(snap.userName);
      if (snap.userPicture) userPicture = String(snap.userPicture);
    }

    lastAuthError = sanitizeAuthError(snap.lastAuthError || '');
    syncMessage = String(snap.syncMessage || (nextStatus === 'connected' ? 'Đã kết nối ổn định' : 'Chưa kết nối'));

    updateExpiredBanner(authStatus === 'reauth_required');

    if (typeof window.YouTubeAccountModule !== 'undefined') {
      if (nextStatus === 'disconnected') {
        window.YouTubeAccountModule.clearProfile();
      } else {
        window.YouTubeAccountModule.syncNativeHint(userName, userEmail, userPicture);
        window.YouTubeAccountModule.renderAccountUI();
      }
    }
    if (nextStatus === 'disconnected' && typeof window.YouTubeLibraryModule !== 'undefined') {
      window.YouTubeLibraryModule.clearUserLibraryData();
    }

    return !prevConnected && !!accessToken && authStatus === 'connected';
  }

  function onNativeAuthStateChanged(snap, opts = {}) {
    const becameConnected = applyNativeSnapshot(snap, opts);
    if (authStatus === 'disconnected' || authStatus === 'reauth_required') {
      initialHydrationDone = false;
      return;
    }
    if (explicitlySignedOut) return;

    const shouldHydrate = (!opts.suppressInitialLoad && becameConnected)
      || (opts.fromRefreshCallback && !initialHydrationDone && !!accessToken && authStatus === 'connected');

    if (shouldHydrate && !initialHydrationDone) {
      initialHydrationDone = true;
      hydrateProfileAndLibraries();
    }
  }

  async function hydrateProfileAndLibraries() {
    if (inFlightHydration) return inFlightHydration;
    inFlightHydration = (async () => {
      try {
        if (typeof window.YouTubeAccountModule !== 'undefined') {
          await window.YouTubeAccountModule.loadProfileAndChannel();
          const prof = window.YouTubeAccountModule.getUserProfile();
          if (prof && (prof.email || prof.name || prof.picture)) {
            setUserEmail(prof.email, prof.name, prof.picture, prof.sub || '');
          }
        }
        if (typeof window.YouTubeLibraryModule !== 'undefined') {
          window.YouTubeLibraryModule.onAuthenticated();
        }
      } catch (e) {}
    })().finally(() => {
      inFlightHydration = null;
    });
    return inFlightHydration;
  }

  async function onNativeAuthCompleted() {
    explicitlySignedOut = false;
    initialHydrationDone = true;
    await hydrateProfileAndLibraries();
    showToast('Đã kết nối YouTube');
    vibrate();
  }

  async function recoverPersistentSessionIfNeeded(triggerSource = 'boot') {
    if (explicitlySignedOut) return false;
    if (!hasPersistentSession) return false;
    if (authStatus === 'disconnected' || authStatus === 'connecting') return false;

    if (!isNativeSupported()) {
      if (!navigator.onLine) {
        if (authStatus !== 'offline_hold') {
          authStatus = 'offline_hold';
          syncMessage = 'Ngoại tuyến';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        }
        return false;
      }

      if (!hasValidAccessTokenNow() && hasRefreshToken) {
        const refreshedTok = await ensureFreshAccessToken(true);
        if (refreshedTok) {
          if (!initialHydrationDone) {
            initialHydrationDone = true;
            hydrateProfileAndLibraries();
          }
          return true;
        }
        return false;
      }

      const valRes = await SwAuthClient.call('YMS_AUTH_VALIDATE_SESSION', {
        forceNetworkCheck: triggerSource === 'boot' || triggerSource === 'online' || triggerSource === 'resume'
      });
      if (valRes && valRes.snapshot) {
        applySwSnapshot(valRes.snapshot, { suppressInitialLoad: true });
      }
      if (valRes && valRes.valid && accessToken && !initialHydrationDone) {
        initialHydrationDone = true;
        hydrateProfileAndLibraries();
        return true;
      }
      return !!(valRes && valRes.valid && accessToken);
    }

    if (authStatus === 'reauth_required') return false;

    if (!navigator.onLine) {
      if (authStatus !== 'offline_hold') {
        authStatus = 'offline_hold';
        syncMessage = 'Ngoại tuyến';
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      }
      return false;
    }

    if (hasValidAccessTokenNow()) {
      if (!initialHydrationDone) {
        initialHydrationDone = true;
        hydrateProfileAndLibraries();
      }
      return true;
    }

    const tok = await ensureFreshAccessToken(false);
    if (tok && !initialHydrationDone) {
      initialHydrationDone = true;
      hydrateProfileAndLibraries();
    }
    return !!tok;
  }

  function whenReady() {
    return initPromise || Promise.resolve();
  }

  function attachResumeListenersOnce() {
    if (resumeHooksAttached) return;
    resumeHooksAttached = true;
    try {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          onAppResume();
        }
      });
      window.addEventListener('pageshow', () => {
        onAppResume();
      });
      window.addEventListener('hashchange', async () => {
        const h = String(window.location.hash || '');
        if (h.includes('access_token=') || h.includes('error=')) {
          const res = await consumeOAuthRedirectCallback();
          if (res && res.handled && res.success) {
            initialHydrationDone = true;
            showToast('Đã kết nối YouTube');
          } else if (res && res.error) {
            lastAuthError = sanitizeAuthError(res.error);
            if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
          }
        }
      });
    } catch (e) {}
  }

  function initOnLoad() {
    if (initPromise) return initPromise;
    attachResumeListenersOnce();

    const b = getBridge();
    if (b && typeof b.getOAuthSnapshotJson === 'function') {
      persistenceMode = 'native';
      initPromise = (async () => {
        try {
          const raw = b.getOAuthSnapshotJson();
          if (raw) {
            const snap = JSON.parse(raw);
            onNativeAuthStateChanged(snap);
            if (hasActiveSession() && typeof window.YouTubeAccountModule !== 'undefined' && typeof window.YouTubeAccountModule.restoreFromNonSecretCache === 'function') {
              window.YouTubeAccountModule.restoreFromNonSecretCache(userEmail);
            }
            if (hasActiveSession() && typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.restoreFromNonSecretCache === 'function') {
              window.YouTubeLibraryModule.restoreFromNonSecretCache(userEmail);
            }
            if (hasPersistentSession && !hasValidAccessTokenNow()) {
              recoverPersistentSessionIfNeeded('boot');
            }
          }
        } catch (e) {}
      })();
      return initPromise;
    }

    initPromise = (async () => {
      try {
        attachCapacitorOAuthListenerOnce();
        await SwAuthClient.ensureServiceWorker();

        const capCbRes = await checkPendingNativeOAuthCallback();
        if (capCbRes && capCbRes.handled && capCbRes.success) {
          return;
        }

        const cbRes = await consumeOAuthRedirectCallback();
        if (cbRes && cbRes.handled) {
          if (cbRes.error) {
            lastAuthError = sanitizeAuthError(cbRes.error);
          } else if (cbRes.success) {
            initialHydrationDone = true;
            showToast('Đã kết nối YouTube');
            return;
          }
        }

        const initRes = await SwAuthClient.call('YMS_AUTH_INIT', {});
        const snap = initRes && initRes.snapshot ? initRes.snapshot : null;

        if (!snap || snap.explicitlySignedOut || (!snap.hasIdentity && !snap.hasToken && !snap.hasRefreshToken)) {
          persistenceMode = (snap && snap.persistenceMode) || 'service-worker';
          authStatus = 'disconnected';
          syncMessage = 'Chưa kết nối';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
          return;
        }

        if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
          navigator.storage.persist().catch(() => {});
        }

        applySwSnapshot(snap, { suppressInitialLoad: true });
        if (typeof window.YouTubeAccountModule !== 'undefined' && typeof window.YouTubeAccountModule.restoreFromNonSecretCache === 'function') {
          window.YouTubeAccountModule.restoreFromNonSecretCache(userEmail);
        }
        if (typeof window.YouTubeLibraryModule !== 'undefined' && typeof window.YouTubeLibraryModule.restoreFromNonSecretCache === 'function') {
          window.YouTubeLibraryModule.restoreFromNonSecretCache(userEmail);
        }

        if (!navigator.onLine) {
          authStatus = 'offline_hold';
          syncMessage = 'Ngoại tuyến';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
          return;
        }

        if (snap.hasToken || snap.hasRefreshToken) {
          authStatus = snap.hasToken ? 'verifying' : 'refreshing';
          syncMessage = snap.hasToken ? 'Đang xác minh phiên Google...' : 'Đang tự động khôi phục phiên Google...';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();

          const valRes = await SwAuthClient.call('YMS_AUTH_VALIDATE_SESSION', { forceNetworkCheck: true });
          if (valRes && valRes.snapshot) {
            applySwSnapshot(valRes.snapshot, { suppressInitialLoad: true });
          }
          if (valRes && valRes.transient) {
            lastRefreshTransient = true;
            if (hasPersistentSession && authStatus !== 'offline_hold') {
              authStatus = 'offline_hold';
              syncMessage = 'Mạng tạm thời gián đoạn — giữ phiên đăng nhập';
              if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
            }
            return;
          }
          if (valRes && valRes.valid && accessToken) {
            lastRefreshTransient = false;
            initGisIdentitySilent();
            if (!initialHydrationDone) {
              initialHydrationDone = true;
              hydrateProfileAndLibraries();
            }
            return;
          }
        }

        initGisIdentitySilent();
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      } catch (e) {
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      }
    })();

    return initPromise;
  }

  async function onConnectivityRestored() {
    if (explicitlySignedOut) return;
    const b = getBridge();
    if (b && typeof b.getOAuthSnapshotJson === 'function') {
      try {
        const raw = b.getOAuthSnapshotJson();
        if (raw) onNativeAuthStateChanged(JSON.parse(raw), { suppressInitialLoad: true });
      } catch (e) {}
    }
    if (hasPersistentSession && authStatus !== 'disconnected') {
      await recoverPersistentSessionIfNeeded('online');
    }
  }

  async function onAppResume() {
    if (!explicitlySignedOut) {
      const cbRes = await checkPendingNativeOAuthCallback().catch(() => null);
      if (!cbRes && authStatus === 'connecting' && !inFlightCapacitorTokenExchange && memPendingPkceOAuth) {
        setTimeout(async () => {
          if (authStatus === 'connecting' && !inFlightCapacitorTokenExchange) {
            const lateCb = await checkPendingNativeOAuthCallback().catch(() => null);
            if (!lateCb && authStatus === 'connecting' && !inFlightCapacitorTokenExchange) {
              memPendingPkceOAuth = null;
              SwAuthClient.call('YMS_AUTH_CONSUME_PENDING_OAUTH', {}).catch(() => {});
              if (hasRefreshToken) {
                recoverPersistentSessionIfNeeded('resume').catch(() => {});
              } else {
                authStatus = hasPersistentSession ? 'reauth_required' : 'disconnected';
                syncMessage = 'Chưa hoàn tất đăng nhập Google';
                if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
              }
            }
          }
        }, 500);
      }
    }
    const now = Date.now();
    if ((now - lastResumeCheckAt) < 15000) return;
    lastResumeCheckAt = now;
    if (explicitlySignedOut) return;

    if (!isNativeSupported()) {
      if (hasPersistentSession && authStatus !== 'disconnected') {
        if (!accessToken || !tokenExpiresAt || Date.now() >= (tokenExpiresAt - 45000) || authStatus === 'offline_hold' || authStatus === 'refreshing') {
          await recoverPersistentSessionIfNeeded('resume');
        }
      }
      return;
    }

    const b = getBridge();
    if (b && typeof b.getOAuthSnapshotJson === 'function') {
      try {
        const raw = b.getOAuthSnapshotJson();
        if (raw) onNativeAuthStateChanged(JSON.parse(raw), { suppressInitialLoad: true });
      } catch (e) {}
    }
    if (hasPersistentSession && authStatus !== 'reauth_required' && authStatus !== 'disconnected') {
      if (!accessToken || !tokenExpiresAt || Date.now() >= (tokenExpiresAt - 45000) || authStatus === 'offline_hold') {
        recoverPersistentSessionIfNeeded('resume');
      }
    }
  }

  async function ensureFreshAccessToken(forceRefresh = false, opts = {}) {
    await whenReady();
    if (explicitlySignedOut) return null;

    if (!forceRefresh && accessToken && tokenExpiresAt > 0 && Date.now() < (tokenExpiresAt - 45000)) {
      return accessToken;
    }

    const b = getBridge();
    if (!b || typeof b.refreshGoogleOAuthToken !== 'function') {
      if (!navigator.onLine) {
        if (hasPersistentSession) {
          authStatus = 'offline_hold';
          syncMessage = 'Ngoại tuyến';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        }
        return null;
      }

      if (!forceRefresh) {
        const tokRes = await SwAuthClient.call('YMS_AUTH_GET_TOKEN', { autoRefresh: !!hasRefreshToken });
        if (tokRes && tokRes.token) {
          lastRefreshTransient = false;
          if (tokRes.snapshot) applySwSnapshot(tokRes.snapshot, { suppressInitialLoad: true });
          return tokRes.token;
        }
        if (tokRes && tokRes.transient) {
          lastRefreshTransient = true;
          if (tokRes.snapshot) applySwSnapshot(tokRes.snapshot, { suppressInitialLoad: true });
          return null;
        }
      }

      if (inFlightForceRefresh) return inFlightForceRefresh;
      if (!forceRefresh && inFlightNormalRefresh) return inFlightNormalRefresh;

      if (hasRefreshToken) {
        const prevStatus = authStatus;
        if (authStatus !== 'connecting' && authStatus !== 'connected') {
          authStatus = 'refreshing';
          syncMessage = 'Đang làm mới phiên Google...';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        }
        const swRefreshPromise = SwAuthClient.call('YMS_AUTH_REFRESH_TOKEN', { forceRefresh: !!forceRefresh })
          .then((refRes) => {
            if (refRes && refRes.ok && refRes.token) {
              lastRefreshTransient = false;
              if (refRes.snapshot) applySwSnapshot(refRes.snapshot, { suppressInitialLoad: true });
              return refRes.token;
            }
            if (refRes && refRes.transient) {
              lastRefreshTransient = true;
              if (refRes.snapshot) applySwSnapshot(refRes.snapshot, { suppressInitialLoad: true });
              if (!navigator.onLine && hasPersistentSession) {
                authStatus = 'offline_hold';
                syncMessage = 'Ngoại tuyến';
                if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
              } else if (authStatus === 'refreshing' && prevStatus) {
                authStatus = hasPersistentSession ? 'offline_hold' : prevStatus;
                syncMessage = 'Mạng tạm thời gián đoạn — giữ phiên đăng nhập';
                if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
              }
              return null;
            }
            lastRefreshTransient = false;
            if (refRes && refRes.snapshot) applySwSnapshot(refRes.snapshot, { suppressInitialLoad: true });
            return null;
          })
          .catch(() => {
            lastRefreshTransient = true;
            return null;
          })
          .finally(() => {
            if (forceRefresh) inFlightForceRefresh = null;
            else inFlightNormalRefresh = null;
          });
        if (forceRefresh) inFlightForceRefresh = swRefreshPromise;
        else inFlightNormalRefresh = swRefreshPromise;
        return swRefreshPromise;
      }

      if (opts && opts.userInitiated && (hasPersistentSession || userEmail)) {
        if (isCapacitorOAuthSupported()) {
          await startCapacitorCustomTabsOAuth(userEmail ? '' : 'select_account consent');
          return null;
        }
        inFlightForceRefresh = requestWebAccessToken({
          promptMode: userEmail ? '' : 'select_account',
          allowExternalRedirectOnBlock: true
        }).finally(() => {
          inFlightForceRefresh = null;
        });
        return inFlightForceRefresh;
      }

      return hasValidAccessTokenNow() ? accessToken : null;
    }

    if (!hasPersistentSession && !forceRefresh) {
      return null;
    }
    if (authStatus === 'reauth_required' && !forceRefresh) {
      return null;
    }
    if (!navigator.onLine) {
      if (hasPersistentSession) {
        authStatus = 'offline_hold';
        syncMessage = 'Ngoại tuyến';
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      }
      return null;
    }

    if (inFlightForceRefresh) {
      return inFlightForceRefresh;
    }
    if (!forceRefresh && inFlightNormalRefresh) {
      return inFlightNormalRefresh;
    }

    const capturedGen = sessionGeneration;
    const reqId = `yms_ref_${++refreshSeq}_${Date.now()}`;
    const prevStatus = authStatus;
    if (authStatus !== 'connecting') {
      authStatus = 'refreshing';
      syncMessage = 'Đang làm mới phiên Google...';
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
    }

    const refreshPromise = new Promise((resolve) => {
      const finish = (val) => {
        if (forceRefresh) inFlightForceRefresh = null;
        else inFlightNormalRefresh = null;
        resolve(val);
      };

      const timerId = setTimeout(() => {
        pendingRefreshResolvers.delete(reqId);
        if (capturedGen === sessionGeneration && authStatus === 'refreshing') {
          authStatus = !navigator.onLine ? 'offline_hold' : (prevStatus === 'connected' && hasValidAccessTokenNow() ? 'connected' : prevStatus);
          syncMessage = !navigator.onLine ? 'Đang ngoại tuyến — giữ phiên đăng nhập' : 'Hết thời gian làm mới phiên';
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        }
        finish(hasValidAccessTokenNow() ? accessToken : null);
      }, 15000);

      pendingRefreshResolvers.set(reqId, {
        generation: capturedGen,
        resolve: finish,
        timerId
      });

      try {
        b.refreshGoogleOAuthToken(reqId, !!forceRefresh);
      } catch (e) {
        clearTimeout(timerId);
        pendingRefreshResolvers.delete(reqId);
        if (capturedGen === sessionGeneration && authStatus === 'refreshing') {
          authStatus = prevStatus;
          if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
        }
        finish(null);
      }
    });

    if (forceRefresh) inFlightForceRefresh = refreshPromise;
    else inFlightNormalRefresh = refreshPromise;

    return refreshPromise;
  }

  function markExpired(reason = 'Phiên Google cần làm mới hoặc xác thực lại.', opts = {}) {
    if (!navigator.onLine) {
      if (hasPersistentSession) {
        authStatus = 'offline_hold';
        syncMessage = 'Ngoại tuyến';
        if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      }
      return;
    }
    if ((isNativeSupported() || hasRefreshToken) && hasPersistentSession && authStatus !== 'reauth_required' && !opts.permanent) {
      accessToken = null;
      tokenExpiresAt = 0;
      ensureFreshAccessToken(true).catch(() => {});
      return;
    }
    accessToken = null;
    tokenExpiresAt = 0;
    if (opts.permanent) {
      hasRefreshToken = false;
    }
    clearExpiryTimer();
    authStatus = 'reauth_required';
    lastAuthError = sanitizeAuthError(reason);
    syncMessage = 'Phiên Google cần xác thực lại';
    if (!isNativeSupported()) {
      SwAuthClient.call('YMS_AUTH_MARK_EXPIRED', { reason: lastAuthError, permanent: !!opts.permanent }).catch(() => {});
    }
    updateExpiredBanner(true);
    if (typeof window.YouTubeAccountModule !== 'undefined') {
      window.YouTubeAccountModule.renderAccountUI();
    }
  }

  async function connect(promptMode = 'select_account consent') {
    explicitlySignedOut = false;
    lastRefreshTransient = false;
    sessionGeneration++;
    cancelAllPendingRefreshes(null);

    if (!navigator.onLine) {
      authStatus = hasPersistentSession ? 'offline_hold' : 'error';
      lastAuthError = 'Không có kết nối Internet.';
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
      showToast('Cần mạng để đăng nhập');
      return;
    }

    const b = getBridge();
    if (!b || typeof b.startGoogleOAuthSignIn !== 'function') {
      if (isCapacitorOAuthSupported()) {
        await startCapacitorCustomTabsOAuth(promptMode);
        return;
      }
      await connectWebFallback(promptMode);
      return;
    }

    authStatus = 'connecting';
    lastAuthError = '';
    syncMessage = 'Đang mở xác thực Google Android...';
    if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
    try {
      b.startGoogleOAuthSignIn(promptMode || 'select_account consent');
    } catch (err) {
      authStatus = 'error';
      lastAuthError = sanitizeAuthError(err?.message || 'Không thể khởi chạy xác thực Google Android.');
      if (typeof window.YouTubeAccountModule !== 'undefined') window.YouTubeAccountModule.renderAccountUI();
    }
  }

  function reconnect() {
    if (hasRefreshToken && navigator.onLine && authStatus !== 'reauth_required') {
      return ensureFreshAccessToken(true).then((tok) => {
        if (tok) {
          showToast('Đã làm mới phiên');
          return true;
        }
        if (authStatus === 'reauth_required') {
          return connect(userEmail ? '' : 'select_account consent');
        }
        return false;
      });
    }
    const hintPrompt = userEmail ? '' : 'select_account consent';
    return connect(hintPrompt);
  }

  function resetClientSideState(markSignedOut = true) {
    if (markSignedOut) explicitlySignedOut = true;
    sessionGeneration++;
    cancelAllPendingRefreshes(null);
    clearExpiryTimer();
    accessToken = null;
    tokenExpiresAt = 0;
    userSub = '';
    userEmail = '';
    userName = '';
    userPicture = '';
    identityState = null;
    youtubeAuthState = null;
    grantedScopes = '';
    hasPersistentSession = false;
    hasRefreshToken = false;
    lastRefreshTransient = false;
    initialHydrationDone = false;
    inFlightHydration = null;
    authStatus = 'disconnected';
    lastAuthError = '';
    syncMessage = 'Chưa kết nối';
    updateExpiredBanner(false);
    if (typeof window.YouTubeApiClient !== 'undefined') {
      window.YouTubeApiClient.clearCache();
    }
    if (typeof window.YouTubeAccountModule !== 'undefined') {
      window.YouTubeAccountModule.clearProfile();
    }
    if (typeof window.YouTubeLibraryModule !== 'undefined') {
      window.YouTubeLibraryModule.clearUserLibraryData();
    }
  }

  async function signOut() {
    const b = getBridge();
    if (b && typeof b.signOutGoogleOAuth === 'function') {
      try { b.signOutGoogleOAuth(); } catch (e) {}
    } else {
      try {
        if (window.google && window.google.accounts && window.google.accounts.id) {
          window.google.accounts.id.disableAutoSelect();
        }
      } catch (e) {}
      await SwAuthClient.call('YMS_AUTH_SIGN_OUT', {}).catch(() => {});
    }
    resetClientSideState(true);
    showToast('Đã đăng xuất Google');
    vibrate();
  }

  async function revokeAccess() {
    const b = getBridge();
    const tok = accessToken;
    if (b && typeof b.revokeGoogleOAuth === 'function') {
      try { b.revokeGoogleOAuth(); } catch (e) {}
    } else {
      try {
        if (window.google && window.google.accounts && window.google.accounts.id) {
          window.google.accounts.id.disableAutoSelect();
        }
      } catch (e) {}
      if (tok && navigator.onLine) {
        try {
          if (window.google && window.google.accounts && window.google.accounts.oauth2) {
            window.google.accounts.oauth2.revoke(tok, () => {});
          }
        } catch (e) {}
      }
      await SwAuthClient.call('YMS_AUTH_REVOKE', {}).catch(() => {});
    }
    resetClientSideState(true);
    showToast('Đã thu hồi quyền Google');
    vibrate();
  }

  function getConfigSummary() {
    return {
      webClientId: GOOGLE_CLIENT_ID,
      androidClientId: getAndroidClientId(),
      redirectUri: CAPACITOR_REDIRECT_URI,
      swPath: SW_SCRIPT_PATH,
      scopes: OAUTH_SCOPES
    };
  }

  return {
    isNativeSupported,
    isCapacitorOAuthSupported,
    getAndroidClientId,
    setAndroidClientId,
    submitAndroidClientIdFromUI,
    handleCapacitorOAuthCallbackUrl,
    parseCapacitorOAuthCallbackUrl,
    generatePkceCodeVerifier,
    computePkceChallengeS256,
    getClientId,
    getConfigSummary,
    setUserEmail,
    initOnLoad,
    whenReady,
    onConnectivityRestored,
    onAppResume,
    hasActiveSession,
    hasValidToken,
    getValidToken,
    ensureFreshAccessToken,
    getState,
    onNativeAuthStateChanged,
    onNativeAuthCompleted,
    connect,
    reconnect,
    signOut,
    revokeAccess,
    markExpired
  };
})();
window.YouTubeOAuthModule = YouTubeOAuthModule;

var YouTubeApiClient = (() => {
  const CACHE_TTL_MS = 10 * 60 * 1000;
  const DEFAULT_TIMEOUT_MS = 12000;
  const responseCache = new Map();
  const inFlightGetRequests = new Map();

  function clearCache() {
    responseCache.clear();
    inFlightGetRequests.clear();
  }

  function invalidateCache(prefixOrMatcher) {
    if (!prefixOrMatcher) {
      clearCache();
      return;
    }
    const matchFn = (typeof prefixOrMatcher === 'function')
      ? prefixOrMatcher
      : (key) => String(key || '').includes(String(prefixOrMatcher));
    for (const key of Array.from(responseCache.keys())) {
      if (matchFn(key)) responseCache.delete(key);
    }
  }

  function sanitizeErrorText(txt) {
    return String(txt || '')
      .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
      .replace(/ya29\.[A-Za-z0-9._\-]+/g, '[REDACTED_TOKEN]');
  }

  function buildFriendlyErrorMessage(status, data, fallbackMsg) {
    const err = data && data.error ? data.error : null;
    const reasons = Array.isArray(err?.errors) ? err.errors.map(e => String(e.reason || '')).filter(Boolean) : [];
    if (status === 401) return 'Phiên đăng nhập Google cần làm mới hoặc xác thực lại.';
    if (reasons.includes('quotaExceeded') || reasons.includes('dailyLimitExceeded') || status === 429) {
      return 'YouTube Data API v3 đã vượt giới hạn quota tạm thời.';
    }
    if (reasons.includes('insufficientPermissions') || reasons.includes('forbidden')) {
      return 'Tài khoản chưa cấp đủ quyền YouTube để thực hiện thao tác này.';
    }
    return sanitizeErrorText(err?.message || fallbackMsg || `Lỗi YouTube API (HTTP ${status})`);
  }

  async function executeFetch(targetUrl, method, token, body, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (body !== null) headers['Content-Type'] = 'application/json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(2000, Number(timeoutMs || DEFAULT_TIMEOUT_MS)));
    try {
      return await fetch(targetUrl, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: ctrl.signal
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const timeoutErr = new Error('NETWORK_TIMEOUT');
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      if (!navigator.onLine) {
        throw new Error('OFFLINE');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function request(url, opts = {}) {
    const {
      method = 'GET',
      body = null,
      requireAuth = true,
      useCache = (method === 'GET'),
      forceRefresh = false,
      cacheKey = url,
      timeoutMs = DEFAULT_TIMEOUT_MS
    } = opts;

    if (!navigator.onLine) {
      throw new Error('OFFLINE');
    }

    const now = Date.now();
    if (useCache && !forceRefresh && responseCache.has(cacheKey)) {
      const hit = responseCache.get(cacheKey);
      if ((now - hit.ts) < CACHE_TTL_MS) {
        return hit.data;
      }
      responseCache.delete(cacheKey);
    }

    const isDedupEligible = (method === 'GET' && !forceRefresh);
    const dedupKey = `${requireAuth ? 'auth' : 'pub'}:${cacheKey}`;
    if (isDedupEligible && inFlightGetRequests.has(dedupKey)) {
      return inFlightGetRequests.get(dedupKey);
    }

    const runRequest = async () => {
      if (typeof YouTubeOAuthModule.whenReady === 'function') {
        await YouTubeOAuthModule.whenReady();
      }
      const hasSession = YouTubeOAuthModule.hasActiveSession();
      let token = (requireAuth || hasSession)
        ? await YouTubeOAuthModule.ensureFreshAccessToken(false, { userInitiated: !!opts.userInitiated })
        : YouTubeOAuthModule.getValidToken();
      const apiKey = (typeof YouTubeEngine !== 'undefined' && YouTubeEngine.getApiKey) ? YouTubeEngine.getApiKey() : '';

      if (requireAuth && !token) {
        if (!navigator.onLine) throw new Error('OFFLINE');
        const st = YouTubeOAuthModule.getState();
        if (st.status === 'offline_hold' || st.lastRefreshTransient) throw new Error('OFFLINE');
        if (st.hasPersistentSession && !st.hasRefreshToken && st.status !== 'reauth_required') {
          YouTubeOAuthModule.markExpired('Phiên tạm Google đã hết hạn — chạm Kết nối lại để làm mới.', { permanent: true });
        }
        throw new Error('AUTH_REQUIRED');
      }
      if (!token && !apiKey) {
        throw new Error('MISSING_API_KEY');
      }

      const withApiKey = (rawUrl) => (!apiKey || rawUrl.includes('key='))
        ? rawUrl
        : `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`;

      let finalUrl = token ? url : withApiKey(url);
      let res = await executeFetch(finalUrl, method, token, body, timeoutMs);

      if (res.status === 401 && token) {
        const renewed = await YouTubeOAuthModule.ensureFreshAccessToken(true, { userInitiated: !!opts.userInitiated });
        if (renewed) {
          token = renewed;
          res = await executeFetch(url, method, token, body, timeoutMs);
        } else {
          const stAfter = YouTubeOAuthModule.getState();
          if (!navigator.onLine || stAfter.status === 'offline_hold' || stAfter.lastRefreshTransient) {
            throw new Error('OFFLINE');
          }
        }
        if (res.status === 401) {
          YouTubeOAuthModule.markExpired('Phiên Google đã hết hạn hoặc bị thu hồi.', { permanent: true });
          if (!requireAuth && apiKey) {
            res = await executeFetch(withApiKey(url), method, null, body, timeoutMs);
          } else {
            const stFinal = YouTubeOAuthModule.getState();
            if (!navigator.onLine || stFinal.status === 'offline_hold' || stFinal.lastRefreshTransient) throw new Error('OFFLINE');
            throw new Error('TOKEN_EXPIRED');
          }
        }
      }

      if (res.status === 204) return {};

      let data = {};
      try {
        data = await res.json();
      } catch (e) {}

      if (res.status === 401) {
        YouTubeOAuthModule.markExpired('Phiên Google đã hết hạn hoặc bị thu hồi.', { permanent: true });
        throw new Error('TOKEN_EXPIRED');
      }

      if (!res.ok || data.error) {
        const msg = buildFriendlyErrorMessage(res.status, data, `HTTP ${res.status}`);
        const err = new Error(msg);
        err.httpStatus = res.status;
        err.apiData = data;
        throw err;
      }

      if (useCache) {
        if (responseCache.size > 80) {
          const oldestKey = responseCache.keys().next().value;
          if (oldestKey) responseCache.delete(oldestKey);
        }
        responseCache.set(cacheKey, { ts: Date.now(), data });
      }

      return data;
    };

    if (!isDedupEligible) {
      return runRequest();
    }

    const p = runRequest().finally(() => {
      inFlightGetRequests.delete(dedupKey);
    });
    inFlightGetRequests.set(dedupKey, p);
    return p;
  }

  return { request, clearCache, invalidateCache };
})();
window.YouTubeApiClient = YouTubeApiClient;

var YouTubeAccountModule = (() => {
  const ACCOUNT_CACHE_KEY = 'yms_yt_account_cache_v1';
  const ACCOUNT_FRESH_MS = 5 * 60 * 1000;
  let userProfile = null;
  let channelInfo = null;
  let lastProfileSyncAt = 0;
  let inFlightProfileLoad = null;

  function saveNonSecretCache() {
    try {
      if (!userProfile && !channelInfo) return;
      localStorage.setItem(ACCOUNT_CACHE_KEY, JSON.stringify({
        accountKey: String((userProfile && userProfile.email) || (YouTubeOAuthModule.getState().userEmail) || '').toLowerCase(),
        userProfile,
        channelInfo,
        savedAt: Date.now()
      }));
    } catch (e) {}
  }

  function clearNonSecretCache() {
    try { localStorage.removeItem(ACCOUNT_CACHE_KEY); } catch (e) {}
  }

  function restoreFromNonSecretCache(expectedEmail = '') {
    try {
      const raw = localStorage.getItem(ACCOUNT_CACHE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return false;
      const exp = String(expectedEmail || '').trim().toLowerCase();
      if (exp && parsed.accountKey && parsed.accountKey !== exp) return false;
      if (parsed.userProfile && !userProfile) userProfile = parsed.userProfile;
      if (parsed.channelInfo && !channelInfo) channelInfo = parsed.channelInfo;
      renderAccountUI();
      return true;
    } catch (e) {
      return false;
    }
  }

  function syncNativeHint(name, email, picture) {
    if (!name && !email && !picture) return;
    if (!userProfile) {
      userProfile = {
        name: name || email || 'Google Account',
        email: email || '',
        picture: picture || ''
      };
    } else {
      if (name) userProfile.name = name;
      if (email) userProfile.email = email;
      if (picture) userProfile.picture = picture;
    }
  }

  function clearProfile() {
    userProfile = null;
    channelInfo = null;
    lastProfileSyncAt = 0;
    clearNonSecretCache();
    renderAccountUI();
  }

  function getChannelInfo() {
    return channelInfo;
  }

  function getUserProfile() {
    return userProfile;
  }

  function normalizeGoogleAvatarUrl(rawUrl) {
    let s = String(rawUrl || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) s = 'https:' + s;
    else if (s.startsWith('http://')) s = 'https://' + s.slice(7);
    if (!/^https:\/\//i.test(s) && !/^data:image\//i.test(s)) return '';
    return s;
  }

  function applyAvatarCandidates(imgEl, rawCandidates, { fallbackUrl = '', onLoaded, onExhausted } = {}) {
    if (!imgEl) return;
    const seen = new Set();
    const queue = [];
    for (const raw of rawCandidates) {
      const clean = normalizeGoogleAvatarUrl(raw);
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        queue.push(clean);
      }
    }

    const reqToken = `${Date.now()}_${Math.random()}`;
    imgEl.dataset.avatarReqToken = reqToken;
    imgEl.referrerPolicy = 'no-referrer';
    imgEl.removeAttribute('crossorigin');

    if (!queue.length) {
      imgEl.onload = null;
      imgEl.onerror = null;
      if (fallbackUrl) imgEl.src = fallbackUrl;
      if (typeof onExhausted === 'function') onExhausted();
      return;
    }

    let idx = 0;
    const tryNext = () => {
      if (imgEl.dataset.avatarReqToken !== reqToken) return;
      if (idx >= queue.length) {
        imgEl.onload = null;
        imgEl.onerror = null;
        if (fallbackUrl) imgEl.src = fallbackUrl;
        if (typeof onExhausted === 'function') onExhausted();
        return;
      }
      const nextUrl = queue[idx++];
      if (imgEl.getAttribute('src') === nextUrl && imgEl.complete && imgEl.naturalWidth > 0) {
        if (typeof onLoaded === 'function') onLoaded(nextUrl);
        return;
      }
      imgEl.src = nextUrl;
    };

    imgEl.onload = () => {
      if (imgEl.dataset.avatarReqToken !== reqToken) return;
      if (imgEl.naturalWidth > 0) {
        if (typeof onLoaded === 'function') onLoaded(imgEl.src);
      } else {
        tryNext();
      }
    };
    imgEl.onerror = () => {
      tryNext();
    };

    tryNext();
  }

  async function loadProfileAndChannel(forceRefresh = false) {
    if (!forceRefresh && userProfile && normalizeGoogleAvatarUrl(userProfile.picture) && channelInfo && (Date.now() - lastProfileSyncAt) < ACCOUNT_FRESH_MS) {
      renderAccountUI();
      return;
    }
    if (inFlightProfileLoad) return inFlightProfileLoad;

    inFlightProfileLoad = (async () => {
      try {
        if (typeof YouTubeOAuthModule.whenReady === 'function') {
          await YouTubeOAuthModule.whenReady();
        }
        const tok = await YouTubeOAuthModule.ensureFreshAccessToken(false);
        if (!tok) {
          restoreFromNonSecretCache(YouTubeOAuthModule.getState().userEmail);
          return;
        }
        const [userResV3, chanRes] = await Promise.all([
          YouTubeApiClient.request('https://www.googleapis.com/oauth2/v3/userinfo', {
            requireAuth: true,
            useCache: false
          }).catch(() => null),
          YouTubeApiClient.request(
            'https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails,statistics&mine=true',
            { requireAuth: true, useCache: true, forceRefresh }
          ).catch(() => null)
        ]);

        let userRes = userResV3;
        if (!userRes || !normalizeGoogleAvatarUrl(userRes.picture)) {
          const userResV2 = await YouTubeApiClient.request('https://www.googleapis.com/oauth2/v2/userinfo', {
            requireAuth: true,
            useCache: false
          }).catch(() => null);
          if (userResV2 && (userResV2.picture || userResV2.email || userResV2.name)) {
            userRes = {
              ...(userRes || {}),
              sub: (userRes && userRes.sub) || userResV2.id || '',
              name: (userRes && userRes.name) || userResV2.name || userResV2.given_name || '',
              email: (userRes && userRes.email) || userResV2.email || '',
              picture: (userRes && normalizeGoogleAvatarUrl(userRes.picture)) || normalizeGoogleAvatarUrl(userResV2.picture) || ''
            };
          }
        }

        const oauthHint = YouTubeOAuthModule.getState();
        const ch = chanRes && Array.isArray(chanRes.items) && chanRes.items[0] ? chanRes.items[0] : null;
        if (ch) {
          const thumbs = ch.snippet?.thumbnails || {};
          channelInfo = {
            id: ch.id,
            title: decodeHtmlEntities(ch.snippet?.title || 'Kênh YouTube'),
            thumbnail: normalizeGoogleAvatarUrl(thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url || ''),
            subscriberCount: ch.statistics?.subscriberCount || '0',
            videoCount: ch.statistics?.videoCount || '0',
            likesPlaylistId: ch.contentDetails?.relatedPlaylists?.likes || 'LL',
            uploadsPlaylistId: ch.contentDetails?.relatedPlaylists?.uploads || ''
          };
        }

        if (userRes) {
          const resolvedPic = normalizeGoogleAvatarUrl(
            userRes.picture
            || (userProfile && userProfile.picture)
            || oauthHint.userPicture
            || (channelInfo && channelInfo.thumbnail)
            || ''
          );
          userProfile = {
            sub: userRes.sub || (userProfile && userProfile.sub) || '',
            name: userRes.name || userRes.given_name || (userProfile && userProfile.name) || 'Google User',
            email: userRes.email || (userProfile && userProfile.email) || '',
            picture: resolvedPic
          };
          YouTubeOAuthModule.setUserEmail(userProfile.email, userProfile.name, userProfile.picture, userProfile.sub);
        } else if (channelInfo && !userProfile) {
          userProfile = {
            name: channelInfo.title,
            email: oauthHint.userEmail || 'YouTube Channel',
            picture: channelInfo.thumbnail
          };
        } else if (channelInfo && userProfile && !normalizeGoogleAvatarUrl(userProfile.picture) && channelInfo.thumbnail) {
          userProfile.picture = channelInfo.thumbnail;
        }

        if (userRes || ch) {
          lastProfileSyncAt = Date.now();
          saveNonSecretCache();
        } else {
          restoreFromNonSecretCache(YouTubeOAuthModule.getState().userEmail);
        }
      } finally {
        inFlightProfileLoad = null;
        renderAccountUI();
      }
    })();

    return inFlightProfileLoad;
  }

  function renderAccountUI() {
    const oauthState = YouTubeOAuthModule.getState();

    const headerAvatar = document.getElementById('yt-header-avatar');
    const headerLabel = document.getElementById('yt-header-account-label');
    const avatarImg = document.getElementById('yt-user-avatar');
    const avatarFallback = document.getElementById('yt-user-avatar-fallback');
    const nameEl = document.getElementById('yt-user-name');
    const emailEl = document.getElementById('yt-user-email');
    const chanEl = document.getElementById('yt-channel-summary');
    const badgeEl = document.getElementById('yt-account-status-badge');
    const syncStatusEl = document.getElementById('yt-oauth-sync-status');
    const errBox = document.getElementById('yt-account-error-box');

    const btnConnect = document.getElementById('btn-yt-oauth-connect');
    const btnSyncNow = document.getElementById('btn-yt-account-sync-now');
    const btnReconnect = document.getElementById('btn-yt-oauth-reconnect');
    const btnSignOut = document.getElementById('btn-yt-oauth-signout');
    const btnRevoke = document.getElementById('btn-yt-oauth-revoke');
    const techInfoEl = document.getElementById('yt-oauth-tech-info');
    const androidOAuthBox = document.getElementById('yt-android-oauth-box');
    const androidClientInput = document.getElementById('yt-android-client-id-input');

    const isSessionActive = !!(oauthState.isConnected || oauthState.hasPersistentSession);
    const displayName = (userProfile && userProfile.name) || oauthState.userName || oauthState.userEmail || '';
    const displayEmail = (userProfile && userProfile.email) || oauthState.userEmail || '';
    const picCandidates = [
      userProfile && userProfile.picture,
      oauthState.userPicture,
      channelInfo && channelInfo.thumbnail
    ];
    const defaultAvatarSvg = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23d0bcff'%3E%3Cpath d='M12 12c2.7 0 5-2.3 5-5s-2.3-5-5-5-5 2.3-5 5 2.3 5 5 5zm0 2c-3.3 0-10 1.7-10 5v3h20v-3c0-3.3-6.7-5-10-5z'/%3E%3C/svg%3E";

    if (headerAvatar) {
      applyAvatarCandidates(headerAvatar, picCandidates, {
        fallbackUrl: defaultAvatarSvg
      });
    }
    const headerPill = document.getElementById('yt-header-account-pill');
    const connectedOk = !!(isSessionActive && oauthState.status !== 'reauth_required');
    const headerTitle = connectedOk && displayName
      ? `Tài khoản: ${displayName}`
      : (oauthState.status === 'reauth_required' ? 'Cần xác thực lại Google' : 'Đăng nhập tài khoản Google');
    if (headerPill) {
      headerPill.classList.toggle('is-connected', connectedOk);
      headerPill.title = headerTitle;
      headerPill.setAttribute('aria-label', headerTitle);
    }
    if (headerLabel) {
      if (connectedOk && displayName) headerLabel.innerText = displayName;
      else if (oauthState.status === 'reauth_required') headerLabel.innerText = displayName ? `${displayName} (Làm mới)` : 'Cần xác thực lại';
      else headerLabel.innerText = 'Đăng nhập';
    }

    if (avatarImg && avatarFallback) {
      avatarFallback.innerText = displayName ? displayName.charAt(0).toUpperCase() : 'Y';
      const hasValidCurImg = !!(avatarImg.getAttribute('src') && avatarImg.complete && avatarImg.naturalWidth > 0 && picCandidates.some(c => normalizeGoogleAvatarUrl(c) === avatarImg.getAttribute('src')));
      if (!hasValidCurImg) {
        avatarImg.style.display = 'none';
        avatarFallback.style.display = 'inline';
      }
      applyAvatarCandidates(avatarImg, picCandidates, {
        onLoaded: () => {
          avatarImg.style.display = 'block';
          avatarFallback.style.display = 'none';
        },
        onExhausted: () => {
          avatarImg.style.display = 'none';
          avatarFallback.style.display = 'inline';
        }
      });
    }

    if (nameEl) {
      nameEl.innerText = displayName || 'Chưa kết nối tài khoản';
    }
    if (emailEl) {
      emailEl.innerText = displayEmail
        ? displayEmail
        : 'Kết nối Google Account để đồng bộ kênh & playlist YouTube cá nhân';
    }
    if (chanEl) {
      if (channelInfo && isSessionActive) {
        chanEl.style.display = 'block';
        chanEl.innerText = `Kênh: ${channelInfo.title} • ${channelInfo.videoCount} video`;
      } else {
        chanEl.style.display = 'none';
      }
    }

    if (badgeEl) {
      badgeEl.className = 'yt-status-line';
      if (oauthState.status === 'connected') {
        badgeEl.classList.add('connected');
        badgeEl.innerHTML = `${ymsDot('solid')} Đã kết nối`;
      } else if (oauthState.status === 'refreshing' || oauthState.status === 'verifying') {
        badgeEl.classList.add('connected');
        badgeEl.innerHTML = oauthState.status === 'verifying' ? `${ymsIcon('refresh', 12, 'is-spinning')} Đang khôi phục phiên` : `${ymsIcon('refresh', 12, 'is-spinning')} Đang làm mới phiên`;
      } else if (oauthState.status === 'offline_hold') {
        badgeEl.classList.add('expiring');
        badgeEl.innerHTML = `${ymsDot('solid')} Ngoại tuyến — giữ phiên`;
      } else if (oauthState.status === 'reauth_required') {
        badgeEl.classList.add('expired');
        badgeEl.innerHTML = `${ymsDot('solid')} Cần xác thực lại`;
      } else if (oauthState.status === 'connecting') {
        badgeEl.innerHTML = `${ymsDot('pulse')} Đang xác thực...`;
      } else if (oauthState.status === 'error') {
        badgeEl.classList.add('error');
        badgeEl.innerHTML = `${ymsDot('solid')} Lỗi kết nối`;
      } else {
        badgeEl.innerHTML = `${ymsDot('solid')} Chưa kết nối`;
      }
    }

    if (syncStatusEl) {
      syncStatusEl.innerText = oauthState.syncMessage || (isSessionActive ? 'Đã kết nối ổn định • Đồng bộ tự động' : 'Chưa kết nối');
    }

    if (errBox) {
      if (oauthState.lastAuthError) {
        errBox.style.display = 'block';
        errBox.innerText = oauthState.lastAuthError;
      } else {
        errBox.style.display = 'none';
      }
    }

    if (btnConnect) btnConnect.style.display = isSessionActive ? 'none' : 'inline-flex';
    if (btnSyncNow) btnSyncNow.style.display = (isSessionActive && oauthState.status !== 'reauth_required') ? 'inline-flex' : 'none';
    if (btnReconnect) btnReconnect.style.display = (oauthState.status === 'reauth_required' || oauthState.status === 'error') ? 'inline-flex' : 'none';
    if (btnSignOut) btnSignOut.style.display = (isSessionActive || !!userProfile || !!displayEmail) ? 'inline-flex' : 'none';
    if (btnRevoke) btnRevoke.style.display = isSessionActive ? 'inline-flex' : 'none';

    if (techInfoEl) {
      const cfg = typeof YouTubeOAuthModule.getConfigSummary === 'function' ? YouTubeOAuthModule.getConfigSummary() : {};
      const flowLabel = oauthState.isNativeSupported
        ? 'Native Android OAuth Bridge'
        : (YouTubeOAuthModule.isCapacitorOAuthSupported() ? 'Capacitor PKCE + Chrome Custom Tabs' : 'Web OAuth 2.0 + Dedicated SW');
      techInfoEl.innerHTML = `
        <div><strong>Cơ chế xác thực:</strong> ${escapeHtml(flowLabel)}</div>
        <div><strong>Android Client ID:</strong> <code>${escapeHtml(cfg.androidClientId || '')}</code></div>
        <div><strong>Web Client ID:</strong> <code>${escapeHtml(cfg.webClientId || '')}</code></div>
        <div><strong>Redirect URI:</strong> <code>${escapeHtml(cfg.redirectUri || 'com.yms.music:/oauth2redirect')}</code></div>
        <div><strong>Phiên &amp; Lưu trữ:</strong> <code>${escapeHtml(cfg.swPath || './yms-auth-sw.js')}</code> (${escapeHtml(oauthState.persistenceMode || 'auto')})</div>
      `;
    }

    if (androidOAuthBox) {
      const showCapClientCfg = typeof YouTubeOAuthModule.isCapacitorOAuthSupported === 'function' && YouTubeOAuthModule.isCapacitorOAuthSupported();
      androidOAuthBox.style.display = showCapClientCfg ? 'flex' : 'none';
      if (showCapClientCfg && androidClientInput && !androidClientInput.value && typeof YouTubeOAuthModule.getAndroidClientId === 'function') {
        androidClientInput.value = YouTubeOAuthModule.getAndroidClientId();
      }
    }

    if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.refreshAll === 'function') {
      YMSSettings.refreshAll();
    }
  }

  return {
    syncNativeHint,
    restoreFromNonSecretCache,
    loadProfileAndChannel,
    clearProfile,
    getChannelInfo,
    getUserProfile,
    renderAccountUI
  };
})();
window.YouTubeAccountModule = YouTubeAccountModule;

function openYouTubeAccountSheet() {
  const sheet = document.getElementById('yt-account-sheet');
  const backdrop = document.getElementById('sheet-backdrop');
  if (!sheet) return;
  const adv = document.getElementById('yt-oauth-advanced-details');
  if (adv) adv.open = false;

  if (typeof closeAllOverlays === 'function') closeAllOverlays();
  if (typeof YouTubeAccountModule !== 'undefined') YouTubeAccountModule.renderAccountUI();

  if (typeof pushOverlayState === 'function') pushOverlayState('sheet');
  if (backdrop) backdrop.classList.add('active');
  sheet.classList.add('active');
  if (typeof vibrate === 'function') vibrate();

  if (typeof YouTubeOAuthModule !== 'undefined' && typeof YouTubeOAuthModule.whenReady === 'function') {
    YouTubeOAuthModule.whenReady().then(() => {
      if (typeof YouTubeAccountModule !== 'undefined') YouTubeAccountModule.renderAccountUI();
    }).catch(() => {});
  }
}
window.openYouTubeAccountSheet = openYouTubeAccountSheet;

function closeYouTubeAccountSheet() {
  if (typeof closeAllOverlays === 'function') {
    closeAllOverlays();
    return;
  }
  document.getElementById('yt-account-sheet')?.classList.remove('active');
  document.getElementById('sheet-backdrop')?.classList.remove('active');
}
window.closeYouTubeAccountSheet = closeYouTubeAccountSheet;

function confirmYouTubeSignOutAction() {
  if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.confirmYouTubeSignOut === 'function') {
    YMSSettings.confirmYouTubeSignOut();
    return;
  }
  if (typeof YouTubeOAuthModule !== 'undefined' && typeof YouTubeOAuthModule.signOut === 'function') {
    YouTubeOAuthModule.signOut();
  }
}
window.confirmYouTubeSignOutAction = confirmYouTubeSignOutAction;

async function syncYouTubeAccountNow() {
  const syncEl = document.getElementById('yt-oauth-sync-status');
  if (syncEl) syncEl.innerText = 'Đang đồng bộ thư viện YouTube...';
  if (typeof showToast === 'function') showToast('Đang đồng bộ...');
  if (typeof vibrate === 'function') vibrate();
  try {
    if (typeof YouTubeLibraryModule !== 'undefined') {
      const mode = typeof YouTubeLibraryModule.getLibraryMode === 'function' ? YouTubeLibraryModule.getLibraryMode() : 'playlists';
      if (typeof YouTubeLibraryModule.syncPlaylists === 'function') {
        await YouTubeLibraryModule.syncPlaylists(true);
      }
      if (mode !== 'playlists' && typeof YouTubeLibraryModule.syncLibrary === 'function') {
        await YouTubeLibraryModule.syncLibrary(true);
      }
    }
    if (typeof YouTubeAccountModule !== 'undefined') {
      await YouTubeAccountModule.loadProfileAndChannel(true);
    }
    if (typeof showToast === 'function') showToast('Đã đồng bộ YouTube');
  } catch (err) {
    if (syncEl) syncEl.innerText = 'Đồng bộ chưa hoàn tất';
  }
}
window.syncYouTubeAccountNow = syncYouTubeAccountNow;

var YouTubePlayerBridge = (() => {
  function isTrackPlayable(track) {
    if (!track || track.unavailable === true || track.embeddable === false) return false;
    return !!extractYouTubeVideoId(track.videoId || track.url || '');
  }

  async function playTrack(track, trackList, index, playlistContext = null) {
    if (!track) return false;
    const validId = extractYouTubeVideoId(track.videoId || track.url || '');
    if (!validId || track.unavailable || track.embeddable === false) {
      showToast(track.unavailableReason || (!validId ? 'ID video không hợp lệ' : 'Video không khả dụng'));
      return false;
    }
    vibrate();

    const rawList = Array.isArray(trackList) ? trackList : [track];
    const playableQueue = rawList.filter(isTrackPlayable);
    const queueToUse = playableQueue.length ? playableQueue : [track];
    let targetIdx = queueToUse.findIndex(t => t === track || extractYouTubeVideoId(t.videoId) === validId);
    if (targetIdx < 0) targetIdx = 0;

    const plId = playlistContext && playlistContext.playlistId ? playlistContext.playlistId : null;
    const plTitle = playlistContext && playlistContext.playlistTitle ? playlistContext.playlistTitle : '';

    const started = await UnifiedPlaybackController.playYouTubeTrack(track, queueToUse, targetIdx, plId, plTitle);
    if (started) {
      setTab('player', document.querySelectorAll('.nav-item')[0]);
    }
    return started;
  }

  function toggleFavorite(track, btnEl) {
    const validId = track ? extractYouTubeVideoId(track.videoId) : null;
    if (!validId) return;
    const key = `yt:${validId}`;
    const added = !favorites.has(key);
    if (added) favorites.add(key);
    else favorites.delete(key);
    safeSetStorage('yms_favs', JSON.stringify(Array.from(favorites)));

    try {
      const map = JSON.parse(safeGetStorage('yms_yt_fav_meta_v1', '{}'));
      if (added) {
        map[validId] = buildUnifiedTrackDescriptorFromYouTube({ ...track, videoId: validId });
      } else {
        delete map[validId];
      }
      safeSetStorage('yms_yt_fav_meta_v1', JSON.stringify(map));
    } catch (e) {}

    if (btnEl) {
      btnEl.classList.toggle('fav-active', added);
      btnEl.innerHTML = added ? ymsIcon('heart', 17) : ymsIcon('heartOutline', 17);
    }
    const activeYt = UnifiedPlaybackController.getActiveSource() === 'youtube' ? YouTubeEngine.getCurrentTrack() : null;
    if (activeYt && activeYt.videoId === validId) {
      updateFavUI(key);
    }
    if (currentLibCategory === 'favs') renderLibraryView();
    if (typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.markViewsDirty === 'function') {
      YouTubeLibraryModule.markViewsDirty();
    }
    showToast(added ? 'Đã thích' : 'Đã bỏ thích');
    vibrate();
  }

  async function enqueueAll(tracks, shufflePlay = false, playlistContext = null) {
    const playable = (Array.isArray(tracks) ? tracks : []).filter(isTrackPlayable);
    if (!playable.length) {
      const hasAny = Array.isArray(tracks) && tracks.length > 0;
      showToast(hasAny ? 'Các bài không khả dụng' : 'Không có bài để phát');
      return;
    }
    const shBtn = document.getElementById('btn-shuffle');
    if (shufflePlay) {
      isShuffle = true;
      safeSetStorage('yms_shuffle', 'true');
      if (shBtn) shBtn.classList.add('active');
      if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
      const randIdx = Math.floor(Math.random() * playable.length);
      await playTrack(playable[randIdx], playable, randIdx, playlistContext);
    } else {
      isShuffle = false;
      safeSetStorage('yms_shuffle', 'false');
      if (shBtn) shBtn.classList.remove('active');
      if (typeof syncPlayerMoreMenuState === 'function') syncPlayerMoreMenuState();
      await playTrack(playable[0], playable, 0, playlistContext);
    }
  }

  async function addTracksToQueue(tracks) {
    const list = (Array.isArray(tracks) ? tracks : [])
      .filter(isTrackPlayable)
      .map(t => buildUnifiedTrackDescriptorFromYouTube(t));
    if (!list.length) {
      showToast('Không có bài để thêm');
      return;
    }
    const n = await UnifiedPlaybackController.enqueueTracks(list, false);
    showToast(`Đã thêm ${n} bài`);
    vibrate();
  }

  return {
    isTrackPlayable,
    playTrack,
    toggleFavorite,
    enqueueAll,
    addTracksToQueue
  };
})();
window.YouTubePlayerBridge = YouTubePlayerBridge;

/* ==========================================================================
   4. YOUTUBE LIBRARY MODULE (Discover, Library, Search Overlay & Infinite Scroll) & INIT
   ========================================================================== */
var YouTubeLibraryModule = (() => {
  const YT_LIBRARY_CACHE_KEY = 'yms_yt_library_cache_v1';
  const YT_RECENT_PLAYED_KEY = 'yms_yt_recent_played_v1';
  const MAX_RECENT_PLAYED = 50;
  const LIB_PAGE_CHUNK = 30;
  const SYNC_FRESHNESS_MS = 3 * 60 * 1000;

  let currentSubTab = 'discover';
  let lastBrowseTab = 'discover';
  let browseScrollTop = 0;

  let libraryMode = 'playlists';
  let libFilterQuery = '';
  let libSortMode = 'default';
  let libTracksLimit = LIB_PAGE_CHUNK;

  let recentPlayedTracks = loadRecentPlayedTracks();
  let libraryItems = [];
  let libraryNextToken = null;
  let libraryLastSync = 0;
  let librarySyncedMode = '';
  let isLoadingLibrary = false;
  let libraryLoadMoreError = '';

  let userPlaylists = [];
  let playlistsNextToken = null;
  let playlistsLastSync = 0;
  let isLoadingPlaylists = false;
  let playlistsLoadMoreError = '';

  let activePlaylistMeta = null;
  let activePlaylistItems = [];
  let activePlaylistNextToken = null;
  let activePlaylistRequireAuth = true;
  let isLoadingPlaylistItems = false;
  let playlistItemsLoadMoreError = '';

  let searchType = 'all';
  let typedResults = [];
  let typedNextToken = null;
  let typedLastQuery = '';
  let isLoadingTypedSearch = false;
  let typedSearchLoadMoreError = '';
  let searchVideoLoadState = { loading: false, error: '' };
  let drilldownState = null;
  let isLoadingDrilldown = false;
  let drilldownLoadMoreError = '';
  let pendingYtPlaylistTrack = null;
  let discoverDirty = false;
  let libraryViewDirty = false;

  /* ------------------------------------------------------------------------
     Single Lifecycle-Managed IntersectionObserver Infinite Scroll Controller
     ------------------------------------------------------------------------ */
  const ytInfiniteScroll = (() => {
    const feeds = new Map();
    let observer = null;
    let scrollFallbackBound = false;

    function getObserver() {
      if (observer) return observer;
      if (typeof IntersectionObserver !== 'function') return null;
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const key = entry.target?.dataset?.ytFeedKey;
          if (!key) continue;
          const st = feeds.get(key);
          if (!st || !st.active || !st.hasMore || st.isLoading || st.error) continue;
          if (observer && entry.target) {
            try { observer.unobserve(entry.target); } catch (e) {}
          }
          if (typeof st.onLoadMore === 'function') {
            Promise.resolve(st.onLoadMore()).catch(() => {});
          }
        }
      }, { root: null, rootMargin: '240px 0px', threshold: 0.01 });
      return observer;
    }

    function ensureScrollFallback() {
      if (scrollFallbackBound || typeof IntersectionObserver === 'function') return;
      const tabYt = document.getElementById('tab-youtube');
      if (!tabYt) return;
      scrollFallbackBound = true;
      let rafPending = false;
      tabYt.addEventListener('scroll', () => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          for (const [, st] of feeds) {
            if (!st.active || !st.hasMore || st.isLoading || st.error || !st.el) continue;
            const rect = st.el.getBoundingClientRect();
            const vh = window.innerHeight || document.documentElement.clientHeight || 800;
            if (rect.top <= vh + 240 && typeof st.onLoadMore === 'function') {
              Promise.resolve(st.onLoadMore()).catch(() => {});
            }
          }
        });
      }, { passive: true });
    }

    function unobserveEl(el) {
      if (observer && el) {
        try { observer.unobserve(el); } catch (e) {}
      }
    }

    function sync(key, cfg) {
      const el = document.getElementById(cfg.sentinelId);
      const prev = feeds.get(key) || {};
      const state = {
        ...prev,
        ...cfg,
        key,
        el
      };
      feeds.set(key, state);

      if (!el) return;
      el.dataset.ytFeedKey = key;

      if (!state.active || (!state.itemCount && !state.isLoading && !state.error)) {
        unobserveEl(el);
        el.style.display = 'none';
        el.innerHTML = '';
        return;
      }

      if (state.error) {
        unobserveEl(el);
        el.style.display = 'block';
        el.innerHTML = `
          <div class="yt-sentinel-error">
            <span>${escapeHtml(state.error)}</span>
            <button type="button" class="btn-tool yt-sentinel-retry-btn" data-yt-retry="${escapeHtml(key)}">${ymsIcon('refresh', 13)} Thử lại</button>
          </div>
        `;
        const retryBtn = el.querySelector('[data-yt-retry]');
        if (retryBtn) {
          retryBtn.onclick = () => {
            if (typeof state.onRetry === 'function') state.onRetry();
            else if (typeof state.onLoadMore === 'function') state.onLoadMore();
          };
        }
        return;
      }

      if (state.isLoading) {
        unobserveEl(el);
        el.style.display = 'block';
        el.innerHTML = '<div class="yt-sentinel-loading"><span class="yt-sentinel-spinner" aria-hidden="true"></span><span>Đang tải thêm...</span></div>';
        return;
      }

      if (state.hasMore) {
        el.style.display = 'block';
        el.innerHTML = '<div class="yt-sentinel-more-hint">Cuộn xuống để tải thêm...</div>';
        const obs = getObserver();
        if (obs) {
          try { obs.unobserve(el); } catch (e) {}
          obs.observe(el);
        } else {
          ensureScrollFallback();
        }
        return;
      }

      unobserveEl(el);
      if (state.itemCount > 0) {
        el.style.display = 'block';
        el.innerHTML = `<div class="yt-sentinel-end">Đã hiển thị tất cả (${state.itemCount})</div>`;
      } else {
        el.style.display = 'none';
        el.innerHTML = '';
      }
    }

    function deactivate(key) {
      const prev = feeds.get(key);
      if (!prev) {
        return;
      }
      prev.active = false;
      if (prev.el) {
        unobserveEl(prev.el);
        prev.el.style.display = 'none';
        prev.el.innerHTML = '';
      }
    }

    function disconnectAllIfIdle() {
      let anyObserved = false;
      for (const [, st] of feeds) {
        if (st.active && st.hasMore && !st.isLoading && !st.error) {
          anyObserved = true;
          break;
        }
      }
      if (!anyObserved && observer) {
        try { observer.disconnect(); } catch (e) {}
      }
    }

    function deactivateAllExcept(activeKey) {
      for (const [k] of feeds) {
        if (k !== activeKey) deactivate(k);
      }
      disconnectAllIfIdle();
    }

    return { sync, deactivate, deactivateAllExcept, disconnectAllIfIdle };
  })();

  function dedupTracksByVideoId(existing, incoming) {
    const out = Array.isArray(existing) ? [...existing] : [];
    const seen = new Set(out.map(t => (t && (extractYouTubeVideoId(t.videoId || '') || t.playlistItemId)) || '').filter(Boolean));
    let addedCount = 0;
    for (const item of (Array.isArray(incoming) ? incoming : [])) {
      if (!item) continue;
      const key = extractYouTubeVideoId(item.videoId || '') || item.playlistItemId || '';
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push(item);
      addedCount++;
    }
    return { items: out, addedCount };
  }

  function dedupPlaylistsById(existing, incoming) {
    const out = Array.isArray(existing) ? [...existing] : [];
    const seen = new Set(out.map(p => p && p.id).filter(Boolean));
    let addedCount = 0;
    for (const pl of (Array.isArray(incoming) ? incoming : [])) {
      if (!pl || (pl.id && seen.has(pl.id))) continue;
      if (pl.id) seen.add(pl.id);
      out.push(pl);
      addedCount++;
    }
    return { items: out, addedCount };
  }

  function dedupTypedEntries(existing, incoming) {
    const out = Array.isArray(existing) ? [...existing] : [];
    const getEntryKey = (e) => {
      if (!e) return '';
      if (e.kind === 'video') return `v:${extractYouTubeVideoId(e.item?.videoId || '')}`;
      if (e.kind === 'channel') return `c:${e.channelId || ''}`;
      if (e.kind === 'playlist') return `p:${e.playlistId || ''}`;
      return '';
    };
    const seen = new Set(out.map(getEntryKey).filter(Boolean));
    let addedCount = 0;
    for (const entry of (Array.isArray(incoming) ? incoming : [])) {
      const k = getEntryKey(entry);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(entry);
      addedCount++;
    }
    return { items: out, addedCount };
  }

  function loadRecentPlayedTracks() {
    try {
      const parsed = JSON.parse(safeGetStorage(YT_RECENT_PLAYED_KEY, '[]'));
      return Array.isArray(parsed) ? parsed.filter(it => it && extractYouTubeVideoId(it.videoId || '')) : [];
    } catch (e) {
      return [];
    }
  }

  function saveRecentPlayedTracks() {
    safeSetStorage(YT_RECENT_PLAYED_KEY, JSON.stringify(recentPlayedTracks.slice(0, MAX_RECENT_PLAYED)));
  }

  function recordPlayedTrack(rawTrack) {
    if (!rawTrack) return;
    const videoId = extractYouTubeVideoId(rawTrack.videoId || rawTrack.id || '');
    if (!videoId) return;
    const cleanTitle = decodeHtmlEntities(rawTrack.title || `YouTube (${videoId})`);
    const channelTitle = decodeHtmlEntities(rawTrack.channelTitle || rawTrack.artist || 'YouTube');
    const entry = {
      source: 'youtube',
      videoId,
      title: cleanTitle,
      artist: decodeHtmlEntities(rawTrack.artist || channelTitle),
      channelTitle,
      album: rawTrack.album || '',
      thumbnail: rawTrack.thumbnail || rawTrack.coverUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      duration: Number(rawTrack.duration || 0),
      embeddable: rawTrack.embeddable !== false,
      unavailable: !!rawTrack.unavailable,
      playedAt: Date.now()
    };
    recentPlayedTracks = [
      entry,
      ...recentPlayedTracks.filter(it => extractYouTubeVideoId(it?.videoId || '') !== videoId)
    ].slice(0, MAX_RECENT_PLAYED);
    saveRecentPlayedTracks();
    discoverDirty = true;
    libraryViewDirty = true;
    const onYtTab = !!document.getElementById('tab-youtube')?.classList.contains('active');
    if (onYtTab) {
      if (currentSubTab === 'discover') renderDiscoverView();
      else if (currentSubTab === 'library' && libraryMode === 'history') renderLibraryHistory();
    }
  }

  function clearPlayHistory() {
    if (!recentPlayedTracks.length) return;
    const doClear = () => {
      recentPlayedTracks = [];
      saveRecentPlayedTracks();
      discoverDirty = true;
      libraryViewDirty = true;
      const onYtTab = !!document.getElementById('tab-youtube')?.classList.contains('active');
      if (onYtTab) {
        if (currentSubTab === 'discover') renderDiscoverView();
        if (currentSubTab === 'library' && libraryMode === 'history') renderLibraryHistory();
      }
      if (typeof showToast === 'function') showToast('Đã xóa lịch sử nghe');
    };
    if (typeof YMSSettings !== 'undefined' && typeof YMSSettings.openConfirmDialog === 'function') {
      YMSSettings.openConfirmDialog({
        title: 'Xóa lịch sử nghe',
        message: 'Xóa toàn bộ lịch sử bài hát YouTube Music đã nghe gần đây?',
        confirmLabel: 'Xóa lịch sử',
        destructive: true,
        onConfirm: doClear
      });
    } else {
      doClear();
    }
  }

  function makeGradientArtSvg(label, c1, c2) {
    const safe = String(label || '♪').slice(0, 3);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="120" height="120" rx="18" fill="url(#g)"/><circle cx="96" cy="24" r="28" fill="rgba(255,255,255,0.12)"/><text x="60" y="70" text-anchor="middle" fill="#ffffff" font-family="system-ui,-apple-system,sans-serif" font-size="34" font-weight="800">${escapeHtml(safe)}</text></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  function saveNonSecretLibraryCache() {
    try {
      if (!YouTubeOAuthModule.hasActiveSession()) return;
      const acctKey = String(YouTubeOAuthModule.getState().userEmail || '').toLowerCase();
      const prev = JSON.parse(localStorage.getItem(YT_LIBRARY_CACHE_KEY) || '{}');
      const next = (prev && prev.accountKey === acctKey) ? prev : { accountKey: acctKey };
      if (libraryMode === 'likes' && libraryItems.length) { next.likes = libraryItems.slice(0, 40); next.likesSync = libraryLastSync; }
      else if (libraryMode === 'uploads' && libraryItems.length) { next.uploads = libraryItems.slice(0, 40); next.uploadsSync = libraryLastSync; }
      if (userPlaylists.length) { next.playlists = userPlaylists.slice(0, 40); next.playlistsSync = playlistsLastSync; }
      next.savedAt = Date.now();
      localStorage.setItem(YT_LIBRARY_CACHE_KEY, JSON.stringify(next));
    } catch (e) {}
  }

  function clearNonSecretLibraryCache() {
    try { localStorage.removeItem(YT_LIBRARY_CACHE_KEY); } catch (e) {}
  }

  function restoreFromNonSecretCache(expectedEmail = '') {
    try {
      const raw = localStorage.getItem(YT_LIBRARY_CACHE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return false;
      const exp = String(expectedEmail || '').trim().toLowerCase();
      if (exp && parsed.accountKey && parsed.accountKey !== exp) return false;
      if (libraryMode === 'likes' && Array.isArray(parsed.likes) && !libraryItems.length) {
        libraryItems = parsed.likes; libraryLastSync = Number(parsed.likesSync || 0); librarySyncedMode = 'likes';
      } else if (libraryMode === 'uploads' && Array.isArray(parsed.uploads) && !libraryItems.length) {
        libraryItems = parsed.uploads; libraryLastSync = Number(parsed.uploadsSync || 0); librarySyncedMode = 'uploads';
      }
      if (Array.isArray(parsed.playlists) && !userPlaylists.length) {
        userPlaylists = parsed.playlists; playlistsLastSync = Number(parsed.playlistsSync || 0);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function normalizeYouTubeTrack(raw) {
    if (!raw) return null;
    const snippet = raw.snippet || {};
    const isPlaylistItem = raw.kind === 'youtube#playlistItem';
    if (snippet.resourceId && snippet.resourceId.kind && snippet.resourceId.kind !== 'youtube#video') return null;

    let candidateId = '';
    if (snippet.resourceId && snippet.resourceId.videoId) candidateId = snippet.resourceId.videoId;
    else if (raw.contentDetails && raw.contentDetails.videoId) candidateId = raw.contentDetails.videoId;
    else if (raw.id && typeof raw.id === 'object' && raw.id.videoId) candidateId = raw.id.videoId;
    else if (raw.videoId) candidateId = raw.videoId;
    else if (!isPlaylistItem && typeof raw.id === 'string') candidateId = raw.id;
    else if (raw.url) candidateId = raw.url;

    const videoId = extractYouTubeVideoId(String(candidateId || ''));
    const rawTitle = decodeHtmlEntities(snippet.title || raw.title || (videoId ? `YouTube (${videoId})` : 'Video không hợp lệ'));
    const lowerTitle = rawTitle.trim().toLowerCase();
    const thumbs = snippet.thumbnails || {};
    const rawThumb = raw.thumbnail || thumbs.high?.url || thumbs.medium?.url || thumbs.standard?.url || thumbs.default?.url || '';
    const isDeletedOrPrivate = (lowerTitle === 'deleted video' || lowerTitle === 'private video' || lowerTitle === 'video đã bị xóa' || lowerTitle === 'video riêng tư') && !rawThumb;
    if (!videoId && !isPlaylistItem) return null;

    let unavailable = !!raw.unavailable;
    let unavailableReason = raw.unavailableReason || '';
    if (!videoId) { unavailable = true; unavailableReason = 'Video ID không hợp lệ hoặc không khả dụng'; }
    else if (isDeletedOrPrivate) {
      unavailable = true;
      unavailableReason = (lowerTitle.includes('private') || lowerTitle.includes('riêng')) ? 'Video ở chế độ riêng tư' : 'Video đã bị xóa hoặc không khả dụng';
    }

    const channelTitle = decodeHtmlEntities(snippet.videoOwnerChannelTitle || snippet.channelTitle || raw.channelTitle || (unavailable ? 'Không khả dụng' : 'YouTube'));
    const cleanMeta = extractCleanSongQueryFromYouTube(rawTitle, channelTitle);
    const thumbUrl = unavailable ? defaultSvgCover : (rawThumb || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : defaultSvgCover));
    const embeddable = unavailable ? false : (raw.status ? (raw.status.embeddable !== false) : (raw.embeddable !== false));

    return {
      source: 'youtube',
      videoId: videoId || '',
      title: rawTitle,
      artist: cleanMeta.artist || channelTitle,
      channelTitle,
      album: raw.album || '',
      thumbnail: thumbUrl,
      duration: raw.duration !== undefined ? Number(raw.duration || 0) : parseIso8601Duration(raw.contentDetails?.duration),
      embeddable,
      unavailable,
      unavailableReason,
      privacyStatus: raw.status?.privacyStatus || raw.privacyStatus || '',
      playlistItemId: raw.playlistItemId || (isPlaylistItem ? raw.id : ''),
      publishedAt: snippet.publishedAt || ''
    };
  }

  async function enrichVideoDurations(tracks, needCategory = false) {
    const missingIds = [];
    const seenIds = new Set();
    for (const t of tracks) {
      const validId = t && !t.unavailable ? extractYouTubeVideoId(t.videoId) : null;
      const missingMeta = !t.duration || (needCategory && !t.categoryId);
      if (validId && missingMeta && !seenIds.has(validId)) { seenIds.add(validId); missingIds.push(validId); }
    }
    if (!missingIds.length) return tracks;

    const chunks = [];
    for (let i = 0; i < missingIds.length; i += 25) chunks.push(missingIds.slice(i, i + 25));
    const detailsMap = new Map();
    const succeededIds = new Set();

    for (const chunk of chunks) {
      try {
        const fields = encodeURIComponent('items(id,snippet(title,channelTitle,categoryId,description,tags,liveBroadcastContent),contentDetails/duration,status/embeddable,status/privacyStatus)');
        const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${encodeURIComponent(chunk.join(','))}&fields=${fields}`;
        const data = await YouTubeApiClient.request(url, { requireAuth: false, useCache: true });
        if (data && Array.isArray(data.items)) {
          chunk.forEach(id => succeededIds.add(id));
          for (const v of data.items) {
            detailsMap.set(v.id, {
              duration: parseIso8601Duration(v.contentDetails?.duration),
              embeddable: v.status?.embeddable !== false,
              privacyStatus: v.status?.privacyStatus || '',
              categoryId: String(v.snippet?.categoryId || ''),
              title: v.snippet?.title ? decodeHtmlEntities(v.snippet.title) : '',
              channelTitle: v.snippet?.channelTitle ? decodeHtmlEntities(v.snippet.channelTitle) : '',
              description: v.snippet?.description || '',
              tags: Array.isArray(v.snippet?.tags) ? v.snippet.tags : [],
              liveBroadcastContent: String(v.snippet?.liveBroadcastContent || '')
            });
          }
        }
      } catch (e) {}
    }

    return tracks.map(t => {
      if (!t || !t.videoId || t.unavailable) return t;
      const det = detailsMap.get(t.videoId);
      if (det) {
        return {
          ...t,
          title: det.title || t.title,
          channelTitle: det.channelTitle || t.channelTitle,
          duration: det.duration || t.duration,
          embeddable: det.embeddable,
          privacyStatus: det.privacyStatus || t.privacyStatus,
          categoryId: det.categoryId || t.categoryId || '',
          description: det.description || t.description || '',
          tags: det.tags || t.tags || [],
          liveBroadcastContent: det.liveBroadcastContent || t.liveBroadcastContent || '',
          unavailableReason: !det.embeddable ? 'Chủ sở hữu video không cho phép phát nhúng' : (t.unavailableReason || '')
        };
      }
      if (succeededIds.has(t.videoId)) {
        return { ...t, unavailable: true, embeddable: false, unavailableReason: 'Video đã bị xóa hoặc ở chế độ riêng tư' };
      }
      return t;
    });
  }

  function formatPrivacyText(privacy) {
    const p = String(privacy || 'public').toLowerCase();
    if (p === 'private') return 'Riêng tư';
    if (p === 'unlisted') return 'Không công khai';
    return 'Công khai';
  }

  function formatSyncTimeLabel(ts) {
    if (!ts) return 'Chưa đồng bộ';
    const d = new Date(ts);
    return `Đồng bộ lúc ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function renderAuthPromptCard(targetEl, title, desc) {
    if (!targetEl) return;
    targetEl.innerHTML = `
      <div class="ytm-empty-box">
        <div style="font-weight:800; font-size:14.5px; color:var(--on-surface);">${escapeHtml(title)}</div>
        <div style="color:var(--outline); font-size:12px; line-height:1.48; max-width:300px;">${escapeHtml(desc)}</div>
        <button type="button" class="btn-tool active" style="min-height:42px; padding:8px 16px;" onclick="openYouTubeAccountSheet()">Kết nối tài khoản Google</button>
      </div>
    `;
  }

  function renderTrackCardsList(containerEl, tracks, contextTag, playlistContext = null) {
    if (!containerEl) return;
    if (!tracks || !tracks.length) {
      containerEl._ytStructSig = '';
      containerEl.innerHTML = `<div class="ytm-empty-box">${contextTag === 'drilldown' ? 'Không tìm thấy nhạc phù hợp' : 'Không có bài hát nào trong mục này.'}</div>`;
      return;
    }
    const plId = playlistContext && playlistContext.playlistId ? playlistContext.playlistId : '';
    const structSig = `${contextTag || ''}|${plId}|` + tracks.map(item => {
      if (!item) return '';
      const validId = extractYouTubeVideoId(item.videoId || '');
      return `${validId}|${item.unavailable ? 1 : 0}|${item.embeddable === false ? 0 : 1}|${item.duration || 0}|${item.title || ''}`;
    }).join('\n');

    if (containerEl._ytStructSig === structSig && containerEl.querySelector('.ytm-tracks-container')) {
      patchYouTubeCardStatesInContainer(containerEl);
      return;
    }
    containerEl._ytStructSig = structSig;

    const activeYt = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube')
      ? YouTubeEngine.getCurrentTrack()
      : null;
    const surface = document.createElement('div');
    surface.className = 'ytm-tracks-container';

    tracks.forEach((item, idx) => {
      if (!item) return;
      const validId = extractYouTubeVideoId(item.videoId || '');
      const isCurrent = !!(activeYt && validId && activeYt.videoId === validId);
      const isUnavailable = !!item.unavailable || !validId;
      const isBlocked = isUnavailable || item.embeddable === false;
      const isFav = (validId && typeof favorites !== 'undefined') ? favorites.has(`yt:${validId}`) : false;
      const durStr = isUnavailable ? 'N/A' : (item.duration > 0 ? fmtTime(item.duration) : 'YT');

      let subLine = item.channelTitle || item.artist || 'YouTube';
      if (isUnavailable) subLine = item.unavailableReason || 'Video không khả dụng';
      else if (item.embeddable === false) subLine = `Không nhúng được · ${item.channelTitle || 'YouTube'}`;

      const card = document.createElement('div');
      card.className = `yt-result-card${isCurrent ? ' is-playing' : ''}${isBlocked ? ' is-unplayable' : ''}`;
      if (validId) card.dataset.vid = validId;
      card.innerHTML = `
        <div class="yt-thumb-wrap">
          <img class="yt-thumb-img" src="${escapeHtml(item.thumbnail || defaultSvgCover)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;">
          <span class="yt-dur-badge">${durStr}</span>
        </div>
        <div class="song-info">
          <span class="song-card-title" style="${isCurrent ? 'color:var(--primary);' : ''}">${escapeHtml(item.title)}</span>
          <span class="song-card-sub">${escapeHtml(subLine)}</span>
        </div>
        <div class="yt-card-actions" onclick="event.stopPropagation();">
          <button type="button" class="yt-icon-btn ${isFav ? 'fav-active' : ''}" data-action="fav" aria-label="Yêu thích" title="Yêu thích" ${!validId ? 'disabled style="opacity:0.35;"' : ''}>${isFav ? ymsIcon('heart', 17) : ymsIcon('heartOutline', 17)}</button>
          <button type="button" class="yt-icon-btn" data-action="ytpl" aria-label="Thêm vào Playlist YouTube" title="Thêm vào Playlist YouTube" style="font-size:11px; font-weight:800;" ${!validId ? 'disabled style="opacity:0.35;"' : ''}>+YT</button>
          <button type="button" class="yt-icon-btn" data-action="ymspl" aria-label="Thêm vào Playlist YMS" title="Thêm vào Playlist YMS" ${isUnavailable ? 'disabled style="opacity:0.35;"' : ''}>+</button>
        </div>
      `;
      card.querySelector('[data-action="fav"]').onclick = (ev) => { if (validId) YouTubePlayerBridge.toggleFavorite(item, ev.currentTarget); };
      card.querySelector('[data-action="ytpl"]').onclick = () => { if (validId) openAddToYouTubePlaylistModal(item); };
      card.querySelector('[data-action="ymspl"]').onclick = () => { if (!isUnavailable && typeof openAddTrackToPlaylistModal === 'function') openAddTrackToPlaylistModal(buildUnifiedTrackDescriptorFromYouTube(item)); };
      card.onclick = () => YouTubePlayerBridge.playTrack(item, tracks, idx, playlistContext);
      surface.appendChild(card);
    });

    containerEl.innerHTML = '';
    containerEl.appendChild(surface);
  }

  function getSavedFavoriteYouTubeTracks() {
    const list = [];
    try {
      const rawMap = JSON.parse(safeGetStorage('yms_yt_fav_meta_v1', '{}'));
      for (const it of Object.values(rawMap || {})) {
        if (!it || !it.videoId) continue;
        const vid = extractYouTubeVideoId(it.videoId);
        if (!vid || typeof favorites === 'undefined' || !favorites.has(`yt:${vid}`)) continue;
        list.push({
          source: 'youtube',
          videoId: vid,
          title: decodeHtmlEntities(it.title || `YouTube (${vid})`),
          artist: decodeHtmlEntities(it.artist || it.channelTitle || 'YouTube'),
          channelTitle: decodeHtmlEntities(it.channelTitle || it.artist || 'YouTube'),
          thumbnail: it.thumbnail || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          duration: Number(it.duration || 0),
          embeddable: true
        });
      }
    } catch (e) {}
    return list;
  }

  function getYmsPlaylistsWithYouTube() {
    const arr = (typeof ymsPlaylists !== 'undefined' && Array.isArray(ymsPlaylists)) ? ymsPlaylists : [];
    return arr.filter(pl => pl && Array.isArray(pl.items) && pl.items.some(it => it && it.source === 'youtube'));
  }

  function getCachedRemotePlaylistsForHome() {
    if (userPlaylists.length) return userPlaylists;
    try {
      const parsed = JSON.parse(localStorage.getItem(YT_LIBRARY_CACHE_KEY) || '{}');
      if (parsed && Array.isArray(parsed.playlists)) return parsed.playlists;
    } catch (e) {}
    return [];
  }

  function syncHomeNowPlayingStrip() {
    // Kept as a no-op compatibility hook after removing duplicate #ytm-home-now-strip
  }

  function getHomeMixCatalog() {
    return [
      { title: 'V-Pop Hit Mới Nhất', sub: 'Tuyển tập V-Pop thịnh hành', query: 'V-Pop Hit Mới Nhất', tag: 'VPOP', c1: '#7c4dff', c2: '#ec4899' },
      { title: 'Lo-fi Thư Giãn', sub: 'Tập trung & nghỉ ngơi', query: 'lofi chill beats mix', tag: 'LOFI', c1: '#0f766e', c2: '#22d3ee' },
      { title: 'Acoustic Việt', sub: 'Nhạc mộc nhẹ nhàng', query: 'nhạc acoustic việt nhẹ nhàng', tag: 'ACO', c1: '#b45309', c2: '#f59e0b' },
      { title: 'Ballad Việt Sâu Lắng', sub: 'Giai điệu cảm xúc', query: 'nhạc trẻ ballad việt hay nhất', tag: 'BLD', c1: '#4338ca', c2: '#6366f1' },
      { title: 'US-UK Top Hits', sub: 'Pop quốc tế phổ biến', query: 'US UK Top Hits Playlist', tag: 'POP', c1: '#be123c', c2: '#fb7185' }
    ];
  }

  function getExploreGroups() {
    return [
      {
        heading: 'Tâm trạng & Hoạt động',
        items: [
          { title: 'Thư giãn / Lo-fi', desc: 'Nhịp chậm dễ chịu', query: 'lofi chill beats mix', type: 'playlist', c1: '#0f766e', c2: '#14b8a6', badge: 'LO' },
          { title: 'Tập trung làm việc', desc: 'Không lời & ambient', query: 'deep focus ambient music', type: 'playlist', c1: '#1d4ed8', c2: '#3b82f6', badge: 'FC' },
          { title: 'Năng lượng / Tập luyện', desc: 'Nhịp sôi động bùng nổ', query: 'workout high energy hits playlist', type: 'playlist', c1: '#be123c', c2: '#f43f5e', badge: 'GYM' },
          { title: 'Piano & Giấc ngủ', desc: 'Êm dịu cuối ngày', query: 'relaxing piano sleep music', type: 'video', c1: '#312e81', c2: '#6366f1', badge: 'ZZ' }
        ]
      },
      {
        heading: 'Nhạc Việt tuyển chọn',
        items: [
          { title: 'V-Pop Thịnh Hành', desc: 'Ca khúc mới nổi bật', query: 'V-Pop Hit Mới Nhất', type: 'video', c1: '#7e22ce', c2: '#ec4899', badge: 'VN' },
          { title: 'Ballad Việt', desc: 'Giai điệu sâu lắng', query: 'Ballad Việt Hay Nhất', type: 'video', c1: '#4338ca', c2: '#818cf8', badge: 'BL' },
          { title: 'Indie & Acoustic', desc: 'Mộc mạc tinh tế', query: 'Indie Việt Acoustic', type: 'playlist', c1: '#b45309', c2: '#f59e0b', badge: 'IN' },
          { title: 'Rap & Hip-Hop Việt', desc: 'Flow & beat chất', query: 'Rap Việt Mới Nhất', type: 'video', c1: '#334155', c2: '#64748b', badge: 'RAP' }
        ]
      },
      {
        heading: 'Quốc tế & Bảng xếp hạng',
        items: [
          { title: 'US-UK Top Hits', desc: 'Pop Âu Mỹ phổ biến', query: 'US UK Top Songs Playlist', type: 'playlist', c1: '#9d174d', c2: '#f472b6', badge: 'US' },
          { title: 'K-Pop Mới Nhất', desc: 'Trending idol & MV', query: 'K-Pop New Hits Playlist', type: 'playlist', c1: '#6d28d9', c2: '#a855f7', badge: 'KP' },
          { title: 'EDM & Remix', desc: 'Sôi động cuối tuần', query: 'EDM Future Bass Mix', type: 'playlist', c1: '#0369a1', c2: '#38bdf8', badge: 'EDM' },
          { title: 'Top Trending', desc: 'Đang được nghe nhiều', query: 'Top Music Video Trending', type: 'video', c1: '#b91c1c', c2: '#f97316', badge: 'TOP' }
        ]
      }
    ];
  }

  function renderDiscoverView() {
    const container = document.getElementById('ytm-discover-content');
    if (!container) return;
    if (typeof updateYouTubeOfflineBanner === 'function') updateYouTubeOfflineBanner();

    const isLoggedIn = typeof YouTubeOAuthModule !== 'undefined' && typeof YouTubeOAuthModule.hasActiveSession === 'function' && YouTubeOAuthModule.hasActiveSession();
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;

    const dedupMap = new Map();
    const pushTrack = (t) => {
      if (!t) return;
      const vid = extractYouTubeVideoId(t.videoId || '');
      if (!vid || t.unavailable || t.embeddable === false) return;
      if (!dedupMap.has(vid)) {
        dedupMap.set(vid, {
          source: 'youtube', videoId: vid,
          title: decodeHtmlEntities(t.title || `YouTube (${vid})`),
          artist: decodeHtmlEntities(t.artist || t.channelTitle || 'YouTube'),
          channelTitle: decodeHtmlEntities(t.channelTitle || t.artist || 'YouTube'),
          thumbnail: t.thumbnail || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          duration: Number(t.duration || 0), embeddable: true
        });
      }
    };

    recentPlayedTracks.forEach(pushTrack);
    getSavedFavoriteYouTubeTracks().forEach(pushTrack);
    if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.collectAllCachedTracks === 'function') {
      YouTubeEngine.collectAllCachedTracks().forEach(pushTrack);
    }
    libraryItems.forEach(pushTrack);
    const homeTracks = Array.from(dedupMap.values()).slice(0, 14);

    const artistStats = new Map();
    const tallyArtist = (tr, weight) => {
      if (!tr) return;
      const name = decodeHtmlEntities(tr.channelTitle || tr.artist || '').replace(/\s*-\s*Topic$/i, '').trim();
      if (!name || name === 'YouTube' || name === 'Không khả dụng' || name.length < 2) return;
      const key = name.toLowerCase();
      const cur = artistStats.get(key) || { name, score: 0, thumb: tr.thumbnail || '' };
      cur.score += weight;
      if (!cur.thumb && tr.thumbnail) cur.thumb = tr.thumbnail;
      artistStats.set(key, cur);
    };
    recentPlayedTracks.forEach((t, i) => tallyArtist(t, Math.max(1, 3 - Math.floor(i / 5))));
    getSavedFavoriteYouTubeTracks().forEach(t => tallyArtist(t, 2));
    const frequentArtists = Array.from(artistStats.values()).sort((a, b) => b.score - a.score).slice(0, 10);

    const ymsYtPls = getYmsPlaylistsWithYouTube();
    const remotePls = getCachedRemotePlaylistsForHome();
    const recentQueries = (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.getSearchHistory === 'function')
      ? YouTubeEngine.getSearchHistory()
      : [];

    const discoverSig = [
      'v2_two_blocks',
      isLoggedIn ? 1 : 0,
      isOnline ? 1 : 0,
      homeTracks.map(t => `${t.videoId}:${t.title}`).join(','),
      ymsYtPls.slice(0, 4).map(p => `${p.id}:${p.name}:${(p.items || []).length}`).join(','),
      remotePls.slice(0, 4).map(p => `${p.id}:${p.contentDetails?.itemCount ?? 0}`).join(','),
      frequentArtists.slice(0, 2).map(a => a.name).join(',')
    ].join('|');
    if (!discoverDirty && container._ytDiscoverSig === discoverSig && container.children.length > 0) {
      patchYouTubeCardStatesInContainer(container);
      return;
    }
    container._ytDiscoverSig = discoverSig;
    discoverDirty = false;

    const frag = document.createDocumentFragment();

    // BLOCK 1: Nghe gần đây (Horizontal 16:9 strip)
    const recSec = document.createElement('section');
    recSec.className = 'ytm-section';
    if (homeTracks.length) {
      recSec.innerHTML = `
        <div class="ytm-section-head">
          <h4 class="ytm-section-title">${recentPlayedTracks.length ? 'Nghe gần đây' : 'Bắt đầu nghe'}</h4>
          <button type="button" class="ytm-section-link" onclick="YouTubeLibraryModule.openLibraryHistoryFromHome()">${recentPlayedTracks.length ? 'Tất cả' : 'Đã lưu'}</button>
        </div>
      `;
      const strip = document.createElement('div');
      strip.className = 'ytm-hscroll';
      homeTracks.slice(0, 12).forEach((tr, idx) => {
        const card = document.createElement('div');
        card.className = 'ytm-home-card is-wide';
        const durLabel = tr.duration > 0 ? `<span class="yt-dur-badge">${fmtTime(tr.duration)}</span>` : '';
        card.innerHTML = `
          <div class="ytm-home-art is-video">
            <img src="${escapeHtml(tr.thumbnail)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=defaultSvgCover;">
            ${durLabel}
          </div>
          <div class="ytm-home-card-title">${escapeHtml(tr.title)}</div>
          <div class="ytm-home-card-sub">${escapeHtml(tr.channelTitle || tr.artist)}</div>
        `;
        card.onclick = () => YouTubePlayerBridge.playTrack(tr, homeTracks, idx, null);
        strip.appendChild(card);
      });
      recSec.appendChild(strip);
    } else {
      recSec.innerHTML = `
        <div class="ytm-section-head"><h4 class="ytm-section-title">Nghe gần đây</h4></div>
        <div class="ytm-empty-box" style="padding:20px 14px;">
          <div style="font-weight:700; font-size:14px; color:var(--on-surface); margin-bottom:4px;">${isOnline ? 'Chưa có bài nghe gần đây' : 'Đang ngoại tuyến'}</div>
          <div style="font-size:12px; color:var(--outline); line-height:1.45; margin-bottom:${isOnline ? '12px' : '0'};">${isOnline ? 'Chọn một thẻ đề xuất bên dưới hoặc gõ tìm kiếm để bắt đầu nghe.' : 'Kết nối mạng để phát nhạc YouTube.'}</div>
          ${isOnline ? `<button type="button" class="btn-tool active" style="min-height:38px; padding:6px 16px;" onclick="quickYouTubeQuery('V-Pop Hit Mới Nhất')">Khám phá V-Pop</button>` : ''}
        </div>
      `;
    }
    frag.appendChild(recSec);

    // BLOCK 2: Đề xuất theo gu (Clean 2-column Spotify-style square grid, max 6 items)
    const tasteCards = [];
    const seenTitle = new Set();
    const pushTaste = (entry) => {
      if (!entry || tasteCards.length >= 6) return;
      const key = String(entry.title || '').toLowerCase();
      if (!key || seenTitle.has(key)) return;
      seenTitle.add(key);
      tasteCards.push(entry);
    };

    remotePls.slice(0, 2).forEach((pl) => {
      const thumbs = pl.snippet?.thumbnails || {};
      const thumb = thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url || makeGradientArtSvg('YT', '#991b1b', '#e11d48');
      pushTaste({
        title: decodeHtmlEntities(pl.snippet?.title || 'Playlist YouTube'),
        sub: `${pl.contentDetails?.itemCount ?? 0} video · Playlist`,
        thumb,
        onClick: () => { switchYouTubeSubTab('library'); setLibraryMode('playlists'); openYouTubePlaylistDetail(pl); }
      });
    });

    ymsYtPls.slice(0, 2).forEach((pl) => {
      const firstYt = (pl.items || []).find(it => it && it.coverUrl && !String(it.coverUrl).startsWith('data:image/svg')) || (pl.items || [])[0];
      pushTaste({
        title: pl.name || 'Playlist YMS',
        sub: `${(pl.items || []).length} bài · YMS`,
        thumb: firstYt?.coverUrl || makeGradientArtSvg('PL', '#3730a3', '#6366f1'),
        onClick: () => {
          if (typeof openYouTubePlaylistsShortcut === 'function') openYouTubePlaylistsShortcut();
          if (typeof openPlaylistDetailView === 'function') openPlaylistDetailView(pl.id);
        }
      });
    });

    frequentArtists.slice(0, 2).forEach((art) => {
      pushTaste({
        title: art.name,
        sub: 'Nghệ sĩ bạn hay nghe',
        thumb: art.thumb || makeGradientArtSvg(art.name.charAt(0).toUpperCase(), '#1e293b', '#475569'),
        onClick: () => quickYouTubeQuery(art.name, 'video')
      });
    });

    getHomeMixCatalog().forEach((mix) => {
      pushTaste({
        title: mix.title,
        sub: mix.sub,
        thumb: makeGradientArtSvg(mix.tag, mix.c1, mix.c2),
        onClick: () => quickYouTubeQuery(mix.query, 'playlist')
      });
    });

    const tasteSec = document.createElement('section');
    tasteSec.className = 'ytm-section';
    tasteSec.innerHTML = `
      <div class="ytm-section-head">
        <h4 class="ytm-section-title">Đề xuất theo gu</h4>
        <button type="button" class="ytm-section-link" onclick="quickYouTubeQuery('Top Music Video Trending', 'video')">Xu hướng</button>
      </div>
    `;
    const grid = document.createElement('div');
    grid.className = 'ytm-spotify-grid';
    tasteCards.forEach((entry) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'ytm-square-card';
      card.innerHTML = `
        <div class="ytm-square-art">
          <img src="${escapeHtml(entry.thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=defaultSvgCover;">
        </div>
        <div class="ytm-square-title">${escapeHtml(entry.title)}</div>
        <div class="ytm-square-sub">${escapeHtml(entry.sub)}</div>
      `;
      card.onclick = entry.onClick;
      grid.appendChild(card);
    });
    tasteSec.appendChild(grid);
    frag.appendChild(tasteSec);

    container.innerHTML = '';
    container.appendChild(frag);
    if (typeof window.YMSLockHorizontalScroll === 'function') window.YMSLockHorizontalScroll(container);
  }

  function setLibraryFilterQuery(val) {
    libFilterQuery = String(val || '').trim().toLowerCase();
    libTracksLimit = LIB_PAGE_CHUNK;
    renderCurrentLibraryMode();
  }

  function cycleLibrarySort() {
    const order = ['default', 'az', 'recent'];
    const labels = { default: 'Sắp xếp: Mặc định', az: 'Sắp xếp: Tên A-Z', recent: 'Sắp xếp: Mới nhất' };
    libSortMode = order[(order.indexOf(libSortMode) + 1) % order.length];
    document.querySelectorAll('#tab-youtube .ytm-toolbar-icon-btn[data-action="ytLibCycleSort"]').forEach(btn => {
      btn.title = labels[libSortMode];
      btn.setAttribute('aria-label', labels[libSortMode]);
      btn.classList.toggle('is-sorted', libSortMode !== 'default');
    });
    if (typeof showToast === 'function') showToast(labels[libSortMode]);
    renderCurrentLibraryMode();
  }

  function filterAndSortItems(list, kind = 'track') {
    const kw = libFilterQuery;
    let arr = Array.isArray(list) ? list.filter(Boolean) : [];
    if (kw) {
      arr = arr.filter((it) => {
        if (kind === 'ymspl') return String(it.name || '').toLowerCase().includes(kw);
        if (kind === 'ytpl') return String(it.snippet?.title || '').toLowerCase().includes(kw);
        return `${it.title || ''} ${it.artist || ''} ${it.channelTitle || ''}`.toLowerCase().includes(kw);
      });
    }
    if (libSortMode === 'az') {
      arr = [...arr].sort((a, b) => {
        const na = kind === 'ymspl' ? (a.name || '') : (kind === 'ytpl' ? (a.snippet?.title || '') : (a.title || ''));
        const nb = kind === 'ymspl' ? (b.name || '') : (kind === 'ytpl' ? (b.snippet?.title || '') : (b.title || ''));
        return na.localeCompare(nb, 'vi', { sensitivity: 'base' });
      });
    } else if (libSortMode === 'recent') {
      arr = [...arr].sort((a, b) => {
        const ta = Number(a.playedAt || a.updatedAt || a.createdAt || (a.publishedAt ? Date.parse(a.publishedAt) : 0) || 0);
        const tb = Number(b.playedAt || b.updatedAt || b.createdAt || (b.publishedAt ? Date.parse(b.publishedAt) : 0) || 0);
        return tb - ta;
      });
    }
    return arr;
  }

  function renderCurrentLibraryMode() {
    if (libraryMode === 'playlists') {
      if (activePlaylistMeta) {
        renderPlaylistDetailHeader();
        const filtered = filterAndSortItems(activePlaylistItems, 'track');
        renderTrackCardsList(document.getElementById('yt-playlist-detail-items'), filtered, 'ytplaylist', getActivePlaylistContext());
        syncPlaylistDetailSentinel(filtered.length);
      } else {
        renderPlaylistsHub();
      }
    } else if (libraryMode === 'history') renderLibraryHistory();
    else if (libraryMode === 'likes') renderLibrarySavedAndLikes();
    else if (libraryMode === 'uploads') {
      renderLibraryChannelBanner();
      renderLibraryTracksChunked(libraryItems, 'uploads');
    }
  }

  function syncLibrarySentinel(visibleCount, hasLocalMore, contextTag) {
    const active = currentSubTab === 'library' && libraryMode !== 'playlists';
    const hasRemoteMore = (contextTag === 'likes' || contextTag === 'uploads') && !!libraryNextToken;
    ytInfiniteScroll.sync('library', {
      sentinelId: 'yt-lib-sentinel',
      active,
      hasMore: !!(hasLocalMore || hasRemoteMore),
      isLoading: isLoadingLibrary,
      error: libraryLoadMoreError,
      itemCount: visibleCount,
      onLoadMore: () => loadMoreLibrary(),
      onRetry: () => { libraryLoadMoreError = ''; loadMoreLibrary(); }
    });
  }

  function syncPlaylistsSentinel(visibleCount) {
    const active = currentSubTab === 'library' && libraryMode === 'playlists' && !activePlaylistMeta;
    ytInfiniteScroll.sync('playlists', {
      sentinelId: 'yt-playlists-sentinel',
      active,
      hasMore: !!playlistsNextToken,
      isLoading: isLoadingPlaylists,
      error: playlistsLoadMoreError,
      itemCount: visibleCount,
      onLoadMore: () => loadMorePlaylists(),
      onRetry: () => { playlistsLoadMoreError = ''; loadMorePlaylists(); }
    });
  }

  function syncPlaylistDetailSentinel(visibleCount) {
    const active = currentSubTab === 'library' && libraryMode === 'playlists' && !!activePlaylistMeta;
    ytInfiniteScroll.sync('playlistDetail', {
      sentinelId: 'yt-pl-detail-sentinel',
      active,
      hasMore: !!activePlaylistNextToken,
      isLoading: isLoadingPlaylistItems,
      error: playlistItemsLoadMoreError,
      itemCount: visibleCount,
      onLoadMore: () => loadMorePlaylistItems(),
      onRetry: () => { playlistItemsLoadMoreError = ''; loadMorePlaylistItems(); }
    });
  }

  function syncSearchSentinel(overrideState = null) {
    if (overrideState && typeof overrideState === 'object') {
      searchVideoLoadState = { ...searchVideoLoadState, ...overrideState };
    }
    const active = currentSubTab === 'search';
    if (!active) {
      ytInfiniteScroll.deactivate('search');
      ytInfiniteScroll.disconnectAllIfIdle();
      return;
    }

    if (drilldownState) {
      ytInfiniteScroll.sync('search', {
        sentinelId: 'yt-search-sentinel',
        active: true,
        hasMore: !!drilldownState.nextToken,
        isLoading: isLoadingDrilldown,
        error: drilldownLoadMoreError,
        itemCount: Array.isArray(drilldownState.items) ? drilldownState.items.length : 0,
        onLoadMore: () => loadMoreSearchOrDrilldown(),
        onRetry: () => { drilldownLoadMoreError = ''; loadMoreSearchOrDrilldown(); }
      });
      return;
    }

    if (searchType !== 'video') {
      ytInfiniteScroll.sync('search', {
        sentinelId: 'yt-search-sentinel',
        active: true,
        hasMore: !!typedNextToken,
        isLoading: isLoadingTypedSearch,
        error: typedSearchLoadMoreError,
        itemCount: typedResults.length,
        onLoadMore: () => loadMoreSearchOrDrilldown(),
        onRetry: () => { typedSearchLoadMoreError = ''; loadMoreSearchOrDrilldown(); }
      });
      return;
    }

    const vidResults = typeof YouTubeEngine !== 'undefined' && YouTubeEngine.getResults ? YouTubeEngine.getResults() : [];
    const nextTok = typeof YouTubeEngine !== 'undefined' && YouTubeEngine.getNextPageToken ? YouTubeEngine.getNextPageToken() : null;
    ytInfiniteScroll.sync('search', {
      sentinelId: 'yt-search-sentinel',
      active: true,
      hasMore: !!nextTok,
      isLoading: !!searchVideoLoadState.loading,
      error: searchVideoLoadState.error || '',
      itemCount: vidResults.length,
      onLoadMore: () => {
        if (typeof loadMoreYouTubeResults === 'function') return loadMoreYouTubeResults();
      },
      onRetry: () => {
        searchVideoLoadState.error = '';
        if (typeof loadMoreYouTubeResults === 'function') return loadMoreYouTubeResults();
      }
    });
  }

  function syncActiveSentinelsOnly() {
    if (currentSubTab === 'search') {
      ytInfiniteScroll.deactivateAllExcept('search');
      syncSearchSentinel();
      return;
    }
    if (currentSubTab === 'library') {
      if (libraryMode === 'playlists') {
        if (activePlaylistMeta) {
          ytInfiniteScroll.deactivateAllExcept('playlistDetail');
          syncPlaylistDetailSentinel(filterAndSortItems(activePlaylistItems, 'track').length);
        } else {
          ytInfiniteScroll.deactivateAllExcept('playlists');
          syncPlaylistsSentinel(filterAndSortItems(userPlaylists, 'ytpl').length);
        }
      } else {
        ytInfiniteScroll.deactivateAllExcept('library');
        const src = libraryMode === 'history'
          ? recentPlayedTracks
          : (libraryMode === 'likes' ? getCombinedSavedAndLikedTracks() : libraryItems);
        const filtered = filterAndSortItems(src, 'track');
        const visibleCount = Math.min(filtered.length, libTracksLimit);
        syncLibrarySentinel(visibleCount, filtered.length > visibleCount, libraryMode);
      }
      return;
    }
    ytInfiniteScroll.deactivateAllExcept('');
  }

  function setLibraryMode(mode, btn) {
    const valid = ['playlists', 'likes', 'uploads', 'history'].includes(mode) ? mode : 'playlists';
    const prevMode = libraryMode;
    if (currentSubTab === 'library' && valid !== prevMode && !activePlaylistMeta) {
      saveYtScrollPos('lib:' + prevMode);
    }
    libraryMode = valid;
    libTracksLimit = LIB_PAGE_CHUNK;
    libraryLoadMoreError = '';
    playlistsLoadMoreError = '';
    playlistItemsLoadMoreError = '';

    document.querySelectorAll('#ytm-lib-segment .yt-chip[data-ytlibmode]').forEach(c => {
      c.classList.toggle('active', c.getAttribute('data-ytlibmode') === valid);
    });
    if (btn) btn.classList.add('active');

    const plPane = document.getElementById('ytm-lib-playlists-pane');
    const trPane = document.getElementById('ytm-lib-tracks-pane');
    const headingEl = document.getElementById('ytm-lib-tracks-heading');
    const syncEl = document.getElementById('yt-library-sync-time');
    const syncBtn = document.getElementById('btn-yt-sync-library');
    const clearHistBtn = document.getElementById('btn-yt-clear-history');

    const modeOrder = ['playlists', 'likes', 'uploads', 'history'];
    const modeDir = modeOrder.indexOf(valid) >= modeOrder.indexOf(prevMode) ? 'right' : 'left';

    if (valid === 'playlists') {
      if (plPane) {
        plPane.style.display = 'flex';
        if (valid !== prevMode && currentSubTab === 'library') applyYtPaneTransition(plPane, modeDir);
      }
      if (trPane) trPane.style.display = 'none';
      restoreFromNonSecretCache(YouTubeOAuthModule.getState().userEmail);
      renderCurrentLibraryMode();
      if (YouTubeOAuthModule.hasValidToken() && (!userPlaylists.length || (Date.now() - playlistsLastSync) >= SYNC_FRESHNESS_MS)) {
        syncPlaylists(false);
      }
      syncActiveSentinelsOnly();
      if (valid !== prevMode && currentSubTab === 'library') restoreYtScrollPos('lib:playlists');
      return;
    }

    if (plPane) plPane.style.display = 'none';
    if (trPane) {
      trPane.style.display = 'flex';
      if (valid !== prevMode && currentSubTab === 'library') applyYtPaneTransition(trPane, modeDir);
    }

    if (valid === 'history') {
      if (headingEl) headingEl.innerText = 'Lịch sử nghe';
      if (syncBtn) syncBtn.style.display = 'none';
      if (clearHistBtn) clearHistBtn.style.display = recentPlayedTracks.length ? 'inline-flex' : 'none';
      renderLibraryHistory();
      syncActiveSentinelsOnly();
      if (valid !== prevMode && currentSubTab === 'library') restoreYtScrollPos('lib:history');
      return;
    }

    if (clearHistBtn) clearHistBtn.style.display = 'none';
    if (syncBtn) syncBtn.style.display = 'inline-flex';
    if (headingEl) headingEl.innerText = valid === 'uploads' ? 'Video trên kênh' : 'Bài hát đã lưu';

    if (librarySyncedMode !== valid) {
      libraryItems = [];
      libraryNextToken = null;
      libraryLastSync = 0;
      librarySyncedMode = '';
      restoreFromNonSecretCache(YouTubeOAuthModule.getState().userEmail);
    }

    if (syncEl) syncEl.innerText = formatSyncTimeLabel(libraryLastSync);
    syncLibrary(false);
    syncActiveSentinelsOnly();
    if (valid !== prevMode && currentSubTab === 'library') {
      restoreYtScrollPos('lib:' + valid);
    }
  }

  function getCombinedSavedAndLikedTracks() {
    const merged = [];
    const seen = new Set();
    for (const it of libraryItems) {
      const vid = extractYouTubeVideoId(it?.videoId || '');
      if (!vid || seen.has(vid)) continue;
      seen.add(vid);
      merged.push(it);
    }
    for (const fav of getSavedFavoriteYouTubeTracks()) {
      if (!fav.videoId || seen.has(fav.videoId)) continue;
      seen.add(fav.videoId);
      merged.push(fav);
    }
    return merged;
  }

  function renderLibraryTracksChunked(rawList, contextTag) {
    const listEl = document.getElementById('yt-lib-items-list');
    const filtered = filterAndSortItems(rawList, 'track');
    const visible = filtered.slice(0, libTracksLimit);
    renderTrackCardsList(listEl, visible, contextTag);

    const hasLocalMore = filtered.length > visible.length;
    syncLibrarySentinel(visible.length, hasLocalMore, contextTag);
  }

  function renderLibrarySavedAndLikes() {
    const boxEl = document.getElementById('yt-lib-channel-card');
    if (boxEl) boxEl.innerHTML = '';
    const listEl = document.getElementById('yt-lib-items-list');
    const syncEl = document.getElementById('yt-library-sync-time');
    const combined = getCombinedSavedAndLikedTracks();

    if (!combined.length && !YouTubeOAuthModule.hasValidToken()) {
      syncLibrarySentinel(0, false, 'likes');
      const st = YouTubeOAuthModule.getState();
      if (st && st.status === 'reauth_required') {
        if (syncEl) syncEl.innerText = 'Cần xác thực lại Google';
        renderAuthPromptCard(listEl, 'Phiên Google cần làm mới', 'Chạm để làm mới phiên Google cho ' + (st.userEmail || 'tài khoản của bạn') + ' hoặc thả tim bài hát để lưu cục bộ.');
      } else {
        if (syncEl) syncEl.innerText = 'Chưa có bài đã lưu';
        renderAuthPromptCard(listEl, 'Chưa có bài đã lưu', 'Thả tim hoặc đăng nhập Google để đồng bộ.');
      }
      return;
    }

    if (syncEl) {
      syncEl.innerText = YouTubeOAuthModule.hasValidToken()
        ? `${combined.length} bài • ${formatSyncTimeLabel(libraryLastSync)}`
        : `${combined.length} bài đã lưu trên máy`;
    }
    renderLibraryTracksChunked(combined, 'likes');
  }

  function renderLibraryHistory() {
    const boxEl = document.getElementById('yt-lib-channel-card');
    if (boxEl) boxEl.innerHTML = '';
    const listEl = document.getElementById('yt-lib-items-list');
    const syncEl = document.getElementById('yt-library-sync-time');
    const clearHistBtn = document.getElementById('btn-yt-clear-history');
    if (clearHistBtn) clearHistBtn.style.display = recentPlayedTracks.length ? 'inline-flex' : 'none';

    if (!recentPlayedTracks.length) {
      syncLibrarySentinel(0, false, 'history');
      if (syncEl) syncEl.innerText = '0 bài đã nghe';
      if (listEl) listEl.innerHTML = '<div class="ytm-empty-box">Chưa có lịch sử nghe</div>';
      return;
    }
    if (syncEl) syncEl.innerText = `${recentPlayedTracks.length} bài đã nghe gần đây`;
    renderLibraryTracksChunked(recentPlayedTracks, 'history');
  }

  function renderLibraryChannelBanner() {
    const box = document.getElementById('yt-lib-channel-card');
    if (!box) return;
    const ch = YouTubeAccountModule.getChannelInfo();
    if (!ch || !YouTubeOAuthModule.hasValidToken() || libraryMode !== 'uploads') { box.innerHTML = ''; return; }
    box.innerHTML = `
      <div class="yt-account-card" style="padding:11px 12px; margin-bottom:10px;">
        <div class="yt-account-profile-row" style="gap:10px;">
          <img class="yt-channel-avatar" referrerpolicy="no-referrer" loading="lazy" decoding="async" src="${escapeHtml(ch.thumbnail || defaultSvgCover)}" alt="" onerror="this.onerror=null;this.src=defaultSvgCover;">
          <div style="flex:1; min-width:0;">
            <div style="font-size:14px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(ch.title)}</div>
            <div style="font-size:11.5px; color:var(--outline); margin-top:2px;">${ch.videoCount} video · ${ch.subscriberCount} người đăng ký</div>
          </div>
          <button type="button" class="btn-tool active" style="min-height:40px; padding:6px 12px; font-size:12px;" onclick="YouTubePlayerBridge.enqueueAll(YouTubeLibraryModule.getLibraryItems(), false)">${ymsIcon('play', 12)} Phát tất cả</button>
        </div>
      </div>
    `;
  }

  async function fetchLibraryPage(pageToken, forceRefresh) {
    if (libraryMode === 'uploads') {
      const ch = YouTubeAccountModule.getChannelInfo();
      const uploadsId = ch && ch.uploadsPlaylistId ? ch.uploadsPlaylistId : '';
      if (!uploadsId) return { items: [], nextPageToken: null };
      let url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails,status&playlistId=${encodeURIComponent(uploadsId)}&maxResults=20`;
      if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
      const data = await YouTubeApiClient.request(url, { requireAuth: true, forceRefresh });
      const normalized = (data.items || []).map(normalizeYouTubeTrack).filter(Boolean);
      const enriched = await enrichVideoDurations(normalized);
      return { items: enriched, nextPageToken: data.nextPageToken || null };
    }
    let url = 'https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&myRating=like&maxResults=20';
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
    const data = await YouTubeApiClient.request(url, { requireAuth: true, forceRefresh });
    return { items: (data.items || []).map(normalizeYouTubeTrack).filter(Boolean), nextPageToken: data.nextPageToken || null };
  }

  async function syncLibrary(forceRefresh = false) {
    if (libraryMode === 'history') { renderLibraryHistory(); return; }
    if (libraryMode === 'playlists') { await syncPlaylists(forceRefresh); return; }
    if (typeof YouTubeOAuthModule.whenReady === 'function') await YouTubeOAuthModule.whenReady();

    const listEl = document.getElementById('yt-lib-items-list');
    const syncEl = document.getElementById('yt-library-sync-time');
    renderLibraryChannelBanner();
    libraryLoadMoreError = '';

    if (!YouTubeOAuthModule.hasValidToken()) {
      if (libraryMode === 'likes') { renderLibrarySavedAndLikes(); return; }
      syncLibrarySentinel(0, false, libraryMode);
      const st = YouTubeOAuthModule.getState();
      if (st && st.status === 'reauth_required') {
        if (syncEl) syncEl.innerText = 'Cần xác thực lại Google';
        renderAuthPromptCard(listEl, 'Phiên Google cần làm mới', 'Access Token đã hết hạn hoặc bị thu hồi. Chạm để làm mới phiên cho ' + (st.userEmail || 'tài khoản của bạn') + '.');
      } else {
        if (syncEl) syncEl.innerText = 'Cần đăng nhập Google';
        renderAuthPromptCard(listEl, 'Chưa kết nối tài khoản Google', 'Đăng nhập tài khoản Google để xem video đã tải lên trên kênh YouTube của bạn.');
      }
      return;
    }

    if (!forceRefresh && libraryItems.length && librarySyncedMode === libraryMode && (Date.now() - libraryLastSync) < SYNC_FRESHNESS_MS) {
      if (libraryMode === 'likes') renderLibrarySavedAndLikes();
      else {
        if (syncEl) syncEl.innerText = formatSyncTimeLabel(libraryLastSync);
        renderLibraryTracksChunked(libraryItems, 'uploads');
      }
      return;
    }

    if (isLoadingLibrary) return;
    isLoadingLibrary = true;
    if (listEl && !libraryItems.length && (libraryMode !== 'likes' || !getSavedFavoriteYouTubeTracks().length)) {
      listEl.innerHTML = '<div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div>';
    }
    syncLibrarySentinel(0, false, libraryMode);

    try {
      if (forceRefresh) YouTubeApiClient.invalidateCache(k => k.includes('myRating=like') || k.includes('/playlistItems?'));
      const res = await fetchLibraryPage(null, forceRefresh);
      libraryItems = dedupTracksByVideoId([], res.items).items;
      libraryNextToken = res.nextPageToken;
      libraryLastSync = Date.now();
      librarySyncedMode = libraryMode;
      saveNonSecretLibraryCache();
      isLoadingLibrary = false;
      if (libraryMode === 'likes') renderLibrarySavedAndLikes();
      else {
        if (syncEl) syncEl.innerText = formatSyncTimeLabel(libraryLastSync);
        renderLibraryTracksChunked(libraryItems, 'uploads');
      }
    } catch (err) {
      isLoadingLibrary = false;
      if (libraryMode === 'likes' && (libraryItems.length || getSavedFavoriteYouTubeTracks().length)) {
        renderLibrarySavedAndLikes();
        if (err && (err.message === 'OFFLINE' || err.message === 'NETWORK_TIMEOUT') && typeof showToast === 'function') {
          showToast('Mạng yếu/ngoại tuyến — đang hiển thị bài hát đã lưu');
        }
      } else if (libraryItems.length) {
        renderLibraryTracksChunked(libraryItems, libraryMode);
        if (syncEl) syncEl.innerText = 'Dùng bản lưu tạm · ' + formatSyncTimeLabel(libraryLastSync);
        if (err && (err.message === 'OFFLINE' || err.message === 'NETWORK_TIMEOUT') && typeof showToast === 'function') {
          showToast('Mạng yếu/ngoại tuyến — đang hiển thị thư viện đã lưu');
        }
      } else if (listEl) {
        const msg = (err && err.message === 'OFFLINE')
          ? 'Ngoại tuyến. Thử lại khi có mạng.'
          : (err && err.message === 'NETWORK_TIMEOUT' ? 'Kết nối mạng quá chậm. Vui lòng thử lại.' : (err?.message || 'Lỗi không xác định'));
        listEl.innerHTML = `
          <div class="ytm-empty-box is-error">
            <div>Không thể tải thư viện YouTube: ${escapeHtml(msg)}</div>
            <button type="button" class="btn-tool" style="min-height:40px; padding:8px 14px;" onclick="YouTubeLibraryModule.syncLibrary(true)">${ymsIcon('refresh', 13)} Thử lại</button>
          </div>
        `;
      }
    } finally {
      isLoadingLibrary = false;
    }
  }

  async function loadMoreLibrary() {
    if (isLoadingLibrary) return;
    const sourceList = libraryMode === 'history'
      ? recentPlayedTracks
      : (libraryMode === 'likes' ? getCombinedSavedAndLikedTracks() : libraryItems);
    const filtered = filterAndSortItems(sourceList, 'track');
    if (filtered.length > libTracksLimit) {
      libraryLoadMoreError = '';
      libTracksLimit += LIB_PAGE_CHUNK;
      renderCurrentLibraryMode();
      return;
    }
    if (!libraryNextToken || libraryMode === 'history') return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      libraryLoadMoreError = 'Không có kết nối Internet.';
      renderCurrentLibraryMode();
      return;
    }
    const tok = await (typeof YouTubeOAuthModule.ensureFreshAccessToken === 'function' ? YouTubeOAuthModule.ensureFreshAccessToken(false) : YouTubeOAuthModule.getValidToken());
    if (!tok) {
      libraryLoadMoreError = 'Cần làm mới đăng nhập Google để tải thêm.';
      renderCurrentLibraryMode();
      return;
    }

    const prevToken = libraryNextToken;
    libraryLoadMoreError = '';
    isLoadingLibrary = true;
    syncLibrarySentinel(Math.min(filtered.length, libTracksLimit), true, libraryMode);

    try {
      const res = await fetchLibraryPage(prevToken, false);
      const merged = dedupTracksByVideoId(libraryItems, res.items);
      libraryItems = merged.items;
      const nextTok = res.nextPageToken && res.nextPageToken !== prevToken ? res.nextPageToken : null;
      libraryNextToken = (merged.addedCount === 0 && nextTok === prevToken) ? null : nextTok;
      libTracksLimit += LIB_PAGE_CHUNK;
    } catch (err) {
      libraryLoadMoreError = err?.message === 'OFFLINE'
        ? 'Đang ngoại tuyến.'
        : (err?.message || 'Lỗi tải thêm bài hát');
    } finally {
      isLoadingLibrary = false;
      renderCurrentLibraryMode();
    }
  }

  function patchYmsYtPlaylistsActiveState(blockEl) {
    if (!blockEl) return;
    const qState = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getQueueState === 'function')
      ? UnifiedPlaybackController.getQueueState()
      : {};
    const cards = blockEl.querySelectorAll('.pa-pl-card[data-pl-id]');
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const isCur = qState.playlistId === card.dataset.plId;
      if (card.classList.contains('is-playing-pl') !== isCur) card.classList.toggle('is-playing-pl', isCur);
      const nameEl = card.querySelector('.pa-pl-name');
      if (nameEl) {
        const nextColor = isCur ? 'var(--primary)' : '';
        if (nameEl.style.color !== nextColor) nameEl.style.color = nextColor;
      }
    }
  }

  function renderYmsYtPlaylistsSection() {
    const blockEl = document.getElementById('ytm-yms-yt-playlists-block');
    if (!blockEl) return;
    const filtered = filterAndSortItems(getYmsPlaylistsWithYouTube(), 'ymspl');
    if (!filtered.length) {
      if (blockEl._ytYmsPlSig !== '') {
        blockEl._ytYmsPlSig = '';
        blockEl.innerHTML = '';
      }
      return;
    }
    const sig = filtered.map(pl => {
      const items = Array.isArray(pl.items) ? pl.items : [];
      const ytCount = items.filter(it => it && it.source === 'youtube').length;
      const firstCover = items.find(it => it && it.coverUrl && !String(it.coverUrl).startsWith('data:image/svg'))?.coverUrl || '';
      return `${pl.id}|${pl.name || ''}|${items.length}|${ytCount}|${firstCover}`;
    }).join('\n');
    if (blockEl._ytYmsPlSig === sig && blockEl.querySelector('.pa-pl-list')) {
      patchYmsYtPlaylistsActiveState(blockEl);
      return;
    }
    blockEl._ytYmsPlSig = sig;

    const qState = (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.getQueueState === 'function')
      ? UnifiedPlaybackController.getQueueState()
      : {};

    const heading = document.createElement('div');
    heading.className = 'ytm-section-sublabel';
    heading.innerText = `Playlist YMS có nhạc YouTube (${filtered.length})`;
    const surface = document.createElement('div');
    surface.className = 'pa-pl-list';

    filtered.forEach((pl) => {
      const isCurrentPl = qState.playlistId === pl.id;
      const items = Array.isArray(pl.items) ? pl.items : [];
      const ytCount = items.filter(it => it && it.source === 'youtube').length;
      const firstCover = items.find(it => it && it.coverUrl && !String(it.coverUrl).startsWith('data:image/svg'))?.coverUrl || defaultSvgCover;
      const card = document.createElement('div');
      card.className = `pa-pl-card${isCurrentPl ? ' is-playing-pl' : ''}`;
      card.dataset.plId = pl.id || '';
      card.innerHTML = `
        <div class="pa-pl-mosaic"><img src="${escapeHtml(firstCover)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;"></div>
        <div class="pa-pl-info">
          <div class="pa-pl-name" style="${isCurrentPl ? 'color:var(--primary);' : ''}">${escapeHtml(pl.name || 'Playlist YMS')}</div>
          <div class="pa-pl-sub-secondary">${items.length} bài · ${ytCount} YouTube</div>
        </div>
        <span style="color:var(--outline); padding-right:4px; flex-shrink:0; display:inline-flex; align-items:center;">${ymsIcon('chevronRight', 17)}</span>
      `;
      card.onclick = () => {
        if (typeof openYouTubePlaylistsShortcut === 'function') openYouTubePlaylistsShortcut();
        if (typeof openPlaylistDetailView === 'function') openPlaylistDetailView(pl.id);
      };
      surface.appendChild(card);
    });

    blockEl.innerHTML = '';
    blockEl.appendChild(heading);
    blockEl.appendChild(surface);
  }

  function renderPlaylistsHub() {
    renderYmsYtPlaylistsSection();
    const listEl = document.getElementById('yt-playlists-list');
    if (!listEl) return;

    if (!YouTubeOAuthModule.hasValidToken() && !userPlaylists.length) {
      listEl._ytPlHubSig = '';
      syncPlaylistsSentinel(0);
      renderAuthPromptCard(listEl, 'Chưa kết nối tài khoản Google', 'Đăng nhập tài khoản Google để xem các playlist YouTube của bạn (Playlist YMS đã tạo hiển thị ngay bên trên).');
      return;
    }

    const filtered = filterAndSortItems(userPlaylists, 'ytpl');
    if (!filtered.length) {
      listEl._ytPlHubSig = '';
      listEl.innerHTML = `<div class="ytm-empty-box">${libFilterQuery ? 'Không tìm thấy playlist' : 'Chưa có playlist YouTube'}</div>`;
      syncPlaylistsSentinel(0);
      return;
    }

    const sig = filtered.map(pl => {
      const thumbs = pl.snippet?.thumbnails || {};
      const thumb = thumbs.medium?.url || thumbs.high?.url || thumbs.default?.url || '';
      return `${pl.id}|${pl.snippet?.title || ''}|${pl.contentDetails?.itemCount ?? 0}|${pl.status?.privacyStatus || ''}|${thumb}`;
    }).join('\n');
    if (listEl._ytPlHubSig === sig && listEl.querySelector('.pa-pl-list')) {
      syncPlaylistsSentinel(filtered.length);
      return;
    }
    listEl._ytPlHubSig = sig;

    const surface = document.createElement('div');
    surface.className = 'pa-pl-list';
    filtered.forEach((pl) => {
      const thumbs = pl.snippet?.thumbnails || {};
      const thumb = thumbs.medium?.url || thumbs.high?.url || thumbs.default?.url || defaultSvgCover;
      const title = decodeHtmlEntities(pl.snippet?.title || 'Playlist không tên');
      const count = pl.contentDetails?.itemCount ?? 0;
      const privacyText = formatPrivacyText(pl.status?.privacyStatus || 'public');
      const card = document.createElement('div');
      card.className = 'pa-pl-card';
      card.innerHTML = `
        <div class="pa-pl-mosaic"><img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;"></div>
        <div class="pa-pl-info">
          <div class="pa-pl-name">${escapeHtml(title)}</div>
          <div class="pa-pl-sub-secondary">${count} video · ${escapeHtml(privacyText)}</div>
        </div>
        <span style="color:var(--outline); padding-right:4px; flex-shrink:0; display:inline-flex; align-items:center;">${ymsIcon('chevronRight', 17)}</span>
      `;
      card.onclick = () => openYouTubePlaylistDetail(pl);
      surface.appendChild(card);
    });

    listEl.innerHTML = '';
    const label = document.createElement('div');
    label.className = 'ytm-section-sublabel';
    label.innerText = `Playlist trên YouTube (${filtered.length})`;
    listEl.appendChild(label);
    listEl.appendChild(surface);
    syncPlaylistsSentinel(filtered.length);
  }

  async function syncPlaylists(forceRefresh = false) {
    if (typeof YouTubeOAuthModule.whenReady === 'function') await YouTubeOAuthModule.whenReady();
    const listEl = document.getElementById('yt-playlists-list');
    const syncEl = document.getElementById('yt-playlists-sync-time');
    playlistsLoadMoreError = '';
    if (!YouTubeOAuthModule.hasValidToken()) { renderPlaylistsHub(); return; }
    if (!forceRefresh && userPlaylists.length && (Date.now() - playlistsLastSync) < SYNC_FRESHNESS_MS) {
      if (syncEl) syncEl.innerText = `${userPlaylists.length} playlist · ${formatSyncTimeLabel(playlistsLastSync)}`;
      renderPlaylistsHub();
      return;
    }
    if (isLoadingPlaylists) return;
    isLoadingPlaylists = true;
    renderYmsYtPlaylistsSection();
    if (listEl && !userPlaylists.length) listEl.innerHTML = '<div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div>';
    syncPlaylistsSentinel(0);
    try {
      if (forceRefresh) YouTubeApiClient.invalidateCache('/playlists?');
      const data = await YouTubeApiClient.request('https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails,status&mine=true&maxResults=20', { requireAuth: true, forceRefresh });
      userPlaylists = dedupPlaylistsById([], data.items).items;
      playlistsNextToken = data.nextPageToken || null;
      playlistsLastSync = Date.now();
      saveNonSecretLibraryCache();
      isLoadingPlaylists = false;
      if (syncEl) syncEl.innerText = `${userPlaylists.length} playlist · ${formatSyncTimeLabel(playlistsLastSync)}`;
      renderPlaylistsHub();
      if (currentSubTab === 'discover') renderDiscoverView();
    } catch (err) {
      isLoadingPlaylists = false;
      if (userPlaylists.length) {
        renderPlaylistsHub();
        if (syncEl) syncEl.innerText = `${userPlaylists.length} playlist · Bản lưu tạm`;
        if (err && (err.message === 'OFFLINE' || err.message === 'NETWORK_TIMEOUT') && typeof showToast === 'function') {
          showToast('Mạng yếu/ngoại tuyến — đang hiển thị Playlist đã lưu');
        }
      } else if (listEl) {
        const msg = (err && err.message === 'OFFLINE')
          ? 'Ngoại tuyến. Thử lại khi có mạng.'
          : (err && err.message === 'NETWORK_TIMEOUT' ? 'Kết nối mạng quá chậm. Vui lòng thử lại.' : (err?.message || 'Lỗi không xác định'));
        listEl.innerHTML = `
          <div class="ytm-empty-box is-error">
            <div>Không thể tải danh sách Playlist: ${escapeHtml(msg)}</div>
            <button type="button" class="btn-tool" style="min-height:40px; padding:8px 14px;" onclick="YouTubeLibraryModule.syncPlaylists(true)">${ymsIcon('refresh', 13)} Thử lại</button>
          </div>
        `;
      }
    } finally {
      isLoadingPlaylists = false;
    }
  }

  async function loadMorePlaylists() {
    if (!playlistsNextToken || isLoadingPlaylists) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      playlistsLoadMoreError = 'Không có kết nối Internet.';
      syncPlaylistsSentinel(filterAndSortItems(userPlaylists, 'ytpl').length);
      return;
    }
    const tok = await (typeof YouTubeOAuthModule.ensureFreshAccessToken === 'function' ? YouTubeOAuthModule.ensureFreshAccessToken(false) : YouTubeOAuthModule.getValidToken());
    if (!tok) {
      playlistsLoadMoreError = 'Cần đăng nhập Google để tải thêm Playlist.';
      syncPlaylistsSentinel(filterAndSortItems(userPlaylists, 'ytpl').length);
      return;
    }

    const prevToken = playlistsNextToken;
    playlistsLoadMoreError = '';
    isLoadingPlaylists = true;
    syncPlaylistsSentinel(filterAndSortItems(userPlaylists, 'ytpl').length);
    try {
      const url = `https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails,status&mine=true&maxResults=20&pageToken=${encodeURIComponent(prevToken)}`;
      const data = await YouTubeApiClient.request(url, { requireAuth: true });
      const merged = dedupPlaylistsById(userPlaylists, data.items);
      userPlaylists = merged.items;
      const nextTok = data.nextPageToken && data.nextPageToken !== prevToken ? data.nextPageToken : null;
      playlistsNextToken = (merged.addedCount === 0 && !nextTok) ? null : nextTok;
      isLoadingPlaylists = false;
      renderPlaylistsHub();
    } catch (err) {
      isLoadingPlaylists = false;
      playlistsLoadMoreError = err?.message === 'OFFLINE' ? 'Đang ngoại tuyến.' : (err?.message || 'Lỗi tải thêm playlist');
      syncPlaylistsSentinel(filterAndSortItems(userPlaylists, 'ytpl').length);
    } finally {
      isLoadingPlaylists = false;
    }
  }

  function getActivePlaylistContext() {
    if (!activePlaylistMeta) return null;
    return { playlistId: `ytpl:${activePlaylistMeta.id}`, playlistTitle: decodeHtmlEntities(activePlaylistMeta.snippet?.title || 'Playlist YouTube') };
  }

  async function fetchPlaylistItemsPage(playlistId, pageToken, requireAuth = true) {
    let url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails,status&playlistId=${encodeURIComponent(playlistId)}&maxResults=20`;
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
    const data = await YouTubeApiClient.request(url, { requireAuth });
    const normalized = (data.items || []).map(normalizeYouTubeTrack).filter(Boolean);
    const enriched = await enrichVideoDurations(normalized);
    return { items: enriched, nextPageToken: data.nextPageToken || null };
  }

  function renderPlaylistDetailHeader() {
    const hdr = document.getElementById('yt-playlist-detail-header');
    if (!hdr || !activePlaylistMeta) return;
    const title = decodeHtmlEntities(activePlaylistMeta.snippet?.title || 'Playlist');
    const thumbs = activePlaylistMeta.snippet?.thumbnails || {};
    const thumb = thumbs.medium?.url || thumbs.high?.url || thumbs.default?.url || defaultSvgCover;
    const count = activePlaylistMeta.contentDetails?.itemCount ?? activePlaylistItems.length;
    const privacyText = formatPrivacyText(activePlaylistMeta.status?.privacyStatus || 'public');

    hdr.innerHTML = `
      <div class="pa-pl-back-bar" style="margin-bottom:4px;">
        <button type="button" class="pa-pl-back-btn" onclick="YouTubeLibraryModule.closePlaylistDetail()">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          <span>Danh sách Playlist</span>
        </button>
      </div>
      <div class="pa-pl-hero">
        <div class="pa-pl-hero-top">
          <div class="pa-pl-mosaic pa-pl-hero-art"><img loading="lazy" decoding="async" src="${escapeHtml(thumb)}" alt="" onerror="this.onerror=null;this.src=defaultSvgCover;"></div>
          <div class="pa-pl-hero-meta">
            <div class="pa-pl-hero-title">${escapeHtml(title)}</div>
            <div class="pa-pl-hero-sub">${count} bài hát · ${escapeHtml(privacyText)}</div>
          </div>
        </div>
        <div class="pa-pl-actions-bar">
          <div class="pa-pl-primary-cta-group">
            <button type="button" class="pa-pl-cta-play" onclick="YouTubePlayerBridge.enqueueAll(YouTubeLibraryModule.getActivePlaylistItems(), false, YouTubeLibraryModule.getActivePlaylistContext())">${ymsIcon('play', 14)} Phát</button>
            <button type="button" class="pa-pl-cta-shuffle" onclick="YouTubePlayerBridge.enqueueAll(YouTubeLibraryModule.getActivePlaylistItems(), true, YouTubeLibraryModule.getActivePlaylistContext())">${ymsIcon('shuffle', 14)} Trộn</button>
          </div>
          <div class="pa-pl-secondary-icons">
            <button type="button" class="ytm-icon-action" title="Thêm vào hàng đợi" aria-label="Thêm vào hàng đợi" onclick="YouTubePlayerBridge.addTracksToQueue(YouTubeLibraryModule.getActivePlaylistItems())">${ymsIcon('plus', 18)}</button>
            <button type="button" class="ytm-icon-action" title="Lưu sang Playlist YMS" aria-label="Lưu sang Playlist YMS" onclick="YouTubeLibraryModule.saveActivePlaylistToYms()">${ymsIcon('save', 17)}</button>
          </div>
        </div>
      </div>
    `;
  }

  async function openYouTubePlaylistDetail(pl) {
    saveYtScrollPos('lib:playlists');
    activePlaylistMeta = pl;
    activePlaylistItems = [];
    activePlaylistNextToken = null;
    activePlaylistRequireAuth = true;
    playlistItemsLoadMoreError = '';

    const hubEl = document.getElementById('yt-playlists-hub-view');
    const detEl = document.getElementById('yt-playlist-detail-view');
    if (hubEl) hubEl.style.display = 'none';
    if (detEl) {
      detEl.style.display = 'flex';
      applyYtPaneTransition(detEl, 'right');
    }
    const tabYt = document.getElementById('tab-youtube');
    if (tabYt) tabYt.scrollTop = 0;
    renderPlaylistDetailHeader();

    const itemsEl = document.getElementById('yt-playlist-detail-items');
    if (itemsEl) itemsEl.innerHTML = '<div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div>';
    ytInfiniteScroll.deactivate('playlists');
    syncPlaylistDetailSentinel(0);

    isLoadingPlaylistItems = true;
    try {
      const res = await fetchPlaylistItemsPage(pl.id, null, activePlaylistRequireAuth);
      activePlaylistItems = dedupTracksByVideoId([], res.items).items;
      activePlaylistNextToken = res.nextPageToken;
      isLoadingPlaylistItems = false;
      const filtered = filterAndSortItems(activePlaylistItems, 'track');
      renderTrackCardsList(itemsEl, filtered, 'ytplaylist', getActivePlaylistContext());
      syncPlaylistDetailSentinel(filtered.length);
    } catch (err) {
      isLoadingPlaylistItems = false;
      if (itemsEl) itemsEl.innerHTML = `<div class="ytm-empty-box is-error">Lỗi tải playlist: ${escapeHtml(err.message)}</div>`;
      syncPlaylistDetailSentinel(0);
    } finally {
      isLoadingPlaylistItems = false;
    }
  }

  function closePlaylistDetail() {
    activePlaylistMeta = null;
    activePlaylistItems = [];
    activePlaylistNextToken = null;
    playlistItemsLoadMoreError = '';
    const detEl = document.getElementById('yt-playlist-detail-view');
    const hubEl = document.getElementById('yt-playlists-hub-view');
    if (detEl) detEl.style.display = 'none';
    if (hubEl) {
      hubEl.style.display = 'flex';
      applyYtPaneTransition(hubEl, 'left');
    }
    ytInfiniteScroll.deactivate('playlistDetail');
    if (currentSubTab === 'library' && libraryMode === 'playlists') {
      syncPlaylistsSentinel(filterAndSortItems(userPlaylists, 'ytpl').length);
    }
    restoreYtScrollPos('lib:playlists');
  }

  async function loadMorePlaylistItems() {
    if (!activePlaylistMeta || !activePlaylistNextToken || isLoadingPlaylistItems) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      playlistItemsLoadMoreError = 'Không có kết nối Internet.';
      syncPlaylistDetailSentinel(filterAndSortItems(activePlaylistItems, 'track').length);
      return;
    }
    if (activePlaylistRequireAuth) {
      const tok = await (typeof YouTubeOAuthModule.ensureFreshAccessToken === 'function' ? YouTubeOAuthModule.ensureFreshAccessToken(false) : YouTubeOAuthModule.getValidToken());
      if (!tok) {
        playlistItemsLoadMoreError = 'Cần đăng nhập Google để tải thêm bài hát.';
        syncPlaylistDetailSentinel(filterAndSortItems(activePlaylistItems, 'track').length);
        return;
      }
    }

    const prevToken = activePlaylistNextToken;
    playlistItemsLoadMoreError = '';
    isLoadingPlaylistItems = true;
    syncPlaylistDetailSentinel(filterAndSortItems(activePlaylistItems, 'track').length);
    try {
      const res = await fetchPlaylistItemsPage(activePlaylistMeta.id, prevToken, activePlaylistRequireAuth);
      const merged = dedupTracksByVideoId(activePlaylistItems, res.items);
      activePlaylistItems = merged.items;
      const nextTok = res.nextPageToken && res.nextPageToken !== prevToken ? res.nextPageToken : null;
      activePlaylistNextToken = (merged.addedCount === 0 && !nextTok) ? null : nextTok;
      isLoadingPlaylistItems = false;
      const filtered = filterAndSortItems(activePlaylistItems, 'track');
      renderTrackCardsList(document.getElementById('yt-playlist-detail-items'), filtered, 'ytplaylist', getActivePlaylistContext());
      syncPlaylistDetailSentinel(filtered.length);
    } catch (err) {
      isLoadingPlaylistItems = false;
      playlistItemsLoadMoreError = err?.message === 'OFFLINE' ? 'Đang ngoại tuyến.' : (err?.message || 'Lỗi tải thêm bài');
      syncPlaylistDetailSentinel(filterAndSortItems(activePlaylistItems, 'track').length);
    } finally {
      isLoadingPlaylistItems = false;
    }
  }

  function saveActivePlaylistToYms() {
    const items = activePlaylistItems.filter(t => YouTubePlayerBridge.isTrackPlayable(t)).map(t => buildUnifiedTrackDescriptorFromYouTube(t));
    if (!items.length) {
      if (typeof showToast === 'function') showToast('Playlist trống');
      return;
    }
    if (typeof openAddMultipleTracksToPlaylistModal === 'function') openAddMultipleTracksToPlaylistModal(items);
  }

  function renderYouTubePlaylistPicker() {
    const pickerList = document.getElementById('yt-pl-picker-list');
    if (!pickerList) return;
    if (!userPlaylists.length) {
      pickerList.innerHTML = '<div style="text-align:center; padding:14px; color:var(--outline); font-size:12px;">Chưa có playlist</div>';
      return;
    }
    pickerList.innerHTML = userPlaylists.map(pl => {
      const title = decodeHtmlEntities(pl.snippet?.title || 'Playlist');
      const count = pl.contentDetails?.itemCount ?? 0;
      const privacyText = formatPrivacyText(pl.status?.privacyStatus || 'public');
      return `
        <div class="playlist-select-row" onclick="YouTubeLibraryModule.insertPendingTrackIntoPlaylist('${escapeHtml(pl.id)}')">
          <div style="min-width:0; flex:1; padding-right:8px;">
            <div style="font-size:13.5px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(title)}</div>
            <div style="font-size:11.5px; color:var(--outline); margin-top:2px;">${count} bài · ${escapeHtml(privacyText)}</div>
          </div>
          <span style="font-size:12px; font-weight:800; color:var(--primary);">+ Thêm</span>
        </div>
      `;
    }).join('');
  }

  async function openAddToYouTubePlaylistModal(track) {
    if (!track || !track.videoId) return;
    if (!YouTubeOAuthModule.hasValidToken()) {
      if (typeof showToast === 'function') showToast('Cần đăng nhập Google');
      openYouTubeAccountSheet();
      return;
    }
    pendingYtPlaylistTrack = track;
    const label = document.getElementById('yt-pl-add-track-label');
    if (label) label.innerText = track.title;
    const inp = document.getElementById('yt-new-playlist-title');
    if (inp) inp.value = '';

    if (typeof pushOverlayState === 'function') pushOverlayState('modal');
    document.getElementById('sheet-backdrop')?.classList.add('active');
    document.getElementById('yt-playlist-add-modal')?.classList.add('active');
    vibrate();

    const pickerList = document.getElementById('yt-pl-picker-list');
    if (!userPlaylists.length) {
      if (pickerList) pickerList.innerHTML = '<div style="text-align:center; padding:16px; color:var(--outline); font-size:12px;">Đang tải danh sách Playlist YouTube...</div>';
      await syncPlaylists(false);
    }
    renderYouTubePlaylistPicker();
  }

  async function insertPendingTrackIntoPlaylist(playlistId) {
    if (!pendingYtPlaylistTrack || !playlistId) return;
    try {
      await YouTubeApiClient.request('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet', {
        method: 'POST', requireAuth: true, useCache: false,
        body: { snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId: pendingYtPlaylistTrack.videoId } } }
      });
      const pl = userPlaylists.find(p => p.id === playlistId);
      if (pl && pl.contentDetails) pl.contentDetails.itemCount = Number(pl.contentDetails.itemCount || 0) + 1;
      YouTubeApiClient.invalidateCache(k => k.includes(`playlistId=${encodeURIComponent(playlistId)}`) || k.includes('/playlists?'));
      saveNonSecretLibraryCache();
      if (currentSubTab === 'library' && libraryMode === 'playlists' && !activePlaylistMeta) renderPlaylistsHub();
      else if (activePlaylistMeta && activePlaylistMeta.id === playlistId) renderPlaylistDetailHeader();
      if (typeof closeAllOverlays === 'function') closeAllOverlays();
      if (typeof showToast === 'function') showToast('Đã thêm vào playlist YouTube');
      vibrate();
    } catch (err) {
      if (typeof showToast === 'function') showToast('Không thể thêm vào Playlist YouTube: ' + err.message);
    }
  }

  async function createAndInsertYouTubePlaylist() {
    const titleInp = document.getElementById('yt-new-playlist-title');
    const privSel = document.getElementById('yt-new-playlist-privacy');
    const title = (titleInp ? titleInp.value : '').trim();
    const privacyStatus = privSel ? privSel.value : 'private';
    if (!title) { if (typeof showToast === 'function') showToast('Nhập tên playlist'); return; }
    try {
      const created = await YouTubeApiClient.request('https://www.googleapis.com/youtube/v3/playlists?part=snippet,status', {
        method: 'POST', requireAuth: true, useCache: false,
        body: { snippet: { title, description: 'Created from YMS Music' }, status: { privacyStatus } }
      });
      if (created && created.id) {
        userPlaylists.unshift({ ...created, contentDetails: { itemCount: 0 } });
        if (pendingYtPlaylistTrack) await insertPendingTrackIntoPlaylist(created.id);
        else { renderPlaylistsHub(); if (typeof closeAllOverlays === 'function') closeAllOverlays(); }
      }
    } catch (err) {
      if (typeof showToast === 'function') showToast('Không thể tạo Playlist YouTube: ' + err.message);
    }
  }

  function enterSearchMode() {
    if (currentSubTab !== 'search') {
      switchYouTubeSubTab('search');
    } else if (typeof syncClearSearchButtonVisibility === 'function') {
      syncClearSearchButtonVisibility();
    }
  }

  function exitSearchMode() {
    if (drilldownState) { exitSearchDrilldown(); return; }
    const target = (typeof lastBrowseTabRef === 'string' && (lastBrowseTabRef === 'discover' || lastBrowseTabRef === 'library'))
      ? lastBrowseTabRef
      : (lastBrowseTab || 'discover');
    switchYouTubeSubTab(target);
  }

  function exitAccountView() {
    closeYouTubeAccountSheet();
  }

  function clearSearchDrilldownUI() {
    drilldownState = null;
    isLoadingDrilldown = false;
    drilldownLoadMoreError = '';
    const bar = document.getElementById('yt-search-drilldown-bar');
    if (bar) { bar.style.display = 'none'; bar.innerHTML = ''; }
  }

  function clearSearchResultsView() {
    typedResults = []; typedNextToken = null; typedLastQuery = '';
    typedSearchLoadMoreError = '';
    searchVideoLoadState = { loading: false, error: '' };
    clearSearchDrilldownUI();
    if (typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.clearResults === 'function') {
      try { YouTubeEngine.clearResults(); } catch (e) {}
    }
    ytInfiniteScroll.deactivate('search');
    renderYouTubeResults();
  }

  function setSearchTypeSilent(type) {
    searchType = ['all', 'video', 'playlist'].includes(type) ? type : 'all';
    drilldownState = null;
    typedSearchLoadMoreError = '';
    searchVideoLoadState = { loading: false, error: '' };
    clearSearchDrilldownUI();
    document.querySelectorAll('#yt-search-type-chips .yt-chip').forEach(c => {
      c.classList.toggle('active', c.getAttribute('data-ytstype') === searchType);
    });
  }

  function setSearchType(type, btn) {
    setSearchTypeSilent(type);
    if (btn) btn.classList.add('active');
    const q = (document.getElementById('yt-search-input')?.value || '').trim();
    if (q.length >= 2) executeYouTubeSearch(q, true, false);
    else syncSearchSentinel();
  }

  function hasActiveTypedOrDrilldownMore() {
    if (drilldownState && drilldownState.nextToken) return true;
    if (searchType !== 'video' && typedNextToken) return true;
    return false;
  }

  function renderTypedSearchResults() {
    const listEl = document.getElementById('yt-results-list');
    if (!listEl) return;
    const visibleTyped = typedResults.filter(e => e && e.kind !== 'channel');
    if (!visibleTyped.length) {
      listEl._ytTypedSig = '';
      const hasQ = !!(typedLastQuery || (document.getElementById('yt-search-input')?.value || '').trim());
      listEl.innerHTML = `<div class="ytm-empty-box">${hasQ ? 'Không tìm thấy nhạc phù hợp' : 'Tìm bài hát, nghệ sĩ hoặc dán link YouTube.'}</div>`;
      return;
    }
    const typedSig = `${searchType}|` + typedResults.map(e => {
      if (e.kind === 'video') return `v:${e.item?.videoId || ''}:${e.item?.duration || 0}:${e.item?.title || ''}`;
      if (e.kind === 'channel') return `c:${e.channelId || e.title || ''}`;
      return `p:${e.playlistId || e.title || ''}`;
    }).join('\n');
    if (listEl._ytTypedSig === typedSig && listEl.querySelector('.ytm-tracks-container')) {
      patchYouTubeCardStatesInContainer(listEl);
      return;
    }
    listEl._ytTypedSig = typedSig;

    const playableList = typedResults.filter(r => r.kind === 'video').map(r => r.item);
    const activeYt = (typeof UnifiedPlaybackController !== 'undefined' && UnifiedPlaybackController.getActiveSource() === 'youtube')
      ? YouTubeEngine.getCurrentTrack()
      : null;
    const surface = document.createElement('div');
    surface.className = 'ytm-tracks-container';

    typedResults.forEach((entry) => {
      if (entry.kind === 'video') {
        const item = entry.item;
        const isCurrent = activeYt && activeYt.videoId === item.videoId;
        const isFav = typeof favorites !== 'undefined' && favorites.has(`yt:${item.videoId}`);
        const durStr = item.duration > 0 ? fmtTime(item.duration) : 'YT';
        const card = document.createElement('div');
        card.className = `yt-result-card${isCurrent ? ' is-playing' : ''}`;
        if (item.videoId) card.dataset.vid = item.videoId;
        card.innerHTML = `
          <div class="yt-thumb-wrap">
            <img class="yt-thumb-img" src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;">
            <span class="yt-dur-badge">${durStr}</span>
          </div>
          <div class="song-info">
            <span class="song-card-title" style="${isCurrent ? 'color:var(--primary);' : ''}">${escapeHtml(item.title)}</span>
            <span class="song-card-sub">${escapeHtml(item.channelTitle || 'YouTube')}</span>
          </div>
          <div class="yt-card-actions" onclick="event.stopPropagation();">
            <button type="button" class="yt-icon-btn ${isFav ? 'fav-active' : ''}" data-action="fav">${isFav ? ymsIcon('heart', 17) : ymsIcon('heartOutline', 17)}</button>
            <button type="button" class="yt-icon-btn" data-action="ytpl" style="font-size:11px; font-weight:800;">+YT</button>
            <button type="button" class="yt-icon-btn" data-action="ymspl">+</button>
          </div>
        `;
        card.querySelector('[data-action="fav"]').onclick = (ev) => YouTubePlayerBridge.toggleFavorite(item, ev.currentTarget);
        card.querySelector('[data-action="ytpl"]').onclick = () => openAddToYouTubePlaylistModal(item);
        card.querySelector('[data-action="ymspl"]').onclick = () => { if (typeof openAddTrackToPlaylistModal === 'function') openAddTrackToPlaylistModal(buildUnifiedTrackDescriptorFromYouTube(item)); };
        card.onclick = () => {
          const pIdx = playableList.findIndex(x => x.videoId === item.videoId);
          YouTubePlayerBridge.playTrack(item, playableList, Math.max(0, pIdx));
        };
        surface.appendChild(card);
      } else if (entry.kind === 'channel') {
        // Strict Music-Only rule: channels are hidden from search results.
        return;
      } else if (entry.kind === 'playlist') {
        const card = document.createElement('div');
        card.className = 'yt-result-card';
        card.innerHTML = `
          <div class="yt-thumb-wrap is-square"><img class="yt-thumb-img" src="${escapeHtml(entry.thumbnail)}" alt="" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=defaultSvgCover;"></div>
          <div class="song-info">
            <span class="song-card-title">${escapeHtml(entry.title)}</span>
            <span class="song-card-sub">Album / Playlist · ${escapeHtml(entry.channelTitle)}</span>
          </div>
          <span style="color:var(--outline); padding-right:4px; display:inline-flex; align-items:center;">${ymsIcon('chevronRight', 17)}</span>
        `;
        card.onclick = () => openSearchPlaylistDrilldown(entry);
        surface.appendChild(card);
      }
    });

    listEl.innerHTML = '';
    listEl.appendChild(surface);
  }

  async function executeTypedSearch(query, resetList = true, forceRetry = false) {
    const listEl = document.getElementById('yt-results-list');
    clearSearchDrilldownUI();
    if (!resetList && isLoadingTypedSearch) return;
    if (resetList) {
      typedResults = []; typedNextToken = null; typedSearchLoadMoreError = '';
      if (listEl) listEl.innerHTML = '<div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div>';
      ytInfiniteScroll.deactivate('search');
    } else {
      if (!typedNextToken) return;
      typedSearchLoadMoreError = '';
      isLoadingTypedSearch = true;
      syncSearchSentinel();
    }

    const prevToken = resetList ? null : typedNextToken;
    const isPlaylistOnly = searchType === 'playlist';
    const isAllMode = searchType === 'all';
    const fieldsParam = encodeURIComponent('nextPageToken,items(id,snippet(title,channelTitle,description,liveBroadcastContent,thumbnails(high/url,medium/url,default/url)))');
    let url = isPlaylistOnly
      ? `https://www.googleapis.com/youtube/v3/search?part=snippet&type=playlist&maxResults=25&q=${encodeURIComponent(query)}&fields=${fieldsParam}`
      : `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoCategoryId=${YMSMusicFilter.MUSIC_CATEGORY_ID}&maxResults=25&q=${encodeURIComponent(query)}&fields=${fieldsParam}`;
    if (!resetList && prevToken) url += `&pageToken=${encodeURIComponent(prevToken)}`;

    try {
      const data = await YouTubeApiClient.request(url, { requireAuth: false, useCache: true, forceRefresh: forceRetry });
      const raw = Array.isArray(data.items) ? data.items : [];
      const mapped = [];

      if (isPlaylistOnly) {
        for (const it of raw) {
          if (it.id?.kind !== 'youtube#playlist' || !it.id.playlistId) continue;
          const thumbs = it.snippet?.thumbnails || {};
          const plMeta = {
            title: decodeHtmlEntities(it.snippet?.title || ''),
            channelTitle: decodeHtmlEntities(it.snippet?.channelTitle || 'YouTube'),
            description: decodeHtmlEntities(it.snippet?.description || '')
          };
          if (!YMSMusicFilter.isStrictMusicPlaylist(plMeta)) continue;
          mapped.push({
            kind: 'playlist',
            playlistId: it.id.playlistId,
            title: plMeta.title || 'Album / Playlist',
            channelTitle: plMeta.channelTitle,
            thumbnail: thumbs.medium?.url || thumbs.high?.url || thumbs.default?.url || defaultSvgCover
          });
        }
      } else {
        const videoSeeds = raw
          .filter(it => it.id && it.id.kind === 'youtube#video' && it.id.videoId)
          .map(normalizeYouTubeTrack)
          .filter(Boolean);
        const enrichedVideos = await enrichVideoDurations(videoSeeds, true);
        for (const v of enrichedVideos) {
          if (!v || !v.videoId || !YMSMusicFilter.isStrictMusicVideo(v, { requireCategoryId: true })) continue;
          mapped.push({ kind: 'video', item: { ...v, musicVerified: true } });
        }

        // In 'all' mode (first page), optionally append strictly verified music playlists/albums (never channels).
        if (isAllMode && resetList && !(typeof YouTubeEngine !== 'undefined' && YouTubeEngine.isQuotaExceeded && YouTubeEngine.isQuotaExceeded())) {
          try {
            const plUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=playlist&maxResults=8&q=${encodeURIComponent(query)}&fields=${fieldsParam}`;
            const plData = await YouTubeApiClient.request(plUrl, { requireAuth: false, useCache: true, forceRefresh: forceRetry });
            const plRaw = Array.isArray(plData.items) ? plData.items : [];
            for (const it of plRaw) {
              if (it.id?.kind !== 'youtube#playlist' || !it.id.playlistId) continue;
              const thumbs = it.snippet?.thumbnails || {};
              const plMeta = {
                title: decodeHtmlEntities(it.snippet?.title || ''),
                channelTitle: decodeHtmlEntities(it.snippet?.channelTitle || 'YouTube'),
                description: decodeHtmlEntities(it.snippet?.description || '')
              };
              if (!YMSMusicFilter.isStrictMusicPlaylist(plMeta)) continue;
              mapped.push({
                kind: 'playlist',
                playlistId: it.id.playlistId,
                title: plMeta.title || 'Album / Playlist',
                channelTitle: plMeta.channelTitle,
                thumbnail: thumbs.medium?.url || thumbs.high?.url || thumbs.default?.url || defaultSvgCover
              });
            }
          } catch (e) {}
        }
      }

      if (resetList) {
        typedResults = dedupTypedEntries([], mapped).items;
        typedNextToken = data.nextPageToken || null;
      } else {
        const merged = dedupTypedEntries(typedResults, mapped);
        typedResults = merged.items;
        const nextTok = data.nextPageToken && data.nextPageToken !== prevToken ? data.nextPageToken : null;
        typedNextToken = (merged.addedCount === 0 && !nextTok) ? null : nextTok;
      }
      typedLastQuery = query;
      isLoadingTypedSearch = false;
      renderTypedSearchResults();
      syncSearchSentinel();
    } catch (err) {
      isLoadingTypedSearch = false;
      if (!resetList && typedResults.length > 0) {
        typedSearchLoadMoreError = err?.message === 'OFFLINE' ? 'Đang ngoại tuyến.' : (err?.message || 'Lỗi tải thêm kết quả');
        syncSearchSentinel();
        return;
      }
      if (resetList && (err?.message === 'OFFLINE') && searchType === 'all' && typeof YouTubeEngine !== 'undefined' && typeof YouTubeEngine.collectAllCachedTracks === 'function') {
        const qNorm = String(query || '').toLowerCase();
        const cachedMatches = YouTubeEngine.collectAllCachedTracks()
          .filter(t => YMSMusicFilter.isStrictMusicVideo(t, { requireCategoryId: true }) && `${t.title || ''} ${t.channelTitle || ''} ${t.artist || ''}`.toLowerCase().includes(qNorm))
          .slice(0, 15);
        if (cachedMatches.length) {
          typedResults = cachedMatches.map(item => ({ kind: 'video', item }));
          typedNextToken = null;
          typedLastQuery = query;
          renderTypedSearchResults();
          syncSearchSentinel();
          return;
        }
      }
      if (!listEl) return;
      if (err && (err.message === 'MISSING_API_KEY' || err.message === 'AUTH_REQUIRED')) {
        listEl.innerHTML = `
          <div class="ytm-empty-box">
            <div style="font-weight:800; color:var(--primary);">Cần đăng nhập Google YouTube Music</div>
            <div style="color:var(--outline); font-size:12px;">Kết nối tài khoản Google để tìm kiếm nghệ sĩ, album &amp; playlist cá nhân.</div>
            <button type="button" class="btn-tool active" style="min-height:40px;" onclick="openYouTubeAccountSheet()">Kết nối Google</button>
          </div>
        `;
      } else if (err && err.message === 'OFFLINE') {
        listEl.innerHTML = '<div class="ytm-empty-box is-warn">Không có kết nối Internet. Vui lòng kiểm tra mạng để tìm kiếm YouTube.</div>';
      } else {
        listEl.innerHTML = `<div class="ytm-empty-box is-error">Lỗi tìm kiếm: ${escapeHtml(err.message)}</div>`;
      }
      ytInfiniteScroll.deactivate('search');
    } finally {
      isLoadingTypedSearch = false;
    }
  }

  function renderSearchDrilldownBar(title) {
    const ddBar = document.getElementById('yt-search-drilldown-bar');
    if (!ddBar) return;
    ddBar.style.display = 'block';
    ddBar.innerHTML = `
      <div class="pa-pl-back-bar" style="margin-bottom:0; justify-content:space-between; gap:8px;">
        <div style="display:flex; align-items:center; gap:8px; min-width:0; flex:1;">
          <button type="button" class="pa-pl-back-btn" onclick="YouTubeLibraryModule.exitSearchDrilldown()">${ymsIcon('chevronLeft', 15)} Kết quả</button>
          <span style="font-size:12.5px; font-weight:800; color:var(--primary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(title)}</span>
        </div>
        <div style="display:flex; align-items:center; gap:4px; flex-shrink:0;">
          <button type="button" class="btn-tool active" style="min-height:36px; padding:5px 10px; font-size:11.5px;" onclick="YouTubeLibraryModule.playDrilldown(false)">${ymsIcon('play', 12)} Phát</button>
          <button type="button" class="btn-tool" style="min-height:36px; padding:5px 10px; font-size:11.5px;" onclick="YouTubeLibraryModule.playDrilldown(true)">${ymsIcon('shuffle', 12)} Trộn</button>
        </div>
      </div>
    `;
  }

  function getDrilldownPlaylistContext() {
    if (!drilldownState || drilldownState.kind !== 'playlist') return null;
    return { playlistId: `ytpl:${drilldownState.id}`, playlistTitle: drilldownState.title || 'Album / Playlist' };
  }

  function playDrilldown(shufflePlay = false) {
    if (!drilldownState || !Array.isArray(drilldownState.items) || !drilldownState.items.length) {
      if (typeof showToast === 'function') showToast('Chưa có bài hát nào để phát');
      return;
    }
    YouTubePlayerBridge.enqueueAll(drilldownState.items, shufflePlay, getDrilldownPlaylistContext());
  }

  async function openChannelDrilldown(channelEntry) {
    const listEl = document.getElementById('yt-results-list');
    drilldownState = { kind: 'channel', id: channelEntry.channelId, title: channelEntry.title, items: [], nextToken: null };
    drilldownLoadMoreError = '';
    isLoadingDrilldown = false;
    renderSearchDrilldownBar(channelEntry.title);
    if (listEl) listEl.innerHTML = '<div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div>';
    ytInfiniteScroll.deactivate('search');

    try {
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(channelEntry.channelId)}&type=video&videoCategoryId=${YMSMusicFilter.MUSIC_CATEGORY_ID}&order=viewCount&maxResults=25`;
      const data = await YouTubeApiClient.request(url, { requireAuth: false });
      const seeds = (data.items || []).map(normalizeYouTubeTrack).filter(Boolean);
      const enriched = await enrichVideoDurations(seeds, true);
      const musicOnly = enriched.filter(v => YMSMusicFilter.isStrictMusicVideo(v, { requireCategoryId: true })).map(v => ({ ...v, musicVerified: true }));
      drilldownState.items = dedupTracksByVideoId([], musicOnly).items;
      drilldownState.nextToken = data.nextPageToken || null;
      renderTrackCardsList(listEl, drilldownState.items, 'drilldown', null);
      syncSearchSentinel();
    } catch (err) {
      if (listEl) listEl.innerHTML = `<div class="ytm-empty-box is-error">Lỗi tải kênh: ${escapeHtml(err.message)}</div>`;
      ytInfiniteScroll.deactivate('search');
    }
  }

  async function openSearchPlaylistDrilldown(plEntry) {
    const listEl = document.getElementById('yt-results-list');
    drilldownState = { kind: 'playlist', id: plEntry.playlistId, title: plEntry.title, items: [], nextToken: null };
    drilldownLoadMoreError = '';
    isLoadingDrilldown = false;
    renderSearchDrilldownBar(plEntry.title);
    if (listEl) listEl.innerHTML = '<div class="yt-skeleton-card"></div><div class="yt-skeleton-card"></div>';
    ytInfiniteScroll.deactivate('search');

    try {
      const res = await fetchPlaylistItemsPage(plEntry.playlistId, null, false);
      const enriched = await enrichVideoDurations(res.items || [], true);
      const musicOnly = enriched.filter(v => YMSMusicFilter.isStrictMusicVideo(v, { requireCategoryId: true })).map(v => ({ ...v, musicVerified: true }));
      drilldownState.items = dedupTracksByVideoId([], musicOnly).items;
      drilldownState.nextToken = res.nextPageToken;
      renderTrackCardsList(listEl, drilldownState.items, 'drilldown', getDrilldownPlaylistContext());
      syncSearchSentinel();
    } catch (err) {
      if (listEl) listEl.innerHTML = `<div class="ytm-empty-box is-error">Lỗi tải album/playlist: ${escapeHtml(err.message)}</div>`;
      ytInfiniteScroll.deactivate('search');
    }
  }

  async function loadMoreSearchOrDrilldown() {
    const listEl = document.getElementById('yt-results-list');
    if (drilldownState && drilldownState.nextToken) {
      if (isLoadingDrilldown) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        drilldownLoadMoreError = 'Đang ngoại tuyến.';
        syncSearchSentinel();
        return;
      }
      const prevToken = drilldownState.nextToken;
      drilldownLoadMoreError = '';
      isLoadingDrilldown = true;
      syncSearchSentinel();
      try {
        if (drilldownState.kind === 'channel') {
          const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(drilldownState.id)}&type=video&videoCategoryId=${YMSMusicFilter.MUSIC_CATEGORY_ID}&order=viewCount&maxResults=25&pageToken=${encodeURIComponent(prevToken)}`;
          const data = await YouTubeApiClient.request(url, { requireAuth: false });
          const seeds = (data.items || []).map(normalizeYouTubeTrack).filter(Boolean);
          const enriched = await enrichVideoDurations(seeds, true);
          const musicOnly = enriched.filter(v => YMSMusicFilter.isStrictMusicVideo(v, { requireCategoryId: true })).map(v => ({ ...v, musicVerified: true }));
          const merged = dedupTracksByVideoId(drilldownState.items, musicOnly);
          drilldownState.items = merged.items;
          const nextTok = data.nextPageToken && data.nextPageToken !== prevToken ? data.nextPageToken : null;
          drilldownState.nextToken = (merged.addedCount === 0 && !nextTok) ? null : nextTok;
        } else {
          const res = await fetchPlaylistItemsPage(drilldownState.id, prevToken, false);
          const enriched = await enrichVideoDurations(res.items || [], true);
          const musicOnly = enriched.filter(v => YMSMusicFilter.isStrictMusicVideo(v, { requireCategoryId: true })).map(v => ({ ...v, musicVerified: true }));
          const merged = dedupTracksByVideoId(drilldownState.items, musicOnly);
          drilldownState.items = merged.items;
          const nextTok = res.nextPageToken && res.nextPageToken !== prevToken ? res.nextPageToken : null;
          drilldownState.nextToken = (merged.addedCount === 0 && !nextTok) ? null : nextTok;
        }
        isLoadingDrilldown = false;
        renderTrackCardsList(listEl, drilldownState.items, 'drilldown', getDrilldownPlaylistContext());
        syncSearchSentinel();
      } catch (err) {
        isLoadingDrilldown = false;
        drilldownLoadMoreError = err?.message === 'OFFLINE' ? 'Đang ngoại tuyến.' : (err?.message || 'Không thể tải thêm');
        syncSearchSentinel();
      } finally {
        isLoadingDrilldown = false;
      }
      return;
    }

    if (searchType !== 'video' && typedNextToken) {
      await executeTypedSearch(typedLastQuery, false);
    }
  }

  function exitSearchDrilldown() {
    clearSearchDrilldownUI();
    renderTypedSearchResults();
    syncSearchSentinel();
  }

  function clearUserLibraryData() {
    libraryItems = []; libraryNextToken = null; libraryLastSync = 0; librarySyncedMode = ''; libraryLoadMoreError = '';
    userPlaylists = []; playlistsNextToken = null; playlistsLastSync = 0; playlistsLoadMoreError = '';
    discoverDirty = true;
    libraryViewDirty = true;
    clearNonSecretLibraryCache();
    closePlaylistDetail();
    if (currentSubTab === 'discover') renderDiscoverView();
    else if (currentSubTab === 'library') setLibraryMode(libraryMode);
  }

  function onAuthenticated() {
    discoverDirty = true;
    libraryViewDirty = true;
    if (currentSubTab === 'discover') renderDiscoverView();
    else if (currentSubTab === 'library') {
      if (libraryMode === 'playlists') syncPlaylists(!userPlaylists.length);
      else if (libraryMode === 'likes' || libraryMode === 'uploads') syncLibrary(!libraryItems.length);
    }
  }

  function patchActivePlayingIndicators() {
    const discoverBox = document.getElementById('ytm-discover-content');
    const libListEl = document.getElementById('yt-lib-items-list');
    const detailItemsEl = document.getElementById('yt-playlist-detail-items');
    const ymsBlockEl = document.getElementById('ytm-yms-yt-playlists-block');
    const resultsEl = document.getElementById('yt-results-list');
    patchYouTubeCardStatesInContainer(discoverBox);
    patchYouTubeCardStatesInContainer(libListEl);
    patchYouTubeCardStatesInContainer(detailItemsEl);
    patchYouTubeCardStatesInContainer(resultsEl);
    patchYmsYtPlaylistsActiveState(ymsBlockEl);
  }

  function onTabActivated() {
    renderYouTubeHistoryChips();
    if (currentSubTab === 'discover') {
      const discoverBox = document.getElementById('ytm-discover-content');
      if (discoverBox) renderDiscoverView();
    } else if (currentSubTab === 'library') {
      const plListEl = document.getElementById('yt-playlists-list');
      const detListEl = document.getElementById('yt-playlist-detail-items');
      const trListEl = document.getElementById('yt-lib-items-list');
      const plReady = libraryMode === 'playlists' && (
        (activePlaylistMeta && detListEl && detListEl.children.length > 0) ||
        (!activePlaylistMeta && plListEl && plListEl.children.length > 0)
      );
      const trReady = libraryMode !== 'playlists' && trListEl && trListEl.children.length > 0;
      if (libraryViewDirty || (!plReady && !trReady)) {
        libraryViewDirty = false;
        setLibraryMode(libraryMode);
      } else {
        if (libraryMode === 'playlists' && !activePlaylistMeta) {
          renderYmsYtPlaylistsSection();
        }
        patchActivePlayingIndicators();
        if (libraryMode === 'playlists' && YouTubeOAuthModule.hasValidToken() && (!userPlaylists.length || (Date.now() - playlistsLastSync) >= SYNC_FRESHNESS_MS)) {
          syncPlaylists(false);
        } else if ((libraryMode === 'likes' || libraryMode === 'uploads') && YouTubeOAuthModule.hasValidToken() && (!libraryItems.length || librarySyncedMode !== libraryMode || (Date.now() - libraryLastSync) >= SYNC_FRESHNESS_MS)) {
          syncLibrary(false);
        }
      }
    } else if (currentSubTab === 'search') {
      patchActivePlayingIndicators();
    }
    syncActiveSentinelsOnly();
    if (typeof window.syncYtSubnavIndicator === 'function') {
      window.syncYtSubnavIndicator(true);
    }
    if (typeof window.syncYtSearchPlaceholder === 'function') {
      window.syncYtSearchPlaceholder(currentSubTab);
    }
  }

  function onSubTabChanged(sub, opts = {}) {
    const prevSub = currentSubTab;
    currentSubTab = sub;
    if (sub === 'discover' || sub === 'library') lastBrowseTab = sub;

    if (sub === 'discover') {
      const discoverBox = document.getElementById('ytm-discover-content');
      if (discoverBox) {
        renderDiscoverView();
      } else {
        patchActivePlayingIndicators();
      }
      syncActiveSentinelsOnly();
      return;
    }
    if (sub === 'library') {
      const plListEl = document.getElementById('yt-playlists-list');
      const detListEl = document.getElementById('yt-playlist-detail-items');
      const trListEl = document.getElementById('yt-lib-items-list');
      const hasRendered = (libraryMode === 'playlists' && ((activePlaylistMeta && detListEl && detListEl.children.length > 0) || (!activePlaylistMeta && plListEl && plListEl.children.length > 0)))
        || (libraryMode !== 'playlists' && trListEl && trListEl.children.length > 0);
      if (libraryViewDirty || !hasRendered) {
        libraryViewDirty = false;
        setLibraryMode(libraryMode);
      } else {
        patchActivePlayingIndicators();
        syncActiveSentinelsOnly();
      }
      return;
    }
    if (sub === 'search') {
      renderYouTubeHistoryChips();
      if (drilldownState && Array.isArray(drilldownState.items) && drilldownState.items.length) {
        renderTrackCardsList(document.getElementById('yt-results-list'), drilldownState.items, 'drilldown', getDrilldownPlaylistContext());
      } else if (searchType !== 'video' && typedResults.length) {
        renderTypedSearchResults();
      } else if (prevSub !== 'search') {
        renderYouTubeResults();
      }
      syncActiveSentinelsOnly();
    }
  }

  const ytScrollMap = Object.create(null);

  function getYtScrollKey() {
    if (currentSubTab === 'library') {
      if (libraryMode === 'playlists' && activePlaylistMeta && activePlaylistMeta.id) {
        return 'pl:' + activePlaylistMeta.id;
      }
      return 'lib:' + (libraryMode || 'playlists');
    }
    return String(currentSubTab || 'discover');
  }

  function saveYtScrollPos(keyOverride = null) {
    const tabYt = document.getElementById('tab-youtube');
    if (!tabYt) return;
    const key = keyOverride || getYtScrollKey();
    ytScrollMap[key] = tabYt.scrollTop || 0;
  }

  function restoreYtScrollPos(keyOverride = null) {
    const tabYt = document.getElementById('tab-youtube');
    if (!tabYt) return;
    const key = keyOverride || getYtScrollKey();
    const targetTop = typeof ytScrollMap[key] === 'number' ? ytScrollMap[key] : 0;
    tabYt.scrollTop = targetTop;
    requestAnimationFrame(() => {
      const el = document.getElementById('tab-youtube');
      if (el && el.scrollTop !== targetTop) el.scrollTop = targetTop;
    });
  }

  function saveBrowseScrollPosition() {
    saveYtScrollPos();
    const tabYt = document.getElementById('tab-youtube');
    if (tabYt) browseScrollTop = tabYt.scrollTop || 0;
  }

  function restoreBrowseScrollPosition() {
    restoreYtScrollPos();
  }

  function markTrackUnplayable(videoId, isUnavailable = false, reason = '') {
    const cleanId = extractYouTubeVideoId(videoId);
    if (!cleanId) return;
    const applyFlag = (arr) => {
      if (!Array.isArray(arr)) return;
      arr.forEach((it) => {
        if (it && extractYouTubeVideoId(it.videoId) === cleanId) {
          it.embeddable = false;
          if (isUnavailable) it.unavailable = true;
          if (reason) it.unavailableReason = reason;
        }
      });
    };
    applyFlag(libraryItems);
    applyFlag(activePlaylistItems);
    applyFlag(recentPlayedTracks);
    if (drilldownState && Array.isArray(drilldownState.items)) applyFlag(drilldownState.items);
    discoverDirty = true;
    libraryViewDirty = true;
    const cards = document.querySelectorAll(`#tab-youtube .yt-result-card[data-vid="${cleanId}"]`);
    for (let i = 0; i < cards.length; i++) {
      cards[i].classList.add('is-unplayable');
      const subEl = cards[i].querySelector('.song-card-sub');
      if (subEl && isUnavailable) subEl.textContent = reason || 'Video không khả dụng';
    }
    patchActivePlayingIndicators();
  }

  function markViewsDirty() {
    discoverDirty = true;
    libraryViewDirty = true;
  }

  function refreshActiveHighlights() {
    patchActivePlayingIndicators();
  }

  function handleBack() {
    if (currentSubTab === 'search') {
      if (drilldownState) { exitSearchDrilldown(); return true; }
      exitSearchMode(); return true;
    }
    if (currentSubTab === 'library' && libraryMode === 'playlists' && activePlaylistMeta) { closePlaylistDetail(); return true; }
    if (currentSubTab !== 'discover') { switchYouTubeSubTab('discover'); return true; }
    return false;
  }

  function openLibraryHistoryFromHome() {
    switchYouTubeSubTab('library');
    setLibraryMode(recentPlayedTracks.length ? 'history' : 'likes');
  }

  function openLibraryPlaylistsFromHome() {
    closePlaylistDetail();
    switchYouTubeSubTab('library');
    setLibraryMode('playlists');
  }

  return {
    normalizeYouTubeTrack, recordPlayedTrack, clearPlayHistory,
    getRecentPlayedTracks: () => recentPlayedTracks,
    syncHomeNowPlayingStrip,
    renderDiscoverView,
    renderHomeView: renderDiscoverView,
    renderExploreView: renderDiscoverView,
    setLibraryMode, setLibraryFilterQuery, cycleLibrarySort,
    syncLibrary, loadMoreLibrary, getLibraryItems: () => libraryItems,
    syncPlaylists, loadMorePlaylists, closePlaylistDetail, loadMorePlaylistItems,
    getActivePlaylistItems: () => activePlaylistItems, getActivePlaylistContext,
    playDrilldown, markTrackUnplayable, saveActivePlaylistToYms,
    openAddToYouTubePlaylistModal, insertPendingTrackIntoPlaylist, createAndInsertYouTubePlaylist,
    enterSearchMode, exitSearchMode, exitAccountView, clearSearchResultsView,
    setSearchTypeSilent, setSearchType, getSearchType: () => searchType,
    executeTypedSearch, clearSearchDrilldownUI, hasActiveTypedOrDrilldownMore,
    loadMoreSearchOrDrilldown, exitSearchDrilldown,
    openLibraryHistoryFromHome, openLibraryPlaylistsFromHome,
    saveBrowseScrollPosition, restoreBrowseScrollPosition,
    syncSearchSentinel, syncActiveSentinelsOnly,
    restoreFromNonSecretCache, clearUserLibraryData, onAuthenticated,
    onTabActivated, onSubTabChanged, refreshActiveHighlights, markViewsDirty, handleBack,
    getCurrentSubTab: () => currentSubTab, getLibraryMode: () => libraryMode
  };
})();
window.YouTubeLibraryModule = YouTubeLibraryModule;

let _ytSubnavResizeBound = false;
let _ytSubnavResizeTimer = null;

function applyYtPaneTransition(el, dir = 'right') {
  if (!el || !el.classList) return;
  el.classList.remove('yt-view-enter-right', 'yt-view-enter-left');
  void el.offsetWidth;
  const cls = dir === 'left' ? 'yt-view-enter-left' : 'yt-view-enter-right';
  el.classList.add(cls);
  el.addEventListener('animationend', () => {
    el.classList.remove('yt-view-enter-right', 'yt-view-enter-left');
  }, { once: true });
}
window.applyYtPaneTransition = applyYtPaneTransition;

function syncYtSubnavIndicator(instant = false) {
  const nav = document.getElementById('yt-subnav-bar');
  const thumb = document.getElementById('yt-subnav-indicator');
  if (!nav || !thumb) return;
  const activeBtn = nav.querySelector('.yt-subtab-btn.active');
  if (!activeBtn || !activeBtn.offsetWidth) return;

  const x = activeBtn.offsetLeft;
  const w = activeBtn.offsetWidth;
  const wasReady = thumb.classList.contains('is-ready');
  if (wasReady && thumb._lastX === x && thumb._lastW === w) {
    return;
  }
  const snapNow = instant || !wasReady;
  if (snapNow) {
    thumb.style.transition = 'none';
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
    if (wasReady) void thumb.offsetWidth;
    thumb.style.transition = '';
  } else {
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
  }
  thumb._lastX = x;
  thumb._lastW = w;
  thumb.classList.add('is-ready');
  nav.classList.add('has-sliding-thumb');

  if (!_ytSubnavResizeBound) {
    _ytSubnavResizeBound = true;
    window.addEventListener('resize', () => {
      if (_ytSubnavResizeTimer) clearTimeout(_ytSubnavResizeTimer);
      _ytSubnavResizeTimer = setTimeout(() => {
        if (document.getElementById('tab-youtube')?.classList.contains('active')) {
          syncYtSubnavIndicator(true);
        }
      }, 90);
    }, { passive: true });
  }
}
window.syncYtSubnavIndicator = syncYtSubnavIndicator;

function syncYtSearchPlaceholder(sub) {
  const inp = document.getElementById('yt-search-input');
  if (!inp) return;
  inp.placeholder = sub === 'library'
    ? 'Lọc Thư viện YT...'
    : 'Tìm nhạc hoặc dán link...';
}
window.syncYtSearchPlaceholder = syncYtSearchPlaceholder;

var lastBrowseTabRef = 'discover';
function switchYouTubeSubTab(sub, btnEl) {
  let targetSub = String(sub || 'discover');
  if (targetSub === 'account') {
    openYouTubeAccountSheet();
    return;
  }
  if (targetSub === 'home' || targetSub === 'explore') {
    targetSub = 'discover';
  } else if (targetSub === 'playlists') {
    targetSub = 'library';
    if (typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.setLibraryMode === 'function') {
      YouTubeLibraryModule.setLibraryMode('playlists');
    }
  }
  if (!['discover', 'library', 'search'].includes(targetSub)) targetSub = 'discover';

  const prevSub = (typeof YouTubeLibraryModule !== 'undefined' && YouTubeLibraryModule.getCurrentSubTab)
    ? YouTubeLibraryModule.getCurrentSubTab()
    : 'discover';

  if (prevSub !== targetSub && typeof YouTubeLibraryModule !== 'undefined' && typeof YouTubeLibraryModule.saveBrowseScrollPosition === 'function') {
    YouTubeLibraryModule.saveBrowseScrollPosition();
  }

  if (targetSub === 'discover' || targetSub === 'library') {
    lastBrowseTabRef = targetSub;
  }

  const targetPaneId = `yt-subtab-${targetSub}`;
  const panes = document.querySelectorAll('#tab-youtube .yt-subtab-pane');
  let activePaneEl = null;
  panes.forEach(p => {
    const on = p.id === targetPaneId;
    p.classList.toggle('active', on);
    if (on) activePaneEl = p;
  });

  const ytSubDir = (targetSub === 'library' || targetSub === 'search') ? 'right' : 'left';
  if (activePaneEl && prevSub !== targetSub && typeof window.triggerStaggeredEnter !== 'function') {
    applyYtPaneTransition(activePaneEl, ytSubDir);
  } else if (activePaneEl && prevSub !== targetSub) {
    activePaneEl.classList.remove('yt-view-enter-right', 'yt-view-enter-left');
  }

  const navSub = targetSub === 'search' ? lastBrowseTabRef : targetSub;
  const btns = document.querySelectorAll('#yt-subnav-bar .yt-subtab-btn');
  if (!btnEl || targetSub === 'search') {
    btnEl = document.querySelector(`#yt-subnav-bar .yt-subtab-btn[data-ytsub="${navSub}"]`);
  }
  btns.forEach(b => b.classList.toggle('active', b === btnEl));
  syncYtSubnavIndicator(false);
  syncYtSearchPlaceholder(targetSub);

  const subnavBar = document.getElementById('yt-subnav-bar');
  if (subnavBar) subnavBar.style.display = 'grid';

  const searchBox = document.getElementById('ytm-global-search-box');
  if (searchBox) searchBox.style.display = 'flex';

  const returningFromSearch = prevSub === 'search' && (targetSub === 'discover' || targetSub === 'library');
  YouTubeLibraryModule.onSubTabChanged(targetSub, { returningFromSearch });

  if (activePaneEl && prevSub !== targetSub && typeof window.triggerStaggeredEnter === 'function') {
    panes.forEach(p => {
      if (p !== activePaneEl && typeof window.clearStaggeredEnter === 'function') window.clearStaggeredEnter(p);
    });
    window.triggerStaggeredEnter(activePaneEl, 'youtube-sub', ytSubDir);
  }

  if (targetSub === 'search') {
    const tabYt = document.getElementById('tab-youtube');
    if (tabYt) tabYt.scrollTop = 0;
  } else if (prevSub !== targetSub && typeof YouTubeLibraryModule.restoreBrowseScrollPosition === 'function') {
    YouTubeLibraryModule.restoreBrowseScrollPosition();
  }

  if (typeof syncClearSearchButtonVisibility === 'function') {
    syncClearSearchButtonVisibility();
  }
}
window.switchYouTubeSubTab = switchYouTubeSubTab;

window.YMSYouTubeIntegration = {
  oauth: YouTubeOAuthModule,
  api: YouTubeApiClient,
  account: YouTubeAccountModule,
  library: YouTubeLibraryModule,
  player: YouTubePlayerBridge,
  switchSubTab: switchYouTubeSubTab,
  openAccountSheet: openYouTubeAccountSheet
};

let ytModuleInitialized = false;
function initYouTubeEngine() {
  if (ytModuleInitialized) return;
  ytModuleInitialized = true;

  if (typeof window.closeAllOverlays === 'function' && !window.closeAllOverlays.__ytAccountWrapped) {
    const _origCloseAllOverlays = window.closeAllOverlays;
    const wrappedCloseAllOverlays = function(fromPopState = false) {
      const accSheet = document.getElementById('yt-account-sheet');
      if (accSheet) accSheet.classList.remove('active');
      return _origCloseAllOverlays.call(this, fromPopState);
    };
    wrappedCloseAllOverlays.__ytAccountWrapped = true;
    window.closeAllOverlays = wrappedCloseAllOverlays;
  }

  if (typeof UnifiedPlaybackController !== 'undefined' && typeof UnifiedPlaybackController.playYouTubeTrack === 'function') {
    const _origPlayYouTubeTrack = UnifiedPlaybackController.playYouTubeTrack;
    UnifiedPlaybackController.playYouTubeTrack = async function(track, queueList, queueIdx, playlistId, queueTitle, options) {
      try { YouTubeLibraryModule.recordPlayedTrack(track); } catch (e) {}
      const res = await _origPlayYouTubeTrack(track, queueList, queueIdx, playlistId, queueTitle, options);
      try { YouTubeLibraryModule.refreshActiveHighlights(); } catch (e) {}
      return res;
    };
  }

  window.addEventListener('online', () => {
    updateYouTubeOfflineBanner();
    YouTubeEngine.checkAutoQuotaRecovery(true);
    if (typeof YouTubeOAuthModule.onConnectivityRestored === 'function') {
      YouTubeOAuthModule.onConnectivityRestored();
    }
    if (YouTubeLibraryModule.getCurrentSubTab() === 'discover') {
      try { YouTubeLibraryModule.renderDiscoverView(); } catch (e) {}
    }
  });
  window.addEventListener('offline', () => {
    updateYouTubeOfflineBanner();
    if (YouTubeLibraryModule.getCurrentSubTab() === 'discover') {
      try { YouTubeLibraryModule.renderDiscoverView(); } catch (e) {}
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) YouTubeEngine.checkAutoQuotaRecovery(true);
  });

  const playerTabEl = document.getElementById('tab-player');
  const playerStageEl = document.querySelector('#tab-player .art-container-outer');
  const playerBottomEl = document.querySelector('#tab-player .player-bottom-dock');
  if (window.ResizeObserver && typeof updateYouTubeDockGeometry === 'function') {
    const stageRo = new ResizeObserver(() => updateYouTubeDockGeometry());
    if (playerStageEl) stageRo.observe(playerStageEl);
    if (playerBottomEl) stageRo.observe(playerBottomEl);
  }
  if (playerTabEl && typeof updateYouTubeDockGeometry === 'function') {
    playerTabEl.addEventListener('animationend', updateYouTubeDockGeometry);
    playerTabEl.addEventListener('transitionend', updateYouTubeDockGeometry);
  }
  if (typeof updateYouTubeDockGeometry === 'function') updateYouTubeDockGeometry();

  updateYouTubeOfflineBanner();
  updateYouTubeQuotaBanner();
  renderYouTubeHistoryChips();
  if (typeof syncClearSearchButtonVisibility === 'function') syncClearSearchButtonVisibility();

  YouTubeOAuthModule.initOnLoad();
  YouTubeAccountModule.renderAccountUI();
  if (YouTubeLibraryModule.getCurrentSubTab() === 'discover') {
    try { YouTubeLibraryModule.renderDiscoverView(); } catch (e) {}
  }
}
window.initYouTubeEngine = initYouTubeEngine;
